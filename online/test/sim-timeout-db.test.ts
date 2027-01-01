import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { deferBlockJobs } from "../src/blockJobs.js";
import { pool } from "../src/db.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { forceAdvance, readyUp } from "../src/phases.js";
import { requestBudgetMs, setRequestBudgetForTest, withLeague } from "../src/db.js";
import { runOrDefer } from "../src/blockJobs.js";
import { setSimLimitsForTest, setWorkerFactoryForTest, shutdownSimPool, simPoolStats } from "../src/simPool.js";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A simulation worker that accepts a block and never answers, under a real league transaction on native PostgreSQL.
 *
 * The press holds the league's row lock and a connection while the block is simulated; with no deadline a hung worker
 * would hold both for ever. Here the real worker manager (`simPool.ts`) has a short deadline and a REAL worker thread
 * that spins; what is checked is what the database and the GM are left with:
 *  - the deadline fires, the transaction rolls back and the row lock is released (versus held while it hangs);
 *  - games, version, readiness and checkpoint are unchanged, and nothing is half-written;
 *  - the same token then succeeds exactly once, and a resend is refused;
 *  - a late reply from the abandoned worker changes nothing;
 *  - concurrent presses all settle, and advance at most once afterwards;
 *  - the log says what happened without leaking the plan, league document or credentials.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`st_a_${stamp}`, `st_b_${stamp}`] as const;
let leagueId = "";
const gm: Record<string, string> = {};
const seat = (code: "GB" | "KC") => ({ leagueId, userId: code === "GB" ? users[0] : users[1], teamCode: code, gmId: gm[code]! });

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of users) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  }
  leagueId = (await createOnlineLeague(users[0], { name: "Sim Timeout", humanSlots: 2 })).leagueId;
  gm.GB = (await claimTeam(leagueId, users[0], "GB")).gmId;
  gm.KC = (await claimTeam(leagueId, users[1], "KC")).gmId;
});

