import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import type { ServerResponse } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { signSession } from "../src/auth.js";
import { pool } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { attachWatcher } from "../src/stream.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Leaving versus being removed, and who owns what on a seat that changes hands.
 *
 *  - A member who LEFT rejoins with the invite code and an open seat.
 *  - A member the commissioner REMOVED is refused (403) however well they know the unchanged invite code, until the
 *    commissioner re-admits them (`/admin/readmit`, authorised under the league lock); then the invite works.
 *  - TEAM-owned things (game plan, camp plan, scouting reports) stay with the franchise and pass to its next GM;
 *    PERSON-owned things (strategy, starred prospects, push subscriptions, the seat itself, the stream) go with the
 *    person, and the next GM inherits none of them.
 */
class FakeRes extends EventEmitter {
  ended = false;
  write(): boolean { return true; }
  end(): void { this.ended = true; this.emit("close"); }
  as(): ServerResponse { return this as unknown as ServerResponse; }
}

describe("membership: left versus removed, and seat ownership", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const u = { comm: `mr_comm_${stamp}`, a: `mr_a_${stamp}`, b: `mr_b_${stamp}`, c: `mr_c_${stamp}`, d: `mr_d_${stamp}` };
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
    leagueId = (await createOnlineLeague(u.comm, { name: "Membership", humanSlots: 3 })).leagueId;
    invite = (await pool.query<{ invite_code: string }>(`SELECT invite_code FROM leagues WHERE id = $1`, [leagueId])).rows[0]!.invite_code;
    await claimTeam(leagueId, u.comm, "GB");
    await claimTeam(leagueId, u.a, "KC");
    await claimTeam(leagueId, u.b, "BUF");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
      for (const id of Object.values(u)) await pool.query(`DELETE FROM users WHERE id = $1`, [id]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 120_000);
  const headers = (user: string) => ({ cookie: `sid=${signSession(user)}`, "content-type": "application/json" });
  const post = (user: string, path: string, body: unknown = {}) =>
    fetch(`${baseUrl}/leagues/${leagueId}${path}`, { method: "POST", headers: headers(user), body: JSON.stringify(body) });
  const seatOf = async (user: string) =>
    (await pool.query(`SELECT team_code FROM franchises WHERE league_id = $1 AND user_id = $2`, [leagueId, user])).rows[0]?.team_code as string | undefined;
  const stateOf = async () =>
    (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state;

  maybe("a member who left may rejoin with the invite code and an open seat", async () => {
    expect((await post(u.b, "/leave")).status).toBe(200);
    expect((await post(u.b, "/claim", { teamCode: "BUF" })).status).toBe(403); // no invite, no entry
    const back = await post(u.b, "/claim", { teamCode: "BUF", inviteCode: invite });
    expect(back.status).toBe(200);
    expect(await seatOf(u.b)).toBe("BUF");
  });

  maybe("a removed member is refused with the invite code until the commissioner re-admits them", async () => {
    expect((await post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    expect(await seatOf(u.b)).toBeUndefined();
    const refused = await post(u.b, "/claim", { teamCode: "BUF", inviteCode: invite });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toMatch(/removed you/);
    // another seat, the same answer
    expect((await post(u.b, "/claim", { teamCode: "DEN", inviteCode: invite })).status).toBe(403);
    expect(await seatOf(u.b)).toBeUndefined();

    // the commissioner sees who was removed
    const gms = (await (await fetch(`${baseUrl}/leagues/${leagueId}/gms`, { headers: headers(u.comm) })).json()) as { removed: Array<{ userId: string; readmitted: boolean }> };
    expect(gms.removed).toEqual([expect.objectContaining({ userId: u.b, readmitted: false })]);

    // only the commissioner may re-admit; a member or the removed person themselves may not
    expect((await post(u.a, "/admin/readmit", { userId: u.b })).status).toBe(403);
    expect((await post(u.b, "/admin/readmit", { userId: u.b })).status).toBe(403);
    expect((await post(u.comm, "/admin/readmit", { userId: u.a })).status).toBe(404); // never removed
    expect((await post(u.b, "/claim", { teamCode: "BUF", inviteCode: invite })).status).toBe(403);

    expect((await post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(200);
    // permission is not a key: the invite is still needed
    expect((await post(u.b, "/claim", { teamCode: "BUF" })).status).toBe(403);
    expect((await post(u.b, "/claim", { teamCode: "BUF", inviteCode: invite })).status).toBe(200);
    expect(await seatOf(u.b)).toBe("BUF");
    // the exit is spent: being removed again is a fresh removal
    expect((await pool.query(`SELECT 1 FROM league_exits WHERE league_id = $1 AND user_id = $2`, [leagueId, u.b])).rowCount).toBe(0);
  });

  maybe("re-admission is authorised under the league lock: a commissioner transferred away mid-request is refused", async () => {
    expect((await post(u.comm, "/admin/vacate", { teamCode: "BUF" })).status).toBe(200);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE`, [leagueId]);
      const pending = post(u.comm, "/admin/readmit", { userId: u.b });
      for (let i = 0; i < 100; i++) {
        const waiting = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`);
        if (waiting.rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await holder.query(`UPDATE leagues SET commissioner = $2 WHERE id = $1`, [leagueId, u.a]);
      await holder.query("COMMIT");
      expect((await pending).status).toBe(403);
    } finally {
      holder.release();
    }
    await pool.query(`UPDATE leagues SET commissioner = $2 WHERE id = $1`, [leagueId, u.comm]);
    expect((await pool.query(`SELECT readmitted_at FROM league_exits WHERE league_id = $1 AND user_id = $2`, [leagueId, u.b])).rows[0]!.readmitted_at).toBeNull();
    // leave it as a clean slate for the next test: re-admit and take the seat back
    expect((await post(u.comm, "/admin/readmit", { userId: u.b })).status).toBe(200);
    expect((await post(u.b, "/claim", { teamCode: "BUF", inviteCode: invite })).status).toBe(200);
  });

  maybe("a vacated seat keeps the team's plans and scouting for its next GM, and nothing that was the person's", async () => {
    // the seat holder builds up both kinds of state
    const before = await stateOf();
    const gm = before.gms.find((g) => g.teamCode === "KC")!;
    before.gamePlans = { ...(before.gamePlans ?? {}), KC: { blitz: 40 } as never };
    before.scouting = { year: before.season, reports: { KC: { p1: { estimate: 70, lo: 60, hi: 80 } } } };
    before.draftTargets = { ...(before.draftTargets ?? {}), [gm.id]: ["prospect-1"] };
    gm.strategy = "run_heavy" as never;
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [leagueId, JSON.stringify(before)]);
    await pool.query(`INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES ($1, $2, 'k', 'a') ON CONFLICT DO NOTHING`, [`https://push.example/${stamp}`, u.a]);
    const stream = new FakeRes();
    attachWatcher(stream.as(), leagueId, u.a, { version: "1", lastEventId: 0 });

    expect((await post(u.comm, "/admin/vacate", { teamCode: "KC" })).status).toBe(200);
    // the person: no seat, no access on any pull, stream pruned, notifications no longer reach them
    expect(await seatOf(u.a)).toBeUndefined();
    expect((await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: headers(u.a) })).status).toBe(403);
    expect((await fetch(`${baseUrl}/leagues/${leagueId}/stream`, { headers: headers(u.a) })).status).toBe(403);
    expect(stream.ended).toBe(true);
    const reach = await pool.query(
      `SELECT 1 FROM franchises f JOIN push_subscriptions p ON p.user_id = f.user_id WHERE f.league_id = $1 AND f.team_code = 'KC'`,
      [leagueId],
    );
    expect(reach.rowCount).toBe(0);

    // the franchise: team-owned stays, person-owned is gone
    const mid = await stateOf();
    const gmMid = mid.gms.find((g) => g.id === gm.id)!;
    expect(mid.gamePlans?.KC).toBeDefined();
    expect(mid.scouting?.reports.KC?.p1).toBeDefined();
    expect(gmMid.strategy).toBeUndefined();
    expect(mid.draftTargets?.[gm.id]).toBeUndefined();

    // the next GM inherits the team's, and none of the person's
    expect((await post(u.d, "/claim", { teamCode: "KC", inviteCode: invite })).status).toBe(200);
    const next = (await (await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: headers(u.d) })).json()) as { state: LeagueState };
    expect(next.state.gamePlans?.KC).toBeDefined();
    // (scouting reaches a client only while the rookie draft is open, so the stored ledger is what is checked)
    expect((await stateOf()).scouting?.reports.KC?.p1).toBeDefined();
    expect(next.state.draftTargets?.[gm.id]).toBeUndefined();
    expect(next.state.gms.find((g) => g.id === gm.id)?.strategy).toBeUndefined();
    // and the former member's push subscription is still theirs, tied to their account alone
    expect((await pool.query(`SELECT user_id FROM push_subscriptions WHERE endpoint = $1`, [`https://push.example/${stamp}`])).rows[0]!.user_id).toBe(u.a);
    await pool.query(`DELETE FROM push_subscriptions WHERE user_id = $1`, [u.a]);
  });
});
