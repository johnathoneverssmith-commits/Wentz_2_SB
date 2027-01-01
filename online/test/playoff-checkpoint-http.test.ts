import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MockSimulationService } from "@/sim/MockSimulationService";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { fillRosterGaps } from "@/state/seed.ts";

import { signSession } from "../src/auth.js";
import { pool } from "../src/db.js";
import { server } from "../src/index.js";
import { dropFixture, makeFixture, readRow, writeRow, type Fixture } from "./helpers/prepare-fixture.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The checkpoint a client is handed must be the one the server will compare its press with.
 *
 * `GET /leagues/:id` redacts the document in place, bracket included, and used to compute the token afterwards. An NFL
 * bracket opens with its two byes already decided, so the server held `...:WC:2:live` and every client was told
 * `...:WC:0:live`: each press was refused as "already advanced", and an NFL-format league could never start its
 * postseason. The suites that press through the playoffs read the token off the database row, so none of them saw it.
 */
describe("the playoff checkpoint over HTTP", () => {
  let reachable = false;
  let f: Fixture;
  let base = "";

  const call = async (user: number, method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { cookie: `sid=${signSession(f.users[user]!)}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  beforeAll(async () => {
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    f = await makeFixture(pool, "pocheck");
    const { state } = await readRow(pool, f.leagueId);
    if (!Object.values(state.players).some((p) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
    state.stage = "playoffs";
    state.week = 1;
    state.readiness = {};
    state.games = [];
    // both people are in the field, so nobody is waved through as eliminated
    state.teams.GB!.wins = 17;
    state.teams.KC!.wins = 17;
    state.bracket = new MockSimulationService().seedBracket(state);
    await writeRow(pool, f.leagueId, state);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 90_000);

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    if (f) await dropFixture(pool, f);
    await pool.end();
  });

  it("hands every GM the server's own token, and the commissioner's press with it plays each round once", async (ctx) => {
    if (!reachable) return ctx.skip();
    for (const round of ["WC", "DIV", "CONF", "SB"]) {
      const { state } = await readRow(pool, f.leagueId);
      expect(state.bracket!.currentRound).toBe(round);
      const views = [await call(0, "GET", `/leagues/${f.leagueId}`), await call(1, "GET", `/leagues/${f.leagueId}`)];
      for (const v of views) {
        expect(v.status).toBe(200);
        expect(v.body.checkpoint, `${round}: the token a client is given`).toBe(checkpointToken(state));
        // the token is the only thing taken from the full document: the bracket itself is still redacted
        const decided = v.body.state.bracket.matchups.filter((m: { winner: string | null }) => m.winner != null);
        expect(decided, `${round}: nobody has watched a round, so no winner is sent`).toHaveLength(0);
      }
      const press = { ready: true, stage: "playoffs", checkpoint: views[0]!.body.checkpoint };
      const first = await call(0, "POST", `/leagues/${f.leagueId}/actions/ready`, press);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const after = (await readRow(pool, f.leagueId)).state;
      expect(after.games.filter((g) => g.phase === round).length, `${round} was played`).toBeGreaterThan(0);
      // the same press again (a lost reply): refused, nothing more is played
      expect((await call(0, "POST", `/leagues/${f.leagueId}/actions/ready`, press)).status).toBe(409);
      expect((await readRow(pool, f.leagueId)).state.games).toHaveLength(after.games.length);
    }
    const { state } = await readRow(pool, f.leagueId);
    expect(state.bracket!.champion).toBeTruthy();
  }, 120_000);
});
