import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import type { ServerResponse } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { signSession } from "../src/auth.js";
import { pool, readLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { sweep } from "../src/phases.js";
import { attachWatcher, revalidateWatchers } from "../src/stream.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Admission, archive, session and commissioner-authority regressions, over the real routes with real connections.
 *
 *  - `POST /leagues/:id/claim` used to need only a league id. A seat is now taken with the invite code (or by the
 *    commissioner): an unrelated account, a member who left or was removed, and a wrong code are all refused.
 *  - An archived league is read-only: actions, claims, the sweep and the stream all refuse.
 *  - An open stream is re-checked: a password change, a removed seat or an archive ends it, in this process or another.
 *  - Commissioner-only routes check the commissioner under the league lock, so a transfer that lands between the
 *    check and the write is not overtaken by the old commissioner.
 */
class FakeRes extends EventEmitter {
  ended = false;
  write(): boolean {
    return true;
  }
  end(): void {
    this.ended = true;
    this.emit("close");
  }
  as(): ServerResponse {
    return this as unknown as ServerResponse;
  }
}

describe("authorization lifecycle", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const u = { comm: `az_comm_${stamp}`, a: `az_a_${stamp}`, b: `az_b_${stamp}`, c: `az_c_${stamp}`, rando: `az_rando_${stamp}` };
  let reachable = false;
  let leagueId = "";
  let invite = "";
  let baseUrl = "";

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    for (const id of Object.values(u)) {
      await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [id]);
    }
    leagueId = (await createOnlineLeague(u.comm, { name: "Authz Lifecycle", humanSlots: 4 })).leagueId;
    invite = (await pool.query<{ invite_code: string }>(`SELECT invite_code FROM leagues WHERE id = $1`, [leagueId])).rows[0]!.invite_code;
    await claimTeam(leagueId, u.a, "KC");
    await claimTeam(leagueId, u.b, "BUF");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
      for (const id of Object.values(u)) {
        await pool.query(`DELETE FROM password_changes WHERE user_id = $1`, [id]).catch(() => {});
        await pool.query(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {});
      }
    }
    await pool.end().catch(() => {});
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 120_000);
  const headers = (user: string, issuedAtMs?: number) => {
    const real = signSession(user);
    return { cookie: `sid=${real}`, "content-type": "application/json", ...(issuedAtMs ? {} : {}) };
  };
  const post = (user: string, path: string, body: unknown = {}) =>
    fetch(`${baseUrl}/leagues/${leagueId}${path}`, { method: "POST", headers: headers(user), body: JSON.stringify(body) });
  const seatOf = async (user: string) =>
    (await pool.query(`SELECT team_code FROM franchises WHERE league_id = $1 AND user_id = $2`, [leagueId, user])).rows[0]?.team_code as string | undefined;

  maybe("claiming needs the invite code: an unrelated account with only the league id is refused", async () => {
    for (const body of [{ teamCode: "DEN" }, { teamCode: "DEN", inviteCode: "WRONGCODE" }, { teamCode: "DEN", inviteCode: "" }]) {
      const res = await post(u.rando, "/claim", body);
      expect(res.status).toBe(403);
    }
    expect(await seatOf(u.rando)).toBeUndefined();
    const ok = await post(u.rando, "/claim", { teamCode: "DEN", inviteCode: invite.toLowerCase().replace(/^(.{3})/, "$1-") });
    expect(ok.status).toBe(200); // pasted with a dash and in lower case, as the join screen allows
    expect(await seatOf(u.rando)).toBe("DEN");
  });

  maybe("a member who left, or was removed, cannot walk back in with only the league id", async () => {
    expect((await post(u.b, "/leave")).status).toBe(200);
    expect(await seatOf(u.b)).toBeUndefined();
    expect((await post(u.b, "/claim", { teamCode: "BUF" })).status).toBe(403);
    expect((await post(u.comm, "/admin/vacate", { teamCode: "DEN" })).status).toBe(200);
    expect((await post(u.rando, "/claim", { teamCode: "DEN" })).status).toBe(403);
    expect(await seatOf(u.rando)).toBeUndefined();
    // the commissioner, who needs no code, can still take a team
    expect((await post(u.comm, "/claim", { teamCode: "DEN" })).status).toBe(200);
    expect(await seatOf(u.comm)).toBe("DEN");
  });

  maybe("commissioner authority is checked under the league lock: a transfer in flight beats the old commissioner's request", async () => {
    // hold the league row the way a transfer does, queue the old commissioner's requests behind it, then commit the transfer
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE`, [leagueId]);
      const before = (await readLeague(leagueId))!.state.config;
      const pending = [
        post(u.comm, "/admin/config", { patch: { talentImpact: "extreme" } }),
        post(u.comm, "/admin/vacate", { teamCode: "KC" }),
        post(u.comm, "/admin/advance", { stage: "setup" }),
        post(u.comm, "/admin/take-turn", {}),
        post(u.comm, "/admin/reset-code", { teamCode: "KC" }),
      ];
      // wait until a request is actually blocked on the row lock (the rest queue in-process behind it)
      for (let i = 0; i < 100; i++) {
        const waiting = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`);
        if (waiting.rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await holder.query(`UPDATE leagues SET commissioner = $2 WHERE id = $1`, [leagueId, u.a]);
      await holder.query("COMMIT");
      const statuses = (await Promise.all(pending)).map((r) => r.status);
      expect(statuses).toEqual([403, 403, 403, 403, 403]);
      expect(await seatOf(u.a)).toBe("KC");
      expect((await readLeague(leagueId))!.state.config).toEqual(before);
      const issued = await pool.query(`SELECT 1 FROM password_resets WHERE user_id = $1`, [u.a]);
      expect(issued.rowCount).toBe(0);
    } finally {
      holder.release();
    }
    // and the new commissioner's identical request goes through
    expect((await post(u.a, "/admin/config", { patch: { talentImpact: "realistic" } })).status).toBe(200);
    await pool.query(`UPDATE leagues SET commissioner = $2 WHERE id = $1`, [leagueId, u.comm]);
  });

  maybe("an open stream ends after a password change or when its seat goes, and a stale cookie is refused on reconnect", async () => {
    const res = new FakeRes();
    const issuedAt = Date.now();
    const close = attachWatcher(res.as(), leagueId, u.a, { version: "1", lastEventId: 0 }, { issuedAt });
    expect(await revalidateWatchers(leagueId)).toBe(0);
    await pool.query(`INSERT INTO password_changes (user_id, changed_at) VALUES ($1, now() + interval '1 minute') ON CONFLICT (user_id) DO UPDATE SET changed_at = EXCLUDED.changed_at`, [u.a]);
    expect(await revalidateWatchers(leagueId)).toBe(1);
    expect(res.ended).toBe(true);
    close();
    // reconnect with the cookie issued before the change
    const reconnect = await fetch(`${baseUrl}/leagues/${leagueId}/stream`, { headers: headers(u.a) });
    expect(reconnect.status).toBe(401);
    await pool.query(`DELETE FROM password_changes WHERE user_id = $1`, [u.a]);

    const res2 = new FakeRes();
    const close2 = attachWatcher(res2.as(), leagueId, u.a, { version: "1", lastEventId: 0 }, { issuedAt: Date.now() });
    await pool.query(`UPDATE franchises SET user_id = NULL WHERE league_id = $1 AND user_id = $2`, [leagueId, u.a]); // removed by another process
    expect(await revalidateWatchers(leagueId)).toBe(1);
    expect(res2.ended).toBe(true);
    close2();
    await pool.query(`UPDATE franchises SET user_id = $2 WHERE league_id = $1 AND team_code = 'KC'`, [leagueId, u.a]);
  });

  maybe("an archived league is read-only: actions, claims, the sweep and the stream all refuse", async () => {
    expect((await post(u.comm, "/admin/archive")).status).toBe(200);
    const versionBefore = (await pool.query<{ version: string }>(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.version;
    for (const [user, path, body] of [
      [u.comm, "/admin/config", { patch: { talentImpact: "extreme" } }],
      [u.comm, "/admin/pause", {}],
      [u.comm, "/admin/vacate", { teamCode: "KC" }],
      [u.a, "/leave", {}],
      [u.c, "/claim", { teamCode: "NYJ", inviteCode: invite }],
      [u.a, "/actions/strategy", { strategy: "run_heavy" }],
    ] as const) {
      const res = await post(user, path, body);
      expect(res.status, path).toBeGreaterThanOrEqual(400);
    }
    expect((await fetch(`${baseUrl}/leagues/${leagueId}/stream`, { headers: headers(u.a) })).status).toBe(409);
    // an expired clock in an archived league is not swept
    await pool.query(`UPDATE league_state SET phase_ends_at = now() - interval '1 hour' WHERE league_id = $1`, [leagueId]);
    expect((await sweep()).map((r) => r.leagueId)).not.toContain(leagueId);
    const versionAfter = (await pool.query<{ version: string }>(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.version;
    expect(versionAfter).toBe(versionBefore);
    // reads still work: the league is archived, not deleted
    expect((await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: headers(u.a) })).status).toBe(200);
    // and an open stream is closed
    const res = new FakeRes();
    const close = attachWatcher(res.as(), leagueId, u.a, { version: "1", lastEventId: 0 });
    expect(await revalidateWatchers(leagueId)).toBe(1);
    close();
  });
});
