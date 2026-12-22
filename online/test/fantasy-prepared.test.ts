import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { DEFAULT_PLAN } from "@/state/gamePlan.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { saveGamePlan } from "../src/actions.js";
import { pool } from "../src/db.js";
import { readyUp } from "../src/phases.js";
import { enableFantasy, enroll, setAutopilot, startDraft } from "../src/fantasy/store.js";
import { dropFixture, makeFixture, readRow, writeRow, type Fixture } from "./helpers/prepare-fixture.js";
import { hasEntry, prepLog, recordPrepLog, startRealPreparation, stopPreparation, until } from "./helpers/prepare-harness.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Runtime compatibility with block precomputation (#155), on a real database with real worker threads: a block that is
 * prepared in the background must not lock fantasy early, and the commit that applies it must lock fantasy exactly as an
 * ordinary press would, from a journal that travelled inside the prepared delta.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
let f: Fixture;
let restoreLog = () => {};

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  f = await makeFixture(pool, "fprep");
  restoreLog = recordPrepLog();
});
afterAll(async () => {
  restoreLog();
  stopPreparation();
  if (reachable) await dropFixture(pool, f);
  await pool.end().catch(() => {});
});
afterEach(() => {
  stopPreparation();
  prepLog.length = 0;
});
const maybe = (name: string, fn: () => Promise<void>, timeout = 240_000) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => { if (reachable) await fn(); }, timeout);

const SUPPORTED = ["passYds", "passTd", "passInt", "rushYds", "rushTd", "rec", "recYds", "recTd"] as const;
const supportedOf = (s: any) => Object.fromEntries(SUPPORTED.map((k) => [k, s?.[k] ?? 0]));

describe("fantasy with a prepared block", () => {
  maybe("a prepared block does not lock early; its commit locks every team and scores exactly the block's statistics", async () => {
    const { state } = await readRow(pool, f.leagueId);
    state.stage = "preseason";
    state.readiness = {};
    state.games = [];
    state.week = 1;
    state.gamePlans = {};
    delete (state as { statLedger?: unknown }).statLedger;
    if (!Object.values(state.players).some((p) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
    await writeRow(pool, f.leagueId, state as LeagueState);

    await enableFantasy(f.leagueId, f.users[0], true);
    for (const u of f.users) await enroll(f.leagueId, u);
    await startDraft(f.leagueId, f.users[0]);
    const before = (await readRow(pool, f.leagueId)).state;
    const base: Record<string, any> = {};
    for (const p of Object.values(before.players)) base[p.id] = supportedOf((p as any).season_stats);

    startRealPreparation();
    await saveGamePlan(f.seat("GB"), { ...DEFAULT_PLAN, passRate: 3 }); // a real commit: what wakes the preparer
    await until(() => prepLog.some((e) => e.event === "prepared") && hasEntry(f.leagueId), 120_000, "a prepared block");
    expect(prepLog.find((e) => e.event === "prepared")!.jobs).toEqual(["REG1-4"]);
    // prepared, not committed: fantasy has locked nothing and read nothing from it
    expect((await pool.query(`SELECT 1 FROM fantasy_blocks WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM fantasy_week_stats WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM fantasy_lineups WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);

    // Fantasy's own writes between preparation and the press must not unprepare the block: its switch, enrollment, draft
    // turns and journal are not part of the NFL document, so the prepared fingerprint still matches.
    const nfl = async () => (await pool.query<{ v: string; h: string }>(`SELECT version::text AS v, md5(state::text) AS h FROM league_state WHERE league_id = $1`, [f.leagueId])).rows[0]!;
    const nflBefore = await nfl();
    await enableFantasy(f.leagueId, f.users[0], true); // idempotent
    await setAutopilot(f.leagueId, f.users[1] ?? f.users[0], true);
    await setAutopilot(f.leagueId, f.users[1] ?? f.users[0], false);
    expect(await nfl()).toEqual(nflBefore);
    expect(hasEntry(f.leagueId)).toBe(true); // still prepared
    const token = checkpointToken((await readRow(pool, f.leagueId)).state)!;
    await readyUp(f.leagueId, f.gm.GB, true, "preseason", f.seat("GB"), token);
    expect(prepLog.filter((e) => e.event === "hit")).toHaveLength(1);
    expect(prepLog.some((e) => e.event === "league-tx" && e.sim === "prepared")).toBe(true);

    const after = (await readRow(pool, f.leagueId)).state;
    expect(Object.keys(after).filter((k) => /^fantasy(Football|Journal|Capture)/.test(k))).toEqual([]); // never in the document
    const j = (await pool.query<{ entry: { weeks: number[] } }>(`SELECT entry FROM fantasy_journal WHERE league_id = $1 AND block_first = 1`, [f.leagueId])).rows[0]!.entry; // it travelled inside the prepared delta
    expect(j.weeks).toEqual([1, 2, 3, 4]);
    const blocks = (await pool.query(`SELECT first_week, stats_ok, source FROM fantasy_blocks WHERE league_id = $1`, [f.leagueId])).rows;
    expect(blocks).toEqual([{ first_week: 1, stats_ok: true, source: "journal" }]);
    expect((await pool.query(`SELECT count(*) AS n FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1`, [f.leagueId])).rows[0].n).toBe("10");
    const rows = (await pool.query<{ player_id: string; stats: Record<string, number> }>(`SELECT player_id, stats FROM fantasy_week_stats WHERE league_id = $1`, [f.leagueId])).rows;
    const sums = new Map<string, Record<string, number>>();
    for (const r of rows) { const a = sums.get(r.player_id) ?? {}; for (const k of SUPPORTED) a[k] = (a[k] ?? 0) + (r.stats[k] ?? 0); sums.set(r.player_id, a); }
    expect(sums.size).toBeGreaterThan(50);
    for (const [pid, sum] of sums) {
      const now = supportedOf((after.players[pid] as any)?.season_stats);
      for (const k of SUPPORTED) expect(sum[k] ?? 0, `${pid} ${k}`).toBe(now[k] - base[pid]![k]);
    }
  });
});
