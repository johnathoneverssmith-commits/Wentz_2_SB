import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { beginDraft } from "@/state/rules.ts";

import { signSession } from "../src/auth.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Audit regressions over the real routes (a database is needed; skipped, and said so, without one):
 *  - a commissioner who holds no team must not be sent every GM's private draft stars;
 *  - a seat that was vacated no longer belongs to a person, so the strategy that person chose must not become a CPU
 *    GM's "public" identity;
 *  - an archived league "can't be joined" (`archiveLeague`), including by a claim that names the league by id.
 */
describe("hidden information and membership over the routes", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const users = { comm: `ha_comm_${stamp}`, a: `ha_a_${stamp}`, b: `ha_b_${stamp}`, late: `ha_late_${stamp}` };
  let reachable = false;
  let leagueId = "";
  let baseUrl = "";
  const teamA = "KC";
  const teamB = "BUF";
  let gmA = "";
  let gmB = "";

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    for (const u of Object.values(users)) {
      await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    }
    leagueId = (await createOnlineLeague(users.comm, { name: "Hidden Info Audit", humanSlots: 3 })).leagueId;
    gmA = (await claimTeam(leagueId, users.a, teamA)).gmId;
    gmB = (await claimTeam(leagueId, users.b, teamB)).gmId;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
      for (const u of Object.values(users)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 240_000);
  const cookie = (u: string) => ({ cookie: `sid=${signSession(u)}`, "content-type": "application/json" });
  const pull = async (u: string) => ((await (await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: cookie(u) })).json()) as { state: LeagueState }).state;
  const post = (u: string, path: string, body: unknown = {}) =>
    fetch(`${baseUrl}/leagues/${leagueId}${path}`, { method: "POST", headers: cookie(u), body: JSON.stringify(body) });

  maybe("a vacated seat's strategy does not become public", async () => {
    const set = await post(users.b, "/actions/strategy", { strategy: "run_heavy" });
    expect(set.status).toBe(200);
    const seenByA = (await pull(users.a)).gms.find((g) => g.id === gmB)!;
    expect(seenByA.strategy).toBeUndefined(); // private while a person holds the seat
    expect((await post(users.comm, "/admin/vacate", { teamCode: teamB })).status).toBe(200);
    const raw = (await readLeague(leagueId))!.state.gms.find((g) => g.id === gmB)!;
    expect(raw.isHuman).toBe(false);
    for (const u of [users.a, users.comm]) {
      expect((await pull(u)).gms.find((g) => g.id === gmB)!.strategy).toBeUndefined();
    }
    // the same person takes the seat back (removed, so the commissioner re-admits them first), so the rest of the file has its two GMs again
    expect((await post(users.comm, "/admin/readmit", { userId: users.b })).status).toBe(200);
    const code = (await pool.query<{ invite_code: string }>(`SELECT invite_code FROM leagues WHERE id = $1`, [leagueId])).rows[0]!.invite_code;
    expect((await post(users.b, "/claim", { teamCode: teamB, inviteCode: code })).status).toBe(200);
  });

  maybe("a commissioner with no team is not sent any GM's draft stars", async () => {
    await withLeague(leagueId, async (loaded) => {
      const state = loaded.state as LeagueState;
      state.stage = "offseasonDraft";
      beginDraft(state, "rookie");
      state.draft!.targetsByGm = { [gmA]: [state.draftClass[0]!.id], [gmB]: [state.draftClass[1]!.id] };
      return { result: null, state };
    });
    // the fixture really holds the stars, so "absent" below means something
    expect(Object.keys((await readLeague(leagueId))!.state.draft!.targetsByGm)).toEqual(expect.arrayContaining([gmA, gmB]));
    expect(Object.keys((await pull(users.a)).draft!.targetsByGm)).toEqual([gmA]);
    expect(Object.keys((await pull(users.b)).draft!.targetsByGm)).toEqual([gmB]);
    expect((await pull(users.comm)).draft!.targetsByGm).toEqual({});
    // and the stored league is untouched by the redaction
    expect(Object.keys((await readLeague(leagueId))!.state.draft!.targetsByGm)).toEqual(expect.arrayContaining([gmA, gmB]));
  });

  maybe("an archived league cannot be joined by claiming a team in it by id", async () => {
    expect((await post(users.comm, "/admin/archive")).status).toBe(200);
    const code = (await pool.query<{ invite_code: string }>(`SELECT invite_code FROM leagues WHERE id = $1`, [leagueId])).rows[0]!.invite_code;
    const res = await post(users.late, "/claim", { teamCode: "NYJ", inviteCode: code });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const held = await pool.query(`SELECT 1 FROM franchises WHERE league_id = $1 AND user_id = $2`, [leagueId, users.late]);
    expect(held.rowCount).toBe(0);
  });
});
