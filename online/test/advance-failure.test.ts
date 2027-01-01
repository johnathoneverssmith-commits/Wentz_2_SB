import { Worker } from "node:worker_threads";

import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { deferBlockJobs, runBlockJob } from "../src/blockJobs.js";
import { pool } from "../src/db.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { forceAdvance, readyUp } from "../src/phases.js";
import { runBlockJobs, setWorkerFactoryForTest, shutdownSimPool } from "../src/simPool.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * What happens to a season advance when something goes wrong around it, on native PostgreSQL.
 *
 *  - the simulation throws: the transaction rolls back, nothing is saved, and the same press is safe to send again;
 *  - the database connection dies while the block is being played: same, and the GM is told it was not saved;
 *  - the worker thread cannot be used: the block is played on the main thread, with the same result;
 *  - every playoff round, including the last, advances exactly once, and a resend of any of them is refused;
 *  - a press that names no checkpoint, a malformed one, or one from another season is refused.
 *
 * Not exercised here: a process kill mid-simulation (the transaction dies with the process exactly as in the
 * connection-loss case, which is what is tested), and a worker that dies after it has started a job.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`af_a_${stamp}`, `af_b_${stamp}`] as const;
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
  leagueId = (await createOnlineLeague(users[0], { name: "Advance Failure", humanSlots: 2 })).leagueId;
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

describe("the checkpoint a press names", () => {
  maybe("a press with no checkpoint, a malformed one, or last season's is refused, and nothing is played", async () => {
    await regularSeasonAt(0);
    const before = await read();
    const season = before.state.season;
    for (const bad of [undefined, "", "reg:0", "garbage", `${season - 1}:reg:0`, `${season}:reg:1`, `${season}:pre`]) {
      await expect(press("GB", bad as string), String(bad)).rejects.toThrow(/out of date|already advanced/);
    }
    const after = await read();
    expect(after.version).toBe(before.version);
    expect(after.state.games.length).toBe(before.state.games.length);
  });

  maybe("a GM who is not the commissioner is refused whatever they name", async () => {
    await expect(press("KC", await tokenNow())).rejects.toThrow(/Only the commissioner/);
  });

  maybe("the commissioner's force-advance names the checkpoint too: a resend of it plays no second block", async () => {
    await regularSeasonAt(0);
    const before = await read();
    // no checkpoint named, or one from a block that is already played: refused, nothing written
    await expect(forceAdvance(leagueId, users[0], "regularSeason")).rejects.toThrow(/out of date/);
    await expect(forceAdvance(leagueId, users[0], "regularSeason", `${before.state.season}:reg:1`)).rejects.toThrow(/already advanced/);
    expect((await read()).version).toBe(before.version);
    const token = await tokenNow();
    await forceAdvance(leagueId, users[0], "regularSeason", token);
    const once = await read();
    expect(once.state.seasonSegments?.index).toBe(1);
    // the reply was lost and the commissioner presses again with what their screen still shows
    await expect(forceAdvance(leagueId, users[0], "regularSeason", token)).rejects.toThrow(/already advanced/);
    const after = await read();
    expect(after.version).toBe(once.version);
    expect(after.state.seasonSegments?.index).toBe(1);
    expect(after.state.stage).toBe("regularSeason");
  });
});

