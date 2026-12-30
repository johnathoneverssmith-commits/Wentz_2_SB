import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { DEFAULT_PLAN } from "@/state/gamePlan.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import { MockSimulationService } from "@/sim/MockSimulationService";

import { setPrerequisitesForTest } from "../src/betting/prerequisites.js";
import { board, quoteBet } from "../src/betting/service.js";
import { onTurn, placeTurn } from "./helpers/betting-turn.js";
import { passDraftTurn } from "../src/betting/service.js";
import { pool } from "../src/db.js";
import { writeSideGames } from "../src/sideGames.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Betting beside #155's background block preparation, with REAL worker threads on a real PostgreSQL and the REAL activation
 * probe (so it also proves #152's per-league secret and #155's interface are what betting looks for). Placement and board
 * reads, even in the middle of a preparation, must leave the prepared entry, its version, the epoch/debounce and the league
 * row alone; the advancement must still apply the prepared block, and the markets must close with it.
 *
 * Skipped, by name, in a tree that does not contain preparation (the check runs where #155 is merged).
 */
const installed = existsSync(new URL("../src/prepare.ts", import.meta.url)) && existsSync(new URL("./helpers/prepare-harness.ts", import.meta.url));
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
type Harness = {
  startRealPreparation: () => void;
  stopPreparation: () => void;
  recordPrepLog: () => () => void;
  prepLog: Record<string, any>[];
  until: (pred: () => boolean, ms?: number, label?: string) => Promise<void>;
  hasEntry: (id: string) => boolean;
  settle: (ms: number) => Promise<unknown>;
};
let H: Harness;
let P: { prepareStats: () => { entries: string[]; versions: Record<string, string>; queued: string[]; running: string | null } };
let F: any;
let fx: any;
let reachable = false;
let restoreLog = () => {};

beforeAll(async () => {
  if (!installed) return;
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  // by computed path: this tree may not contain them (see `installed`)
  H = (await import(/* @vite-ignore */ [".", "helpers", "prepare-harness.js"].join("/"))) as unknown as Harness;
  F = await import(/* @vite-ignore */ [".", "helpers", "prepare-fixture.js"].join("/"));
  P = (await import(/* @vite-ignore */ ["..", "src", "prepare.js"].join("/"))) as typeof P;
  process.env.BETTING_ENABLED = "1"; // off by default, under test too
  setPrerequisitesForTest(null); // the real probe
  fx = await F.makeFixture(pool, "bprep");
  await writeSideGames(pool, fx.leagueId, { betting: true }, "test"); // (this fixture inserts its league itself, so it has no switch of its own)
  restoreLog = H.recordPrepLog();
});
afterAll(async () => {
  restoreLog();
  if (installed) H?.stopPreparation();
  if (reachable) await F.dropFixture(pool, fx);
  await pool.end().catch(() => {});
});

const maybe = (name: string, fn: () => Promise<void>) =>
  it(installed && url ? name : `${name} — SKIPPED (${installed ? "no DATABASE_URL" : "no preparation module in this tree"})`, async () => {
    if (!installed || !reachable) return;
    await fn();
  }, 240_000);
const key = (g: { week: number; homeTeam: string; awayTeam: string }) => `${g.week}:${g.homeTeam}:${g.awayTeam}`;

/** Ends the window's betting draft the way a league does before its commissioner presses the button: everyone has passed. */
async function finishDraft(leagueId: string, users: string[]): Promise<void> {
  for (const u of users) await passDraftTurn(leagueId, u, { turn: await onTurn(leagueId, u) }).catch(() => undefined);
}

describe("betting beside background preparation", () => {
  maybe("placing, quoting and reading the board during and after a preparation touch nothing it prepared; the press still applies it and closes the market", async () => {
    // park at the preseason checkpoint with a real schedule and full rosters
    const { state } = await F.readRow(pool, fx.leagueId);
    state.stage = "preseason";
    state.readiness = {};
    state.games = [];
    state.week = 1;
    state.gamePlans = {};
    if (!Object.values(state.players).some((p: any) => p.nfl_team === "KC" && !p.free_agent)) fillRosterGaps(state);
    if (!state.schedule?.length) state.schedule = new MockSimulationService().generateSchedule(state.season, Object.keys(state.teams));
    await F.writeRow(pool, fx.leagueId, state);
    const gb = fx.seat("GB");
    const kc = fx.seat("KC");
    const { saveGamePlan } = await import("../src/actions.js");
    const { readyUp } = await import("../src/phases.js");

    H.startRealPreparation();
    await saveGamePlan(gb, { ...DEFAULT_PLAN, blitz: 7 }); // a real commit: wakes the preparer
    // a placement while the preparation is queued or running
    const s0 = (await F.readRow(pool, fx.leagueId)).state as LeagueState;
    const g = s0.schedule.find((x) => x.phase === "REG" && x.week === 1 && x.homeTeam !== "GB" && x.awayTeam !== "GB" && x.homeTeam !== "KC" && x.awayTeam !== "KC")!;
    const legs = [{ kind: "total", game: key(g), side: "over" }];
    const mid = P.prepareStats();
    const placedDuring = await quoteBet(fx.leagueId, gb.userId, { legs, stake: 20 }).then((q) => placeTurn(fx.leagueId, gb.userId, { token: q.token, key: `prep-during-${Date.now()}` }));
    expect(placedDuring.bet.status).toBe("open");
    void mid;

    await H.until(() => H.prepLog.filter((e) => e.event === "prepared").length >= 1 && H.hasEntry(fx.leagueId), 120_000, "a prepared block");
    expect(H.prepLog.filter((e) => e.event === "invalidated")).toEqual([]); // the placement did not unprepare it

    const rowBefore = await F.readRow(pool, fx.leagueId);
    const stats = JSON.stringify(P.prepareStats());
    const logLen = H.prepLog.length;
    // more of everything, now that a prepared block exists
    for (const [u, side] of [[kc.userId, "under"], [gb.userId, "over"], [kc.userId, "over"]] as const) {
      const q = await quoteBet(fx.leagueId, u, { legs: [{ kind: "total", game: key(g), side }], stake: 15 });
      await placeTurn(fx.leagueId, u, { token: q.token, key: `prep-after-${u}-${side}-${Date.now()}` });
      await board(fx.leagueId, u);
    }
    expect(JSON.stringify(P.prepareStats())).toBe(stats); // entries, versions, queue and runner: exactly as they were
    expect(H.prepLog.length).toBe(logLen); // and nothing was logged: no hit, miss, invalidation or new preparation
    const rowAfter = await F.readRow(pool, fx.leagueId);
    expect(rowAfter.version).toBe(rowBefore.version);
    expect(JSON.stringify(rowAfter.state)).toBe(JSON.stringify(rowBefore.state));

    // the press: the prepared block is applied (a hit), and the markets close with it
    const token = checkpointToken((await F.readRow(pool, fx.leagueId)).state)!;
    await finishDraft(fx.leagueId, [gb.userId, kc.userId]);
    await readyUp(fx.leagueId, gb.gmId, true, "preseason", gb, token);
    expect(H.prepLog.filter((e) => e.event === "hit")).toHaveLength(1);
    const after = await board(fx.leagueId, gb.userId);
    expect(after.bets.filter((b) => b.status === "open").length).toBe(2); // placed before the checkpoint: stand
    expect(after.games.some((x) => x.game === key(g))).toBe(false); // the first block's markets are closed (a later block may be open)
    const q = await quoteBet(fx.leagueId, gb.userId, { legs, stake: 20 }).catch((e: Error) => e);
    expect(String((q as Error).message)).toMatch(/closed|isn't open|not on the board/i);
    expect((await pool.query(`SELECT status FROM betting_market_locks WHERE league_id=$1 ORDER BY lock_key`, [fx.leagueId])).rows.map((r) => r.status)).toEqual(["closed", "closed"]);
    setPrerequisitesForTest(null);
  });
});

/**
 * MEASUREMENT (not a pass/fail check; set BETTING_MEASURE=1): placement latency and advancement duration, with background
 * preparation off and on, with and without placements arriving while the advancement runs. Prints one JSON line.
 */
describe("measurement: placement latency and advancement duration", () => {
  const measuring = process.env.BETTING_MEASURE === "1";
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
  const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))] ?? NaN;
  it.skipIf(!measuring || !installed || !url)("prints the numbers", async () => {
    if (!reachable) return;
    const { saveGamePlan } = await import("../src/actions.js");
    const { readyUp } = await import("../src/phases.js");
    const gb = fx.seat("GB");
    const kc = fx.seat("KC");
    const out: Record<string, unknown> = {};
    // production's shape: blocks are deferred into the league transaction and simulated on a real worker thread, not on the
    // event loop (otherwise the loop itself stalls every request in this process for the length of the simulation)
    const { deferBlockJobs } = await import("../src/blockJobs.js");
    const sp = await import("../src/simPool.js");
    const { Worker } = await import("node:worker_threads");
    deferBlockJobs(true);
    sp.setWorkerFactoryForTest(() => new Worker(new URL("../src/simWorker.ts", import.meta.url), { execArgv: ["--import", "tsx"], env: { ...process.env, TSX_TSCONFIG_PATH: new URL("../tsconfig.json", import.meta.url).pathname } }));
    const park = async () => {
      for (const t of ["betting_claims", "betting_drafts", "betting_market_locks", "bets", "points_ledger", "points_accounts"]) await pool.query(`DELETE FROM ${t} WHERE league_id = $1`, [fx.leagueId]);
      const { state } = await F.readRow(pool, fx.leagueId);
      state.stage = "preseason";
      state.readiness = {};
      state.games = [];
      state.week = 1;
      state.gamePlans = {};
      delete state.statLedger;
      if (!state.schedule?.length) state.schedule = new MockSimulationService().generateSchedule(state.season, Object.keys(state.teams));
      await F.writeRow(pool, fx.leagueId, state);
      return state as LeagueState;
    };
    for (const mode of ["prepare-off", "prepare-on"] as const) {
      const idle: number[] = [];
      const advAlone: number[] = [];
      const advLoaded: number[] = [];
      const underLoad: number[] = [];
      let accepted = 0;
      let refusedClosing = 0;
      let refusedOther = 0;
      const reasons: Record<string, number> = {};
      const closedAfter: number[] = [];
      for (let round = 0; round < 6; round++) {
        H.prepLog.length = 0;
        deferBlockJobs(true); // the production shape in both modes (stopPreparation resets it)
        if (mode === "prepare-on") H.startRealPreparation();
        const s = await park();
        await saveGamePlan(gb, { ...DEFAULT_PLAN, blitz: 3 + round });
        if (mode === "prepare-on") await H.until(() => H.prepLog.some((e) => e.event === "prepared") && H.hasEntry(fx.leagueId), 120_000, "prepared");
        const g = s.schedule.find((x) => x.phase === "REG" && x.week === 1 && !["GB", "KC"].includes(x.homeTeam) && !["GB", "KC"].includes(x.awayTeam))!;
        const legs = [{ kind: "total", game: key(g), side: "over" }];
        const place = async (u: string, k: string) => {
          const t = Date.now();
          try {
            const q = await quoteBet(fx.leagueId, u, { legs, stake: 10 });
            await placeTurn(fx.leagueId, u, { token: q.token, key: k });
            return { ms: Date.now() - t, ok: true as const };
          } catch (e) {
            return { ms: Date.now() - t, ok: false as const, msg: (e as Error).message };
          }
        };
        for (let i = 0; i < 6; i++) idle.push((await place(i % 2 ? kc.userId : gb.userId, `idle-${mode}-${round}-${i}`)).ms);
        const token = checkpointToken((await F.readRow(pool, fx.leagueId)).state)!;
        const loaded = round % 2 === 1;
        let done = false;
        // KC alone holds the clock (the order is the test's to set), so the child's selections are valid turns until the window closes
        await pool.query(`UPDATE betting_drafts SET status = 'open', turn_started_at = now(), cursor = jsonb_build_object('order', jsonb_build_array($2::text), 'turn', 0, 'round', 1, 'done', '[]'::jsonb, 'picks', '{}'::jsonb) WHERE league_id = $1`, [fx.leagueId, kc.userId]);
        const startGun = Date.now() + 5000;
        const burst = loaded
          ? new Promise<{ ok: boolean; message?: string; ms: number; at: number }[]>((resolve, reject) => {
              const p = spawn(process.execPath, ["--import", "tsx", "test/helpers/betting-child.ts"], {
                cwd: new URL("..", import.meta.url).pathname,
                env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json", NODE_ENV: "test", LEAGUE: fx.leagueId, BET_USER: kc.userId, DIRECT: "1", LEGS: JSON.stringify(legs), STAKE: "10", COUNT: "120", START_AT: String(startGun) },
              });
              let buf = "";
              p.stdout.on("data", (d: Buffer) => (buf += d));
              p.stderr.on("data", (d: Buffer) => (buf += d));
              p.on("close", () => {
                const m = /RESULT (.*)/.exec(buf);
                if (m) resolve(JSON.parse(m[1]!));
                else reject(new Error(`child: ${buf.slice(-400)}`));
              });
            })
          : Promise.resolve([]);
        await new Promise((r) => setTimeout(r, loaded ? Math.max(0, startGun + 400 - Date.now()) : 0)); // the child is already placing when the press lands
        // the draft is still open when the button is pressed: the absent GM's turn has run out, which is what lets a real press through
        await pool.query(`UPDATE betting_drafts SET turn_started_at = now() - interval '30 days' WHERE league_id = $1`, [fx.leagueId]);
        const t0 = Date.now();
        const press = readyUp(fx.leagueId, gb.gmId, true, "preseason", gb, token).then(() => {
          done = true;
          return Date.now() - t0;
        });
        // the load comes from a SECOND PROCESS (its own event loop): a stall in the server process's loop cannot be mistaken for a
        // database wait, and a database wait cannot hide behind it
        const adv = await press;
        const lockedRow = (await pool.query(`SELECT (extract(epoch from locked_at) * 1000)::bigint AS ms FROM betting_market_locks WHERE league_id = $1 AND lock_key LIKE '%:reg:w1'`, [fx.leagueId])).rows[0];
        if (loaded && lockedRow) closedAfter.push(Number(lockedRow.ms) - t0);
        const child = await burst;
        if (loaded && process.env.BETTING_MEASURE_TRACE === "1") {
          // the first attempt of each kind of outcome, as an offset from the press: when the window closed and what each side saw
          const kinds = new Map<string, number>();
          for (const r of child) if (!kinds.has(`${r.ok}:${(r.message ?? "ok").slice(0, 28)}`)) kinds.set(`${r.ok}:${(r.message ?? "ok").slice(0, 28)}`, r.at - t0);
          process.stdout.write(`TRACE ${mode} round ${round} adv=${adv} ${JSON.stringify([...kinds])} closedAt=${closedAfter.at(-1)}\n`);
        }
        for (const r of child.filter((x) => x.at >= t0 && x.at <= t0 + adv)) {
          underLoad.push(r.ms);
          if (r.ok) accepted++;
          else if (/closing|closed/i.test(r.message ?? "")) refusedClosing++;
          else {
            refusedOther++;
            reasons[(r.message ?? "?").slice(0, 60)] = (reasons[(r.message ?? "?").slice(0, 60)] ?? 0) + 1;
          }
        }
        (loaded ? advLoaded : advAlone).push(adv);
        H.stopPreparation();
      }
      out[mode] = {
        placementIdleMs: { median: median(idle), p95: p95(idle), n: idle.length },
        placementDuringAdvanceMs: { median: median(underLoad), p95: p95(underLoad), max: Math.max(...underLoad, 0), n: underLoad.length },
        advanceMs: { alone: advAlone, withPlacements: advLoaded },
        placementOutcomesDuringAdvance: { accepted, refusedClosing, refusedOther, reasons },
        windowClosedMsAfterPressStarted: closedAfter,
      };
    }
    sp.setWorkerFactoryForTest(null);
    sp.shutdownSimPool();
    deferBlockJobs(false);
    process.stdout.write(`MEASURE ${JSON.stringify(out)}\n`);
  }, 900_000);
});