afterAll(async () => {
  deferBlockJobs(false);
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const maybe = (name: string, fn: () => Promise<void>, timeout?: number) =>
  it(
    url ? name : `${name} — SKIPPED, no DATABASE_URL`,
    async () => {
      if (!reachable) return;
      await fn();
    },
    timeout,
  );

const read = async () => (await pool.query<{ state: LeagueState; version: string }>(`SELECT state, version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!;
const write = async (state: LeagueState) =>
  pool.query(`UPDATE league_state SET state = $2, stage = $3, version = version + 1 WHERE league_id = $1`, [leagueId, JSON.stringify(state), state.stage]);
const regularSeasonAt = async (index: number) => {
  const { state } = await read();
  state.stage = "regularSeason";
  state.readiness = {};
  state.games = []; // a press plays its block from nothing, so a failure has something to lose
  state.seasonSegments = { ends: [4, 9, 13, 18], index };
  await write(state);
};
/** Runs `fn` collecting what the server logged, so the evidence a failure leaves can be asserted. */
async function logged<T>(fn: () => Promise<T>): Promise<{ lines: string[]; value?: T; error?: unknown }> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { lines, value: await fn() };
  } catch (error) {
    return { lines, error };
  } finally {
    console.log = log;
  }
}
const press = (code: "GB" | "KC", token: string | undefined, stage?: string) => readyUp(leagueId, gm[code]!, true, stage, seat(code), token);
const tokenNow = async () => checkpointToken((await read()).state)!;


const hang = () => new Worker("require('node:worker_threads').parentPort.on('message', () => { for (;;) {} });", { eval: true });
const pressGB = (token: string | undefined) => press("GB", token, "regularSeason");
const snapshot = async () => {
  const { state, version } = await read();
  return { version, games: state.games.length, readiness: JSON.stringify(state.readiness), segments: JSON.stringify(state.seasonSegments), stage: state.stage, token: checkpointToken(state) };
};
/** Whether the league's row lock is free right now (NOWAIT: 55P03 means somebody holds it). */
async function lockFree(): Promise<boolean> {
  // its own connection (not the app's pool: a pool of one would just wait for the press to finish)
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("BEGIN");
    try {
      await c.query("SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE NOWAIT", [leagueId]);
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === "55P03") return false;
      throw e;
    } finally {
      await c.query("ROLLBACK");
    }
  } finally {
    await c.end();
  }
}
describe("a simulation worker that never answers", () => {
  maybe("the deadline releases the league lock and rolls everything back; the same token then advances once", async () => {
    deferBlockJobs(true);
    setSimLimitsForTest({ jobTimeoutMs: 700, queueWaitMs: 5_000 });
    setWorkerFactoryForTest(hang);
    try {
      await regularSeasonAt(0);
      const token = await tokenNow();
      const before = await snapshot();
      expect(await lockFree()).toBe(true);

      const run = logged(() => pressGB(token));
      // while the worker hangs, the press really does hold the row lock (this is the hazard the deadline bounds)
      await new Promise((r) => setTimeout(r, 300));
      expect(await lockFree()).toBe(false);
      const { lines, error } = await run;

      // the deadline fired: a clear, recoverable answer, and the lock is back
      expect(error).toMatchObject({ status: 503 });
      expect(String((error as Error).message)).toMatch(/took longer than the server allows.*Nothing was saved.*Press again/);
      expect(await lockFree()).toBe(true);
      expect(simPoolStats()).toMatchObject({ active: false, queued: 0, worker: false });

      // nothing partial: version, games, readiness, segment, stage and checkpoint are exactly as they were
      expect(await snapshot()).toEqual(before);

      // the evidence
      const sim = lines.find((l) => l.startsWith("block-sim") && l.includes('"timeout"'))!;
      expect(JSON.parse(sim.slice("block-sim ".length))).toMatchObject({ jobs: "REG5-9", outcome: "timeout", deadlineMs: 700, worker: "terminated" });
      const tx = JSON.parse(lines.find((l) => l.startsWith("league-tx"))!.slice("league-tx ".length));
      expect(tx).toMatchObject({ outcome: "rolled-back", jobs: ["REG5-9"], checkpoint: token, sim: "timeout after 700 ms" });
      expect(tx.lockedMs).toBeGreaterThanOrEqual(650);
      expect(tx.queueMs).toBeLessThan(200);
      expect(lines.join("\n")).not.toMatch(/password|cookie|"plan"|"games"|"players"/i);

      // a healthy attempt with the ORIGINAL token (the default worker cannot start under vitest, so the block is
      // played in-process: the existing startup-failure fallback) succeeds once
      setWorkerFactoryForTest(null);
      await pressGB(token);
      const after = await read();
      expect(after.state.seasonSegments?.index).toBe(1);
      const weeks = new Set(after.state.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week));
      expect([...weeks].sort((a, b) => a - b)).toEqual([5, 6, 7, 8, 9]);
      const gamesAfter = after.state.games.length;
      // the response to that was "lost": a resend of the same token plays nothing more
      await expect(pressGB(token)).rejects.toThrow(/already advanced/);
      const again = await read();
      expect(again.version).toBe(after.version);
      expect(again.state.games.length).toBe(gamesAfter);
    } finally {
      shutdownSimPool();
      setWorkerFactoryForTest(null);
      setSimLimitsForTest(null);
      deferBlockJobs(false);
    }
  }, 60_000);

  maybe("a late reply from the abandoned worker cannot change or commit anything", async () => {
    deferBlockJobs(true);
    setSimLimitsForTest({ jobTimeoutMs: 300, queueWaitMs: 5_000 });
    // cannot be stopped, and answers (with a state that has a made-up game in it) well after the deadline
    setWorkerFactoryForTest(() => {
      const w = new EventEmitter() as EventEmitter & { postMessage: (m: { id: number; state: LeagueState }) => void; terminate: () => Promise<number>; unref: () => void };
      w.unref = () => undefined;
      w.terminate = async () => 0;
      w.postMessage = (m) => {
        const late = { ...m.state, games: [...m.state.games, { id: "LATE", phase: "REG", week: 5, played: true }] };
        setTimeout(() => w.emit("message", { id: m.id, state: late }), 900);
      };
      return w as unknown as Worker;
    });
    try {
      await regularSeasonAt(0);
      const token = await tokenNow();
      const before = await snapshot();
      await expect(pressGB(token)).rejects.toMatchObject({ status: 503 });
      await new Promise((r) => setTimeout(r, 1_200)); // the stale reply arrives now
      expect(await snapshot()).toEqual(before);
      expect((await read()).state.games.some((g) => g.id === "LATE")).toBe(false);
      expect(await lockFree()).toBe(true);
    } finally {
      shutdownSimPool();
      setWorkerFactoryForTest(null);
      setSimLimitsForTest(null);
      deferBlockJobs(false);
    }
  }, 60_000);

  maybe("concurrent presses for one checkpoint all settle; once the worker is healthy exactly one advances", async () => {
    deferBlockJobs(true);
    setSimLimitsForTest({ jobTimeoutMs: 400, queueWaitMs: 5_000 });
    setWorkerFactoryForTest(hang);
    try {
      await regularSeasonAt(0);
      const token = await tokenNow();
      const before = await snapshot();
      const started = Date.now();
      const stuck = await Promise.allSettled([pressGB(token), pressGB(token), pressGB(token)]);
      // each waits its turn for the league's lock, hits the deadline, rolls back: three settled refusals, bounded
      expect(stuck.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(await snapshot()).toEqual(before);
      expect(await lockFree()).toBe(true);

      setWorkerFactoryForTest(null);
      shutdownSimPool(); // the pool's cool-off after repeated timeouts is not what this checks
      const healthy = await Promise.allSettled([pressGB(token), pressGB(token), pressGB(token)]);
      expect(healthy.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((await read()).state.seasonSegments?.index).toBe(1);
    } finally {
      shutdownSimPool();
      setWorkerFactoryForTest(null);
      setSimLimitsForTest(null);
      deferBlockJobs(false);
    }
  }, 90_000);
});

describe("the request is bounded as a whole, not just the simulation", () => {
  const clean = () => {
    shutdownSimPool();
    setWorkerFactoryForTest(null);
    setSimLimitsForTest(null);
    setRequestBudgetForTest(null);
    deferBlockJobs(false);
  };

  maybe("the budget is a validated number under the browser's 300 s", async () => {
    expect(requestBudgetMs()).toBe(270_000);
  });

  maybe("a long deadline cannot outlast the request budget: the hung press is refused when the budget ends", async () => {
    deferBlockJobs(true);
    setSimLimitsForTest({ jobTimeoutMs: 120_000, queueWaitMs: 30_000 }); // the defaults: far longer than the budget below
    setRequestBudgetForTest(1_500);
    setWorkerFactoryForTest(hang);
    try {
      await regularSeasonAt(0);
      const token = await tokenNow();
      const before = await snapshot();
      const started = Date.now();
      const error = await pressGB(token).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 503 });
      expect(Date.now() - started).toBeLessThan(1_500 + 1_500);
      expect(await lockFree()).toBe(true);
      expect(await snapshot()).toEqual(before);
    } finally {
      clean();
    }
  }, 30_000);

  maybe("concurrent presses each fit inside one budget (they do not add up)", async () => {
    deferBlockJobs(true);
    setSimLimitsForTest({ jobTimeoutMs: 120_000, queueWaitMs: 30_000 });
    setRequestBudgetForTest(1_500);
    setWorkerFactoryForTest(hang);
    try {
      await regularSeasonAt(0);
      const token = await tokenNow();
      const before = await snapshot();
      const started = Date.now();
      const results = await Promise.allSettled([pressGB(token), pressGB(token), pressGB(token)]);
      expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
      // every request started at the same moment, so all three were refused within one budget of it
      expect(Date.now() - started).toBeLessThan(1_500 + 2_000);
      expect(await snapshot()).toEqual(before);
    } finally {
      clean();
    }
  }, 30_000);

  maybe("a row lock held by another process is waited for only as long as the budget, then refused with nothing written", async () => {
    deferBlockJobs(true);
    setRequestBudgetForTest(1_200);
    await regularSeasonAt(0);
    const token = await tokenNow();
    const before = await snapshot();
    // another server process (a deploy overlap) holds the league's row
    const other = new pg.Client({ connectionString: url });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE", [leagueId]);
      const started = Date.now();
      const error = await pressGB(token).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 503 });
      expect(String((error as Error).message)).toMatch(/busy.*nothing was saved/i);
      expect(Date.now() - started).toBeLessThan(1_200 + 2_000);
      await other.query("ROLLBACK");
      expect(await snapshot()).toEqual(before);
      // the same token goes through once the lock is free
      setRequestBudgetForTest(null);
      await pressGB(token);
      expect((await read()).state.seasonSegments?.index).toBe(1);
    } finally {
      await other.end().catch(() => undefined);
      clean();
    }
  }, 60_000);

  maybe("no free connection within the budget: refused, nothing written, and the connections come back", async () => {
    setRequestBudgetForTest(800);
    await regularSeasonAt(0);
    const token = await tokenNow();
    const before = await snapshot();
    const held: pg.PoolClient[] = [];
    try {
      for (let i = 0; i < (pool.options.max ?? 10); i++) held.push(await pool.connect());
      const started = Date.now();
      const error = await pressGB(token).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 503 });
      expect(String((error as Error).message)).toMatch(/too busy.*nothing was saved/i);
      expect(Date.now() - started).toBeLessThan(800 + 2_000);
    } finally {
      for (const c of held) c.release();
      clean();
    }
    expect(await snapshot()).toEqual(before);
    // the pool is whole again: a late connection that arrived after the refusal was handed straight back
    await expect(pool.query("SELECT 1")).resolves.toBeTruthy();
  }, 30_000);

  maybe("an expired request is rolled back, not committed, when a delayed operation finally returns", async () => {
    setRequestBudgetForTest(400);
    await regularSeasonAt(0);
    const before = await snapshot();
    const error = await withLeague(leagueId, async ({ state }) => {
      await new Promise((r) => setTimeout(r, 700)); // a database call that was slow to come back
      state.config = { ...state.config, difficulty: "casual" } as typeof state.config; // ordinary pending work
      return { result: "done", state, events: [{ kind: "test.late", summary: "should never be written" }] };
    }).catch((e: unknown) => e);
    try {
      expect(error).toMatchObject({ status: 503 });
      expect(String((error as Error).message)).toMatch(/longer than the server allows.*nothing was saved/i);
      expect(await snapshot()).toEqual(before);
      expect((await pool.query("SELECT 1 FROM events WHERE league_id = $1 AND kind = 'test.late'", [leagueId])).rowCount).toBe(0);
      expect(await lockFree()).toBe(true);
    } finally {
      setRequestBudgetForTest(null);
    }
  }, 30_000);

  maybe("a request whose budget ran out before its simulation is not given one: no worker is started", async () => {
    deferBlockJobs(true);
    setRequestBudgetForTest(400);
    let workersStarted = 0;
    setWorkerFactoryForTest(() => (workersStarted++, hang()));
    try {
      await regularSeasonAt(0);
      const before = await snapshot();
      const { lines, error } = await logged(() =>
        withLeague(leagueId, async ({ state }) => {
          await new Promise((r) => setTimeout(r, 700)); // the budget is gone before the games are asked for
          runOrDefer(state, { kind: "block", phase: "REG", from: 5, to: 9 });
          return { result: "x", state };
        }),
      );
      expect(error).toMatchObject({ status: 503 });
      expect(workersStarted).toBe(0);
      expect(lines.some((l) => l.includes("request-budget-exhausted"))).toBe(true);
      expect(await snapshot()).toEqual(before);
    } finally {
      clean();
    }
  }, 30_000);
});

