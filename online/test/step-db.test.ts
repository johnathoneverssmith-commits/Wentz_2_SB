import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { fillRosterGaps } from "@/state/seed.ts";

import { deferBlockJobs, runOrDefer } from "../src/blockJobs.js";
import { pool, withLeague } from "../src/db.js";
import { recordPrepLog, prepLog } from "./helpers/prepare-harness.js";
import { playingNow, startStepping } from "../src/stepRunner.js";
import { dropFixture, makeFixture, readRow, writeRow, type Fixture } from "./helpers/prepare-fixture.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/** The edges of playing a block ahead of its transaction that a real press does not reach (step-http.test.ts has those). */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
let f: Fixture;
let restore = () => {};
beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  f = await makeFixture(pool, "step");
  restore = recordPrepLog();
});
afterEach(() => {
  startStepping({ STEP_BLOCKS: "off" });
  deferBlockJobs(false);
});
afterAll(async () => {
  restore();
  if (reachable) await dropFixture(pool, f);
  await pool.end().catch(() => {});
});
const maybe = (name: string, fn: () => Promise<void>) => it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => { if (reachable) await fn(); }, 120_000);

async function park(): Promise<void> {
  const { state } = await readRow(pool, f.leagueId);
  Object.assign(state, { stage: "regularSeason", week: 1, games: [], readiness: {} });
  if (!Object.values(state.players).some((p) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
  await writeRow(pool, f.leagueId, state);
  prepLog.length = 0;
}
const modes = () => prepLog.filter((e) => e.event === "league-tx").map((e) => `${e.outcome}${e.sim ? `:${e.sim}` : ""}`);
const oneWeek = { kind: "block", phase: "REG", from: 1, to: 1 } as const;

describe("a block played ahead of its transaction", () => {
  maybe("an action that needs a different block every time is simulated in its transaction in the end, and saved once", async () => {
    startStepping({});
    deferBlockJobs(true);
    await park();
    let calls = 0;
    await withLeague(f.leagueId, async ({ state }) => {
      state.offenseAdjust = ++calls / 1000; // an input that is never the same twice
      runOrDefer(state, { ...oneWeek });
      return { result: null, state };
    });
    expect(calls).toBe(4);
    expect(modes().slice(0, 3)).toEqual(["games-first", "games-first", "games-first"]);
    expect(modes()[3]).toMatch(/^committed/);
    expect((await readRow(pool, f.leagueId)).state.games.length).toBeGreaterThan(10);
    expect((await pool.query(`SELECT 1 FROM block_runs WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
  });

  maybe("a press for another block is refused while one is played, and does not end it", async () => {
    startStepping({});
    deferBlockJobs(true);
    await park();
    const play = (to: number) => withLeague(f.leagueId, async ({ state }) => { runOrDefer(state, { kind: "block", phase: "REG", from: 1, to }); return { result: null, state }; });
    const first = play(3);
    first.catch(() => undefined);
    while (!playingNow(f.leagueId)) await new Promise((r) => setTimeout(r, 5));
    await expect(play(1)).rejects.toMatchObject({ status: 423 });
    expect(playingNow(f.leagueId), "the first is still being played").not.toBeNull();
    await first;
    expect(new Set((await readRow(pool, f.leagueId)).state.games.map((g) => g.week))).toEqual(new Set([1, 2, 3]));
  });

  maybe("while sealed, only a change the games depend on is refused", async () => {
    startStepping({});
    await park();
    await pool.query(`INSERT INTO block_runs (league_id, fingerprint, total, owner, sealed_until) VALUES ($1, 'x', 4, 'another-server', now() + interval '1 minute')`, [f.leagueId]);
    const edit = (change: (s: any) => void) => withLeague(f.leagueId, async ({ state }) => { change(state); return { result: null, state }; });
    await expect(edit((s) => { s.offenseAdjust = 0.5; })).rejects.toMatchObject({ status: 423 });
    await edit((s) => { s.readiness = { ...s.readiness, watched: true }; });
    deferBlockJobs(true);
    // and another press cannot start the same games again
    await expect(withLeague(f.leagueId, async ({ state }) => { runOrDefer(state, { ...oneWeek }); return { result: null, state }; })).rejects.toMatchObject({ status: 423 });
    await pool.query(`UPDATE block_runs SET sealed_until = now() - interval '1 second' WHERE league_id = $1`, [f.leagueId]);
    await edit((s) => { s.offenseAdjust = 0.5; });
  });
});
