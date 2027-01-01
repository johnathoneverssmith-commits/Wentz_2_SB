import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readSession, signSession } from "../src/auth.js";
import { pool } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { revalidateWatchers } from "../src/stream.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Logout and password changes end sessions server-side.
 *
 * A session token carries a random id (`jti`); logout records it in `revoked_sessions`, so a copied cookie is refused
 * on every route and on a stream reconnect, and the logged-out session's open streams end at once (in another
 * process, at the next heartbeat revalidation). The same user's other sessions are untouched. A token minted before
 * ids existed has no jti: it keeps working until it expires (a deploy does not sign everyone out) and cannot be
 * revoked individually — only a password change ends it.
 */
describe("session revocation", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const name = `sess_user_${stamp}`;
  const PASSWORD = "correct horse battery";
  let reachable = false;
  let baseUrl = "";
  let userId = "";
  let leagueId = "";

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      if (leagueId) await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
      await pool.query(`DELETE FROM users WHERE name_folded = $1`, [name.toLowerCase()]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  const maybe = (title: string, fn: () => Promise<void>) =>
    it(url ? title : `${title} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 120_000);

  const sidOf = (res: Response): string => {
    const sid = res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("sid="));
    return sid ?? "";
  };
  const call = (path: string, cookie: string, method = "GET", body?: unknown) =>
    fetch(`${baseUrl}${path}`, { method, headers: { cookie, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  maybe("logout revokes that session everywhere, closes its streams, and leaves the user's other sessions alone", async () => {
    const reg = await fetch(`${baseUrl}/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, password: PASSWORD }) });
    expect(reg.status).toBe(200);
    userId = ((await reg.json()) as { user: { id: string } }).user.id;
    const phone = sidOf(reg);
    expect(readSession(phone.slice(4))?.jti).toBeTruthy();
    const laptop = sidOf(await fetch(`${baseUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, password: PASSWORD }) }));
    expect(laptop).not.toBe(phone);

    leagueId = (await createOnlineLeague(userId, { name: "Session Revocation", humanSlots: 2 })).leagueId;
    await claimTeam(leagueId, userId, "KC");

    // an open stream per session
    const open = async (cookie: string) => {
      const ctl = new AbortController();
      const res = await fetch(`${baseUrl}/leagues/${leagueId}/stream`, { headers: { cookie }, signal: ctl.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const ended = (async () => { try { for (;;) { const { done } = await reader.read(); if (done) return true; } } catch { return true; } })();
      return { ended, ctl };
    };
    const phoneStream = await open(phone);
    const laptopStream = await open(laptop);

    expect((await call("/auth/me", phone)).status).toBe(200);
    const out = await call("/auth/logout", phone, "POST");
    expect(out.status).toBe(200);

    // the copied cookie is dead on HTTP and on stream reconnect; the stream it held ends without a heartbeat
    const me = await call("/auth/me", phone);
    expect(((await me.json()) as { user: unknown }).user).toBeNull();
    expect((await call("/inbox", phone)).status).toBe(401);
    expect((await call(`/leagues/${leagueId}/stream`, phone)).status).toBe(401);
    expect(await Promise.race([phoneStream.ended, new Promise((r) => setTimeout(() => r("still open"), 3000))])).toBe(true);

    // the other session is untouched, HTTP and stream alike
    expect((await call("/inbox", laptop)).status).toBe(200);
    expect(await Promise.race([laptopStream.ended, new Promise((r) => setTimeout(() => r("still open"), 300))])).toBe("still open");
    expect(await revalidateWatchers(leagueId)).toBe(0);

    // another process: the revocation is in the database, so a heartbeat revalidation ends a stream that was never closed in-process
    const jti = readSession(laptop.slice(4))!.jti!;
    await pool.query(`INSERT INTO revoked_sessions (jti, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')`, [jti, userId]);
    expect(await revalidateWatchers(leagueId)).toBe(1);
    expect(await Promise.race([laptopStream.ended, new Promise((r) => setTimeout(() => r("still open"), 3000))])).toBe(true);
    phoneStream.ctl.abort();
    laptopStream.ctl.abort();
  });

  maybe("revocations are pruned after the token's own expiry", async () => {
    await pool.query(`INSERT INTO revoked_sessions (jti, user_id, expires_at) VALUES ('stale-jti', $1, now() - interval '1 day')`, [userId]);
    const fresh = sidOf(await fetch(`${baseUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, password: PASSWORD }) }));
    expect((await call("/auth/logout", fresh, "POST")).status).toBe(200);
    expect((await pool.query(`SELECT 1 FROM revoked_sessions WHERE jti = 'stale-jti'`)).rowCount).toBe(0);
  });

  maybe("an old-format token (no id) still works until it expires, and is ended by a password change", async () => {
    const [id, expires] = signSession(userId).split(".");
    const { createHmac } = await import("node:crypto");
    const body = `${id}.${expires}`;
    const mac = createHmac("sha256", process.env.SESSION_SECRET ?? "dev-only-insecure-secret").update(body).digest("hex");
    const legacy = `sid=${body}.${mac}`;
    expect(readSession(legacy.slice(4))?.jti).toBeUndefined();
    expect((await call("/inbox", legacy)).status).toBe(200);
    // logging out clears the cookie but cannot revoke it individually
    expect((await call("/auth/logout", legacy, "POST")).status).toBe(200);
    expect((await call("/inbox", legacy)).status).toBe(200);

    // a password change kills every session, new and old format
    const a = sidOf(await fetch(`${baseUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, password: PASSWORD }) }));
    const b = sidOf(await fetch(`${baseUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, password: PASSWORD }) }));
    const changed = await call("/auth/password", a, "POST", { current: PASSWORD, password: "another long password" });
    expect(changed.status).toBe(200);
    const fresh = sidOf(changed);
    expect((await call("/inbox", legacy)).status).toBe(401);
    expect((await call("/inbox", b)).status).toBe(401);
    expect((await call("/inbox", a)).status).toBe(401);
    expect((await call("/inbox", fresh)).status).toBe(200);
  });
});