describe("failure around an advance", () => {
  maybe("a simulation that throws saves nothing, and the same press is safe to send again", async () => {
    await regularSeasonAt(0);
    const { state: clean } = await read();
    const token = await tokenNow();
    // break the one thing the block reads that nothing else in the press touches
    await pool.query(`UPDATE league_state SET state = jsonb_set(state, '{schedule}', 'null') WHERE league_id = $1`, [leagueId]);
    const before = await read();
    // the way the server runs it: the block is handed to the worker pool, which falls back to the main thread here
    deferBlockJobs(true);
    let failed: Awaited<ReturnType<typeof logged>>;
    try {
      failed = await logged(() => press("GB", token));
    } finally {
      deferBlockJobs(false);
      await pool.query(`UPDATE league_state SET state = jsonb_set(state, '{schedule}', $2::jsonb) WHERE league_id = $1`, [leagueId, JSON.stringify(clean.schedule)]);
    }
    expect(failed.error).toBeTruthy();
    // the failure leaves evidence: where it ran, that it threw, and a transaction line that says it was rolled back
    expect(failed.lines.find((l) => l.startsWith("block-sim "))).toMatch(/"mode":"(in-process|in-process-after-worker-failure)".*FAILED/);
    const tx = failed.lines.find((l) => l.startsWith("league-tx "));
    expect(tx).toMatch(/"outcome":"rolled-back"/);
    expect(tx).toMatch(/"jobs":\["REG5-9"\]/);
    expect(tx).toMatch(new RegExp(`"checkpoint":"${before.state.season}:reg:0"`));
    expect(tx).not.toMatch(/password|cookie|plan/i);
    const after = await read();
    expect(after.version, "nothing was written").toBe(before.version);
    expect(after.state.seasonSegments?.index).toBe(0);
    expect(after.state.games.length).toBe(before.state.games.length);
    // the league is repaired (above); the very same press (same token) now goes through, once
    expect(await tokenNow()).toBe(token);
    deferBlockJobs(true);
    const ok = await logged(() => press("GB", token)).finally(() => deferBlockJobs(false));
    expect(ok.error).toBeUndefined();
    const done = ok.lines.find((l) => l.startsWith("league-tx "));
    expect(done).toMatch(/"outcome":"committed"/);
    // the lock was held for the block, not merely waited for
    expect(Number(/"lockedMs":(\d+)/.exec(done!)![1])).toBeGreaterThanOrEqual(Number(/"blockMs":(\d+)/.exec(done!)![1]));
    expect((await read()).state.seasonSegments?.index).toBe(1);
    await expect(press("GB", token)).rejects.toThrow(/already advanced/);
  });

  maybe("the database connection dying while the block is played saves nothing; the resend then goes through once", async () => {
    await regularSeasonAt(0);
    const token = await tokenNow();
    const before = await read();
    // watch which connection the press takes, and cut it a moment into the simulation
    const seen: number[] = [];
    const connect = pool.connect.bind(pool) as unknown as (...a: unknown[]) => Promise<{ processID?: number }>;
    (pool as unknown as { connect: unknown }).connect = async (...a: unknown[]) => {
      const c = await connect(...a);
      if (c.processID) seen.push(c.processID);
      return c;
    };
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    let cut = false;
    const killer = setInterval(() => {
      const pid = seen[seen.length - 1];
      if (pid && !cut) {
        cut = true;
        setTimeout(() => void admin.query(`SELECT pg_terminate_backend($1)`, [pid]).catch(() => {}), 400);
      }
    }, 20);
    let err: unknown;
    let txLines: string[] = [];
    deferBlockJobs(true);
    // a block that takes 1.5 s on a (real, healthy, slow) worker thread, so the connection is cut while it is being played
    // on every machine: on the main-thread fallback the event loop is blocked and the cut would land after the block
    shutdownSimPool(); // forget an earlier test's start failure: its cool-off would send this block in-process
    setWorkerFactoryForTest(
      () => new Worker("const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => setTimeout(() => parentPort.postMessage({ id: m.id, state: m.state }), 1500));", { eval: true }),
    );
    try {
      const r = await logged(() => press("GB", token));
      err = r.error;
      txLines = r.lines;
    } finally {
      clearInterval(killer);
      (pool as unknown as { connect: unknown }).connect = connect;
      shutdownSimPool();
      setWorkerFactoryForTest(null);
      deferBlockJobs(false);
      await admin.end().catch(() => {});
    }
    expect(String(err), "the press failed and said why").toMatch(/connection|not saved|reload/i);
    expect(txLines.find((l) => l.startsWith("league-tx ")), "and logged how").toMatch(/"outcome":"connection-lost"/);
    const after = await read();
    expect(after.version).toBe(before.version);
    expect(after.state.seasonSegments?.index).toBe(0);
    expect(after.state.games.length).toBe(before.state.games.length);
    // safe to send again: nothing committed, the checkpoint is unchanged, and it advances once
    expect(await tokenNow()).toBe(token);
    await press("GB", token);
    expect((await read()).state.seasonSegments?.index).toBe(1);
  }, 120_000);

  maybe("when the worker thread cannot be used the block is played on the main thread, with the same result", async () => {
    await regularSeasonAt(0);
    const { state } = await read();
    const direct = structuredClone(state);
    runBlockJob(direct, { kind: "block", phase: "REG", from: 1, to: 2 });
    const logged: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void logged.push(a.join(" "));
    deferBlockJobs(true);
    let viaPool: LeagueState;
    try {
      viaPool = await runBlockJobs(structuredClone(state), [{ kind: "block", phase: "REG", from: 1, to: 2 }]);
      await runBlockJobs(structuredClone(state), [{ kind: "block", phase: "REG", from: 1, to: 1 }]);
    } finally {
      console.log = log;
      deferBlockJobs(false);
    }
    // whichever thread played it, it is the same block: deterministic seeds, same games
    expect(viaPool!.games.map((g) => [g.id, g.homeScore, g.awayScore])).toEqual(direct.games.map((g) => [g.id, g.homeScore, g.awayScore]));
    const lines = logged.filter((l) => l.startsWith("block-sim "));
    expect(lines.length, "every block says how it was played").toBe(2);
    for (const l of lines) expect(l).toMatch(/"mode":"(worker|in-process|in-process-after-worker-failure)"/);
  }, 120_000);
});

describe("every playoff round advances once", () => {
  maybe("each round, the last one and the stage change after it: a resend of any of them plays nothing more", async () => {
    const { state } = await read();
    state.stage = "playoffs";
    state.readiness = {};
    state.seasonSegments = null;
    state.games = [];
    state.bracket = new MockSimulationService().seedBracket(state);
    await write(state);

    const playedIds = async () => new Set((await read()).state.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE").map((g) => g.id));
    const seenTokens = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const cur = await read();
      if (cur.state.stage !== "playoffs") break;
      const token = checkpointToken(cur.state)!;
      expect(seenTokens.has(token), `token ${token} is new at every checkpoint`).toBe(false);
      seenTokens.add(token);
      const gamesBefore = (await playedIds()).size;
      await press("GB", token, "playoffs");
      const after = await read();
      // a resend of the press that was just answered (its reply lost): refused, nothing more is played
      const countBefore = (await playedIds()).size;
      await expect(press("GB", token, "playoffs")).rejects.toThrow(/already advanced|already moved on/);
      expect((await playedIds()).size, "the resend played nothing").toBe(countBefore);
      if (after.state.stage === "playoffs") expect((await playedIds()).size).toBeGreaterThan(gamesBefore);
      if (after.state.bracket?.champion && after.state.stage === "playoffs") {
        // the Super Bowl is on the books: the checkpoint is "done", distinct from the round that produced it
        expect(checkpointToken(after.state)).toMatch(/:done$/);
      }
    }
    const end = await read();
    expect(end.state.stage, "the playoffs ended and the league left them").not.toBe("playoffs");
    expect(end.state.bracket?.champion).toBeTruthy();
    const ids = [...(await playedIds())];
    expect(new Set(ids).size, "no game is on the books twice").toBe(ids.length);
    // 6 wild card + 4 divisional + 2 conference + 1 Super Bowl
    expect(ids.length).toBe(13);
  }, 240_000);
});
