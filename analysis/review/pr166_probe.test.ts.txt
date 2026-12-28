// Agent C review probe for PR #166. Not part of any test run here: copy into online/test/ of a checkout of 86cdbcad.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fillRosterGaps } from "@/state/seed.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { deferBlockJobs } from "../src/blockJobs.js";
import { pool } from "../src/db.js";
import { forceAdvance, readyUp } from "../src/phases.js";
import { canonical } from "../src/prepareCore.js";
import { playingNow, startStepping } from "../src/stepRunner.js";
import { dropFixture, makeFixture, readRow, writeRow, type Fixture } from "./helpers/prepare-fixture.js";
import { prepLog, recordPrepLog } from "./helpers/prepare-harness.js";
import { prepareDatabase } from "./requireDatabase.js";

let f: Fixture;
let restore = () => {};
beforeAll(async () => {
  const a = await prepareDatabase(pool);
  if (!a.reachable) throw new Error("no database");
  f = await makeFixture(pool, "agentc");
  restore = recordPrepLog();
});
afterAll(async () => {
  restore();
  await dropFixture(pool, f);
  await pool.end().catch(() => {});
});
const out = (...a: unknown[]) => process.stdout.write(`PROBE ${a.join(" ")}\n`);

async function park(stage: string): Promise<void> {
  const { state } = await readRow(pool, f.leagueId);
  Object.assign(state, { stage, week: 0, games: [], readiness: {}, coachingMarket: null, bracket: null });
  if (!Object.values(state.players).some((p) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
  await writeRow(pool, f.leagueId, state);
  await pool.query(`DELETE FROM block_runs WHERE league_id = $1`, [f.leagueId]);
}
const IN_PLAY = new Set(["coachingHiring", "preseason", "leagueDevelopments", "regularSeason", "tradeDeadline", "playoffs"]);

async function season(stepping: boolean): Promise<{ doc: string; modes: string[][]; games: number; champion: unknown }> {
  startStepping(stepping ? {} : { STEP_BLOCKS: "off" });
  deferBlockJobs(true);
  const modes: string[][] = [];
  for (let i = 0; i < 40; i++) {
    const { state } = await readRow(pool, f.leagueId);
    if (state.stage.startsWith("offseason")) break;
    prepLog.length = 0;
    const t = Date.now();
    await forceAdvance(f.leagueId, f.users[0], state.stage, checkpointToken(state) ?? undefined, true);
    const m = prepLog.filter((e) => e.event === "league-tx").map((e) => `${e.outcome}${e.sim ? `:${e.sim}` : ""}`);
    modes.push(m);
    out(stepping ? "on " : "off", state.stage, state.week, m.join(","), `${Date.now() - t}ms`);
  }
  const { state } = await readRow(pool, f.leagueId);
  out("ended at", state.stage, state.week, "round", String(state.bracket?.currentRound ?? "-"));
  const doc = { ...state } as Record<string, unknown>;
  delete doc.stageDeadlineAt;
  return { doc: canonical(doc), modes, games: state.games.length, champion: state.bracket?.champion ?? null };
}

describe("agent C probes of #166", () => {
  it("a whole season, stepped, commits the document an inline season commits", async () => {
    await park("coachingHiring");
    const start = await readRow(pool, f.leagueId);
    const on = await season(true);
    await writeRow(pool, f.leagueId, start.state);
    await pool.query(`DELETE FROM block_runs WHERE league_id = $1`, [f.leagueId]);
    const off = await season(false);
    out("games on/off", on.games, off.games, "champion", JSON.stringify(on.champion), JSON.stringify(off.champion));
    out("documents equal", on.doc === off.doc);
    if (on.doc !== off.doc) {
      const a = JSON.parse(on.doc), b = JSON.parse(off.doc);
      out("differing keys", Object.keys({ ...a, ...b }).filter((k) => canonical(a[k]) !== canonical(b[k])).join(","));
    }
    for (const m of on.modes) expect(m.filter((x) => x.startsWith("games-first")).length).toBeLessThanOrEqual(1);
    expect(on.doc).toBe(off.doc);
  }, 900_000);

  it("another GM withdrawing ready during the run", async () => {
    startStepping({});
    deferBlockJobs(true);
    await park("coachingHiring");
    const stage = "coachingHiring";
    await readyUp(f.leagueId, f.gm.GB, true, stage, f.seat("GB"));
    const press = readyUp(f.leagueId, f.gm.KC, true, stage, f.seat("KC"));
    while (!playingNow(f.leagueId)) await new Promise((r) => setTimeout(r, 2));
    out("locks during run", (await pool.query(`SELECT lock_key FROM betting_market_locks WHERE league_id = $1`, [f.leagueId])).rowCount);
    const mid = await readRow(pool, f.leagueId);
    out("presser shown ready during run", String(mid.state.readiness[f.gm.KC] ?? false));
    await readyUp(f.leagueId, f.gm.GB, false, stage, f.seat("GB"));
    const res = await press;
    const after = await readRow(pool, f.leagueId);
    const run = await pool.query(`SELECT done, total, press, sealed_until FROM block_runs WHERE league_id = $1`, [f.leagueId]);
    out("press result", JSON.stringify(res), "stage", after.state.stage, "games", after.state.games.length, "kept", JSON.stringify(run.rows[0] ?? null));
  }, 300_000);

  it("betting window while the season block is played", async () => {
    startStepping({});
    deferBlockJobs(true);
    await park("leagueDevelopments");
    await pool.query(`DELETE FROM betting_market_locks WHERE league_id = $1`, [f.leagueId]);
    const { state } = await readRow(pool, f.leagueId);
    const press = forceAdvance(f.leagueId, f.users[0], state.stage, checkpointToken(state) ?? undefined, true);
    while (!playingNow(f.leagueId)) await new Promise((r) => setTimeout(r, 2));
    out("lock rows visible during run", (await pool.query(`SELECT lock_key FROM betting_market_locks WHERE league_id = $1`, [f.leagueId])).rowCount);
    await press;
    out("lock rows after commit", JSON.stringify((await pool.query(`SELECT lock_key,status FROM betting_market_locks WHERE league_id = $1`, [f.leagueId])).rows));
  }, 300_000);
});
