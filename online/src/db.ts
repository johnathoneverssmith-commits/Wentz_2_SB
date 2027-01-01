/**
 * Postgres access, and the one transaction shape every game action uses.
 *
 * The interesting part of this file is `withLeague`. Everything else is
 * plumbing.
 */
import { readFileSync } from "node:fs";
import pg from "pg";

import type { LeagueState } from "@/domain";
import { upgradeLeagueState } from "@/state/saveMigration.ts";

import { takeBlockJobs, takeStartedBlocks } from "./blockJobs.js";
import { closeMarketsForJobs } from "./betting/close.js";
import { talentScaleOf } from "@/state/talentImpact.ts";
import { bettingEnabled, marketsFor } from "./betting/config.js";
import { discloseBlockResults, finalizeEndedSeason, recordUnfinishedSeason, settleAtCheckpoint, settleEndedSeasons } from "./betting/service.js";
import { bettingOnFor } from "./sideGames.js";
import { persistFantasyJournal, takeFantasyCapture } from "./fantasy/journal.js";
import { loadFortune, markRolled, refundDue, withFortune } from "./fortune/store.js";
import { buildTag, takeMatching, applyDelta, invalidate as invalidatePrepared, joinRunning, noteCommit, takePrepared } from "./prepare.js";
import { fingerprint, inputDigest, inputParts } from "./prepareCore.js";
import { BlockNotPlayed, leaveRun, playAhead, type Press, type Run, SEALED, steppingOn, takePlayed } from "./stepRunner.js";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { hiddenKeyFrom, withHiddenDraws } from "./hiddenDraws.js";
import { ScoutingUnavailable, ensureScoutSalt, scoutContextFor, withScoutContext } from "./scouting.js";
import { takeNotes } from "./notes.js";
import { attentionOf, deliverNudges, nudgesFor, type Attention } from "./push.js";
import { isSimulationLimitError, runBlockJobs, SimulationTimeoutError } from "./simPool.js";

/** Every league read passes through the shared upgrade step (idempotent). */
function upgraded(state: LeagueState): LeagueState {
  upgradeLeagueState(state);
  // A preseason simulated before the injury ledger existed has none, so every
  // GM saw injuries from preseason games they hadn't watched. The preseason
  // is the one block whose start is known without a ledger: the rollover (or
  // a new league) leaves nobody hurt.
  if (
    !state.injuryLedger &&
    (state.stage === "preseason" || state.stage === "leagueDevelopments") &&
    state.games.some((g) => g.phase === "PRE") &&
    !state.games.some((g) => g.phase === "REG")
  ) {
    state.injuryLedger = { phase: "PRE", fromWeek: 1, start: {} };
  }
  return state;
}

const { Pool } = pg;

const url = process.env.DATABASE_URL ?? "postgres://localhost:5432/nfl_franchise";
// Managed Postgres (Neon, Render, Supabase, ...) requires TLS and presents a
// cert chain `pg` won't validate out of the box; a developer's own localhost
// never does. `rejectUnauthorized: false` still encrypts the connection —
// what it skips is verifying the CA, which is a reasonable trade for a
// single small hobby database and not one worth a bundled root-cert file for.
const isLocal = /^postgres(ql)?:\/\/([^@/]*@)?(localhost|127\.0\.0\.1)([:/]|$)/.test(url);

/** A setting that must be a whole number above zero; anything else is the default (`pg` takes a NaN as its own 10, and a zero or less as a pool that never connects). */
function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && Number.isInteger(n) && n > 0 ? n : fallback;
}

export const pool = new Pool({
  connectionString: url,
  ssl: isLocal ? undefined : { rejectUnauthorized: false },
  // a small league server; the default of 10 is already generous
  max: positiveInt(process.env.DB_POOL_MAX, 8),
  // a connection whose other end vanished is noticed by TCP, not only by the next query on it
  keepAlive: true,
});

// An idle client's error (the database restarting, a dropped connection) is
// emitted on the pool, and with no listener Node treats it as fatal: one
// blip took the whole server down, every league with it. The pool discards
// the broken client by itself; all that's needed is not to die.
pool.on("error", (err) => {
  // eslint-disable-next-line no-console
  console.error("database client error (the pool will replace it)", err.message);
});

/** How long the schema may wait for a lock before it lets go of everything and tries again. Below PostgreSQL's 1 s `deadlock_timeout`. */
const SCHEMA_LOCK_MS = 250;
const SCHEMA_TRIES = 120;

/**
 * Applies schema.sql, in one transaction. A deploy starts the new server while the old one is still playing, and even a
 * statement with nothing to do (`ADD COLUMN IF NOT EXISTS`) takes a lock no press can share. Waiting for it put every
 * league's reads in a queue behind this for as long as a block took to play, and deadlocked with that press, so that
 * PostgreSQL ended one of the two. So it never waits long: it rolls back, leaves the way clear, and comes again.
 */
export async function migrate(): Promise<void> {
  const sql = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  for (let tries = 1; ; tries++) {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL lock_timeout = '${SCHEMA_LOCK_MS}ms'`);
      await client.query(sql);
      await client.query("COMMIT");
      return;
    } catch (err) {
      await client.query("ROLLBACK").catch((e: Error) => (broken = e));
      const code = (err as { code?: string }).code;
      // 55P03: the lock was not free in time; 40P01: a deadlock, which this lost
      if ((code !== "55P03" && code !== "40P01") || tries >= SCHEMA_TRIES) throw err;
    } finally {
      client.release(broken);
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

export interface LeagueRow {
  id: string;
  name: string;
  commissioner: string;
  inviteCode: string;
  phaseTimeoutHours: number;
  pickTimeoutHours: number;
}

export interface LoadedLeague {
  league: LeagueRow;
  state: LeagueState;
  version: string;
  phaseEndsAt: Date | null;
}

/** What an action hands back: the state it wants persisted, plus what to log. */
export interface Applied {
  state: LeagueState;
  /** Omit to leave the current deadline alone; a Date replaces it, null clears it. */
  phaseEndsAt?: Date | null | undefined;
  events?:
    | { teamCode?: string | undefined; kind: string; summary: string; detail?: unknown }[]
    | undefined;
  /**
   * Nothing changed: roll back instead of writing. A write bumps the version
   * (refusing every other GM's in-flight signing, trade or bid built on the
   * old one) and tells every open tab to re-download the league — for a
   * repeated "ready", once a second while a client kept sending it.
   */
  unchanged?: boolean | undefined;
}

/**
 * Called after a league's transaction commits, with its new version.
 *
 * This exists so the SSE stream can tell an open tab the instant something
 * lands, without `db.ts` knowing what a stream is. Listeners run after
 * COMMIT and must not throw — a broken notifier is not a reason to fail an
 * action that already succeeded.
 */
type CommitListener = (leagueId: string, version: string) => void;
const commitListeners = new Set<CommitListener>();

/**
 * Work that must commit atomically WITH a league write but is not part of it: the fantasy-football
 * prototype snapshots the block's committed statistics here (`fantasy/store.ts`). It runs inside a
 * SAVEPOINT, after the league row is written and before COMMIT, with the row lock still held; if it
 * throws, only its own writes are undone and the NFL transaction commits unchanged. It receives the
 * state to READ; it must not mutate it, and a league row it does not own is never touched.
 */
export type TransactionHook = (client: pg.PoolClient, ctx: { leagueId: string; state: LeagueState; version: string }) => Promise<void>;
const transactionHooks = new Set<TransactionHook>();

export function onLeagueTransaction(fn: TransactionHook): () => void {
  transactionHooks.add(fn);
  return () => transactionHooks.delete(fn);
}

export function onLeagueCommit(fn: CommitListener): () => void {
  commitListeners.add(fn);
  return () => commitListeners.delete(fn);
}

/**
 * Keeps a checked-out client's connection errors from being fatal.
 *
 * `pg-pool` drops its own 'error' listener when a client is checked out, so a
 * connection that dies while a transaction holds it (database restart or
 * failover, an idle-in-transaction kill, a network drop) is an uncaught
 * exception that ends the whole process. This puts a listener back for the
 * length of the checkout. It logs the error rather than swallowing it, and
 * remembers it so the caller can tell a lost connection from an ordinary
 * failure and discard the client instead of returning it to the pool.
 */
export function guardClient(client: pg.PoolClient): {
  lost: () => Error | null;
  release: (broken?: boolean) => void;
} {
  let lost: Error | null = null;
  const onError = (err: Error) => {
    lost ??= err;
    // eslint-disable-next-line no-console
    console.error("database connection lost while a client was checked out", err.message);
  };
  client.on("error", onError);
  let released = false;
  return {
    lost: () => lost,
    release(broken = false) {
      if (released) return;
      released = true;
      // a client that errored, or could not roll back, is closed rather than reused
      const discard = broken || lost !== null;
      client.release(discard);
      // A discarded client is being closed: an error while it closes must
      // still have a listener. A reusable one gets the pool's own back.
      if (!discard) client.removeListener("error", onError);
    },
  };
}

/** True for the errors a dead or dying connection produces (as opposed to a bad query). */
export function isConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  const code = e?.code ?? "";
  return (
    code.startsWith("08") || // connection exception
    code === "57P01" || // admin_shutdown
    code === "57P02" || // crash_shutdown
    code === "57P03" || // cannot_connect_now
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    /Connection terminated|not queryable|connection error|terminating connection/i.test(e?.message ?? "")
  );
}

/**
 * One writer at a time per league, queued here BEFORE a pool connection is
 * taken.
 *
 * The row lock in `withLeague` already serialises writers, but it makes them
 * do it holding a connection each: a stage that plays a block of games keeps
 * the lock for the whole simulation, and every GM action for that league
 * meanwhile parks on a pooled connection. Once the parked writers equal the
 * pool, every other league's queries wait too (audit D2). Queuing in process
 * first means a busy league holds one connection, however many GMs press.
 *
 * Bounded both ways: a league with `LEAGUE_QUEUE_MAX` writers already waiting
 * refuses the next with a 503 rather than growing without limit, and a writer
 * that has waited `LEAGUE_QUEUE_WAIT_MS` gives up with a 503 and leaves the
 * queue. First come, first served.
 *
 * This is a per-process fairness and capacity control, not a correctness
 * mechanism: two server processes (a rolling deploy) still serialise on the
 * row lock, which is unchanged.
 */
interface Gate {
  waiters: { grant: () => void; refuse: (why: Error) => void; timer: NodeJS.Timeout }[];
}
const gates = new Map<string, Gate>();
const queueMax = (): number => positiveInt(process.env.LEAGUE_QUEUE_MAX, 16);
// (a NaN here used to become a 1 ms timer: every queued writer was refused at once)
const queueWaitMs = (): number => positiveInt(process.env.LEAGUE_QUEUE_WAIT_MS, 120_000);

export const REQUEST_BUDGET_DEFAULT_MS = 270_000;
/** How long past a request's budget the database lets its silent transaction keep the league's lock. */
const ABANDONED_LOCK_GRACE_MS = 30_000;
let budgetForTest: number | null = null;
/** Test-only: a shorter request budget than the validated range allows. */
export function setRequestBudgetForTest(ms: number | null): void {
  budgetForTest = ms;
}
/**
 * The request budget: `LEAGUE_REQUEST_BUDGET_MS`, whole ms, 10000-285000, default 270000. It is NOT an absolute deadline.
 *
 * OBEYS the budget (each is cut off at the budget's end, with a 503 and nothing written):
 *  - the wait for the league's turn in this process (`enterLeague`);
 *  - the wait for a pooled connection (`connectWithin`);
 *  - the wait for the league's row lock (`SET LOCAL lock_timeout`; it applies to every lock wait in the transaction);
 *  - the simulation on the worker: its queue wait and its execution deadline are clamped to what is left, and a job whose
 *    budget is spent is never started on the worker or, after a worker failure, on this thread.
 * And an expired request is never written: the budget is checked after the simulation and again immediately before COMMIT
 * is sent, and an expired request is rolled back ("nothing was saved" is exact, COMMIT not having been sent).
 *
 * CAN EXCEED the budget (nothing interrupts them):
 *  - the simulation when it runs on THIS thread (the fallback for a worker that cannot start or has crashed): it blocks
 *    the event loop until it returns, so it can overrun and block every league meanwhile. It is then discarded, not
 *    committed, if the budget is spent when it returns;
 *  - any single database statement (there is no `statement_timeout`: it could cancel a COMMIT), so a delayed statement
 *    can run past the budget; the check before COMMIT then rolls the request back;
 *  - the COMMIT itself and the reply after it. Once COMMIT is sent the budget no longer applies, and a lost connection
 *    there is the commit-unknown case (never reported as "not saved").
 *
 * 270 s leaves the browser's 300 s action timeout 30 s for those. It is the server's own limit, not a promise that no
 * request times out: a proxy in front of the server may give up sooner, and the client's recovery (reconcile) covers that.
 */
export function requestBudgetMs(): number {
  if (budgetForTest !== null) return budgetForTest;
  const raw = process.env.LEAGUE_REQUEST_BUDGET_MS;
  const n = Number(raw);
  if (raw === undefined || raw === "") return REQUEST_BUDGET_DEFAULT_MS;
  if (!Number.isInteger(n) || n < 10_000 || n > 285_000) {
    // eslint-disable-next-line no-console
    console.warn(`LEAGUE_REQUEST_BUDGET_MS=${JSON.stringify(raw.slice(0, 20))} ignored: expected whole milliseconds from 10000 to 285000; using ${REQUEST_BUDGET_DEFAULT_MS}`);
    return REQUEST_BUDGET_DEFAULT_MS;
  }
  return n;
}

/* ---- stopping (lifecycle.ts) ------------------------------------------- */

const RESTARTING = "The server is restarting, so nothing was saved. Try again in a moment.";
let refusing = false;
let writing = 0;
const idleWaiters = new Set<() => void>();

/** From now on no league transaction starts: a new one, or one still waiting its turn, is refused before it touches anything. */
export function refuseNewWrites(on = true): void {
  refusing = on;
  if (!on) return;
  for (const gate of gates.values()) for (const w of gate.waiters.splice(0)) w.refuse(new ActionError(RESTARTING, 503));
}

/** Resolves true once no league transaction is running (each has committed or rolled back), false after `ms`. */
export function writersIdle(ms: number): Promise<boolean> {
  if (writing === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      idleWaiters.delete(done);
      resolve(true);
    };
    const timer = setTimeout(() => {
      idleWaiters.delete(done);
      resolve(false);
    }, ms);
    idleWaiters.add(done);
  });
}
export const activeWriters = (): number => writing;

async function enterLeague(leagueId: string, maxWaitMs = queueWaitMs()): Promise<() => void> {
  let gate = gates.get(leagueId);
  if (!gate) {
    gate = { waiters: [] };
    gates.set(leagueId, gate);
    return () => leaveLeague(leagueId);
  }
  if (gate.waiters.length >= queueMax()) {
    throw new ActionError("This league is handling a lot of requests right now. Try again in a moment.", 503);
  }
  const g = gate;
  await new Promise<void>((resolve, reject) => {
    const entry = {
      grant: () => {
        clearTimeout(entry.timer);
        resolve();
      },
      refuse: (why: Error) => {
        clearTimeout(entry.timer);
        reject(why);
      },
      timer: setTimeout(() => {
        const at = g.waiters.indexOf(entry);
        if (at >= 0) g.waiters.splice(at, 1);
        reject(new ActionError("The league is busy finishing something else (a stage is being played). Try again in a moment.", 503));
      }, Math.min(queueWaitMs(), maxWaitMs)),
    };
    g.waiters.push(entry);
  });
  return () => leaveLeague(leagueId);
}

/** Hands the league to the next waiting writer, or frees it. */
function leaveLeague(leagueId: string): void {
  const gate = gates.get(leagueId);
  if (!gate) return;
  const next = gate.waiters.shift();
  if (next) next.grant();
  else gates.delete(leagueId);
}

/** Writers queued behind the one running, for tests and diagnostics. */
export function queuedWriters(leagueId: string): number {
  return gates.get(leagueId)?.waiters.length ?? 0;
}

/** An expired request does not go on to write. Always thrown before COMMIT, so the rollback is established. */
function throwIfBudgetSpent(budgetEnd: number, doing: string): void {
  if (Date.now() < budgetEnd) return;
  throw new ActionError(`That took longer than the server allows while ${doing}, so nothing was saved. Press again to retry.`, 503);
}

class ConnectWaitExceeded extends Error {}
/** A pooled connection, or `ConnectWaitExceeded` if none is free in `ms` (a connection that arrives late goes straight back). */
function connectWithin(ms: number): Promise<pg.PoolClient> {
  if (!Number.isFinite(ms)) return pool.connect();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new ConnectWaitExceeded());
    }, Math.max(0, ms));
    pool.connect().then(
      (c) => {
        clearTimeout(timer);
        if (settled) c.release();
        else resolve(c);
      },
      (e: unknown) => {
        clearTimeout(timer);
        if (!settled) reject(e);
      },
    );
  });
}

/**
 * A simulation that outran its deadline, or was refused because the pool is busy, as the answer a GM sees. The
 * transaction it happened in has not committed (and is rolled back), so the message can say plainly that nothing was
 * saved and the same press may be sent again. 503: a condition of the server, not of the request.
 */
export function simulationLimitAsActionError(err: unknown): ActionError | null {
  if (!isSimulationLimitError(err)) return null;
  return new ActionError(
    err instanceof SimulationTimeoutError
      ? `The games took longer than the server allows (${Math.round(err.deadlineMs / 1000)} s) and were stopped. Nothing was saved. Press again to retry.`
      : "The game simulator is busy right now. Nothing was saved. Try again in a moment.",
    503,
  );
}

export class ActionError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * Runs one game action against a league, under a row lock.
 *
 * This is the whole concurrency story, and it is deliberately boring. Every
 * mutating endpoint goes through here:
 *
 *   1. `SELECT … FOR UPDATE` takes a lock on the league's row. A second
 *      writer blocks here rather than racing.
 *   2. `apply` receives the state as it is *right now*, not as the client
 *      last saw it, and re-runs the same legality checks the client ran.
 *   3. The write asserts the version it read. Belt and braces with the lock,
 *      but it also catches a stale client that sent an action computed
 *      against a state that has since moved.
 *
 * Two GMs bidding on the same free agent seconds apart is the case this
 * exists for: the second one's cap check runs after the first one's signing
 * is committed, sees the money already spent, and is refused — rather than
 * both succeeding and leaving the team $30M over.
 *
 * `expectedVersion` is what the client believed; omit it for actions where
 * a stale view is harmless (readying up) and pass it where it isn't
 * (anything that spends money or moves a player).
 */
export interface WithLeagueOpts {
  expectedVersion?: string | undefined;
  actorUserId?: string | undefined;
  allowWhilePaused?: boolean | undefined;
  /** Refused with 403 unless this user is the commissioner AT THE MOMENT THE ROW LOCK IS HELD (a check made before the lock can be stale after a transfer). */
  commissionerOnly?: string | undefined;
  /** The press this action is, if a server that stops while its games are played should have the next one finish it (`stepRunner.ts`). */
  press?: Press | undefined;
}

/** After this many blocks played ahead that the action then did not ask for, the block is played inside the transaction instead. */
const TRIES_AHEAD = 2;

/**
 * How a transaction gets the block of games it needs. `ahead`: it must have been played already, or the transaction stops
 * with `BlockNotPlayed`. `inline`: it is prepared, or simulated on the spot with the league locked.
 */
type BlockMode = { games: "ahead" | "inline"; /** this action's own block has been played: the seal is its own */ retry: boolean };

export async function withLeague<T>(
  leagueId: string,
  apply: (loaded: LoadedLeague, client: pg.PoolClient) => Promise<{ result: T } & Applied>,
  opts: WithLeagueOpts = {},
): Promise<{ result: T; version: string }> {
  let needed: BlockNotPlayed | null = null;
  for (let tries = 0; ; tries++) {
    const place: { run?: Run } = {};
    try {
      if (tries > 0) {
        // `apply` found a block it needs and the transaction was rolled back: the block is played with the league unlocked,
        // then the action runs again from the start and commits it (stepRunner.ts)
        await playAhead(leagueId, needed!, place, opts.press);
      }
      return await oneTransaction(leagueId, apply, opts, { games: steppingOn() && tries <= TRIES_AHEAD ? "ahead" : "inline", retry: tries > 0 });
    } catch (err) {
      if (!(err instanceof BlockNotPlayed)) throw err;
      needed = err;
    } finally {
      await leaveRun(place);
    }
  }
}

async function oneTransaction<T>(
  leagueId: string,
  apply: (loaded: LoadedLeague, client: pg.PoolClient) => Promise<{ result: T } & Applied>,
  opts: WithLeagueOpts,
  mode: BlockMode,
): Promise<{ result: T; version: string }> {
  if (refusing) throw new ActionError(RESTARTING, 503);
  const queued = Date.now();
  // one budget for the whole transaction, however many separate waits it passes through
  const budgetEnd = queued + requestBudgetMs();
  const leaveQueue = await enterLeague(leagueId, budgetEnd - queued);
  const queueMs = Date.now() - queued;
  writing++;
  try {
    return await withLeagueLocked(leagueId, apply, opts, mode, queueMs, budgetEnd);
  } finally {
    leaveQueue();
    if (--writing === 0) for (const done of [...idleWaiters]) done();
  }
}

async function withLeagueLocked<T>(
  leagueId: string,
  apply: (loaded: LoadedLeague, client: pg.PoolClient) => Promise<{ result: T } & Applied>,
  opts: WithLeagueOpts,
  mode: BlockMode,
  queueMs = 0,
  budgetEnd = Number.POSITIVE_INFINITY,
): Promise<{ result: T; version: string }> {
  // What a slow or failed league transaction needs to be read off the log: how long the request waited its turn,
  // how long the row lock was actually held (from the SELECT ... FOR UPDATE that took it to the COMMIT or ROLLBACK
  // that let it go), what ran inside it, and how it ended. Identifiers only: no state, plans or credentials.
  const trace: { stage?: string; version?: string; checkpoint?: string | null; jobs?: string[]; blockMs?: number; sim?: string; lockedAt?: number; outcome: string } = { outcome: "failed-before-lock" };
  const logTransaction = (err?: unknown): void => {
    const lockedMs = trace.lockedAt === undefined ? 0 : Date.now() - trace.lockedAt;
    // quiet for the ordinary millisecond action; loud for anything slow, anything that played a block, anything that failed
    if ((trace.outcome === "committed" || trace.outcome === "unchanged") && !trace.jobs && lockedMs < 1500 && queueMs < 1500) return;
    // eslint-disable-next-line no-console
    console.log(
      `league-tx ${JSON.stringify({ league: leagueId, outcome: trace.outcome, stage: trace.stage, version: trace.version, checkpoint: trace.checkpoint, jobs: trace.jobs, queueMs, lockedMs, blockMs: trace.blockMs, ...(trace.sim ? { sim: trace.sim } : {}), ...(err ? { error: err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : String(err).slice(0, 200) } : {}) })}`,
    );
  };
  // a database that is down or restarting refuses here, before there is any
  // transaction: still "your move was not saved", not a 500
  const client = await connectWithin(budgetEnd - Date.now()).catch((err: unknown) => {
    if (err instanceof ConnectWaitExceeded) {
      throw new ActionError("The server is too busy to start that right now, so nothing was saved. Try again in a moment.", 503);
    }
    if (!isConnectionError(err)) throw err;
    // eslint-disable-next-line no-console
    console.error(`league ${leagueId}: could not reach the database`, err);
    throw new ActionError("The server can't reach the database right now, so that move was not saved. Try again in a moment.", 503);
  });
  const guard = guardClient(client);
  let rollbackFailed = false;
  let committing = false;
  try {
    await client.query("BEGIN");
    // a lock held by someone else (another server process, during a deploy) is waited for only as long as this request
    // has left: past it the request is refused, nothing written. (Never `statement_timeout`: it could cancel a COMMIT.)
    // And if this process stops dead while it holds the lock (frozen, or its machine gone without closing the connection)
    // the database ends the transaction itself, soon after the budget: until it did, nobody could write this league. The
    // connection is idle inside the transaction while a block simulates, so this must never be shorter than the budget.
    if (Number.isFinite(budgetEnd)) {
      const left = Math.max(1, Math.floor(budgetEnd - Date.now()));
      await client.query(`SET LOCAL lock_timeout = ${left}; SET LOCAL idle_in_transaction_session_timeout = ${left + ABANDONED_LOCK_GRACE_MS}`);
    }
    const rows = await client.query<{
      state: LeagueState;
      version: string;
      phase_ends_at: Date | null;
      name: string;
      commissioner: string;
      archived_at: Date | null;
      invite_code: string;
      phase_timeout_hours: number;
      pick_timeout_hours: number;
    }>(
      `SELECT s.state, s.version, s.phase_ends_at,
              l.name, l.commissioner, l.archived_at, l.invite_code,
              l.phase_timeout_hours, l.pick_timeout_hours
         FROM league_state s JOIN leagues l ON l.id = s.league_id
        WHERE s.league_id = $1
        FOR UPDATE OF s`,
      [leagueId],
    );
    const row = rows.rows[0];
    if (!row) throw new ActionError("No such league.", 404);
    trace.lockedAt = Date.now();
    trace.outcome = "rolled-back";
    // The join above is locked on `league_state` only: when this request waited for that lock, READ COMMITTED re-checks the
    // locked row but hands back the `leagues` columns from the snapshot taken BEFORE the wait, so a commissioner transfer or an
    // archive that committed meanwhile is not seen. Re-read them with a fresh statement, now that the lock is held.
    const fresh = await client.query<{ commissioner: string; archived_at: Date | null; sealed: boolean }>(
      `SELECT l.commissioner, l.archived_at, COALESCE(b.sealed_until > now(), false) AS sealed
         FROM leagues l LEFT JOIN block_runs b ON b.league_id = l.id WHERE l.id = $1`,
      [leagueId],
    );
    if (fresh.rows[0]) {
      row.commissioner = fresh.rows[0].commissioner;
      row.archived_at = fresh.rows[0].archived_at;
    }
    // An archived league is read-only: every action, sweep and timeout enters here, so one check under the lock covers them all.
    if (row.archived_at) throw new ActionError("That league has been archived, so nothing in it can change.", 409);
    if (opts.commissionerOnly !== undefined && row.commissioner !== opts.commissionerOnly) {
      throw new ActionError("Only the commissioner can do that.", 403);
    }
    trace.stage = row.state?.stage;
    trace.version = row.version;
    trace.checkpoint = row.state ? checkpointToken(row.state) : null;
    if (opts.expectedVersion != null && opts.expectedVersion !== row.version) {
      throw new ActionError(
        "The league moved on while you were deciding — reload and try again.",
        409,
      );
    }

    const loaded: LoadedLeague = {
      league: {
        id: leagueId,
        name: row.name,
        commissioner: row.commissioner,
        inviteCode: row.invite_code,
        phaseTimeoutHours: row.phase_timeout_hours,
        pickTimeoutHours: row.pick_timeout_hours,
      },
      state: upgraded(row.state),
      version: row.version,
      phaseEndsAt: row.phase_ends_at,
    };

    // A paused league moves for nobody but the recovery controls that say so
    // (`allowWhilePaused`): default-deny, so a new action cannot forget the check.
    if (loaded.state.pause && !opts.allowWhilePaused) {
      throw new ActionError("The commissioner has paused this league, so nothing was changed. It resumes when they do.", 423);
    }

    // A press is having its games played from these plans (stepRunner.ts): what they are now, to tell whether this changes them
    const sealedInputs = fresh.rows[0]?.sealed && !mode.retry ? inputDigest(loaded.state) : null;

    // who was being asked for what, before this change — so a GM it puts on
    // the clock gets a push (`push.ts`)
    let attentionBefore: Attention | null = null;
    try {
      attentionBefore = attentionOf(loaded.state);
    } catch {
      // notifications are never a reason to refuse an action
    }
    // Scouting: the secret is read (and made, once) here, under the row lock, and stays in scope for everything the
    // action does, including the CPU teams buying their reports as a draft opens (`scouting.ts`).
    // Betting: the stage the season rolls over from is the last moment its games and bracket still exist, so any open bet of
    // the ending season is finalized now (posted from the saved games and bracket; what was never decided is void), BEFORE the
    // action runs. Under a savepoint: a fault here is logged and rolled back to, never a reason a league cannot advance.
    if (loaded.state.stage === "offseasonDepthChart") {
      await client.query("SAVEPOINT betting_seal");
      try {
        await finalizeEndedSeason(client, leagueId, loaded.state);
        await client.query("RELEASE SAVEPOINT betting_seal");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT betting_seal");
        // eslint-disable-next-line no-console
        console.error(`league ${leagueId}: betting could not finalize the ending season (its bets are held, not refunded)`, err instanceof Error ? err.message : err);
      }
      // whatever is still open is about to lose the games and bracket it is judged by: keep them, so a later checkpoint can settle it
      await client.query("SAVEPOINT betting_record");
      try {
        await recordUnfinishedSeason(client, leagueId, loaded.state);
        await client.query("RELEASE SAVEPOINT betting_record");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT betting_record");
        // eslint-disable-next-line no-console
        console.error(`league ${leagueId}: betting could not record the ending season`, err instanceof Error ? err.message : err);
      }
    }
    const scout = await scoutContextFor(client, leagueId, loaded.state, isConnectionError);
    const stageBefore = loaded.state.stage; // the action may change the state in place, so the stage is read before it runs
    // Hidden draws (a prospect's true rating, a rookie's ceiling, which event lands where) come off the league's secret,
    // never off the seed every member receives (`hiddenDraws.ts`). Read, and made once, under the same row lock.
    const hiddenKey = hiddenKeyFrom(await ensureScoutSalt(client, leagueId));
    // what the fortune shop sold for this season, should this action reach a fortune roll (none while the shop is off)
    const fortune = await loadFortune(client, leagueId, loaded.state.season);
    const out = await withFortune(fortune, () => withHiddenDraws(hiddenKey, () => withScoutContext(scout, () => apply(loaded, client))));
    await markRolled(client, leagueId, fortune, out.state);
    // a stage that opened a block of games queued it rather than playing it
    // on the event loop; play it now, off-thread, before anything is written
    const jobs = takeBlockJobs(out.state);
    const notes = takeNotes(out.state);
    if (sealedInputs !== null && jobs.length === 0 && !out.unchanged && inputDigest(out.state) !== sealedInputs) throw new ActionError(SEALED, 423);
    // Betting: the markets for the block about to be simulated close HERE, in this transaction, under this row lock, before
    // the simulation runs and before anything commits (online/src/betting/close.ts). It looks at nothing but the job list.
    // (every block that STARTED, whether it was deferred to the worker below or, outside the server, already ran on the spot)
    const startedBlocks = takeStartedBlocks(out.state);
    if (startedBlocks.length > 0) await closeMarketsForJobs(client, leagueId, out.state.season, startedBlocks);
    // Betting: settlement happens HERE too, at the shared checkpoint, from the games the league already saved (never a reveal, a
    // prepared result or a re-simulation), under the same row lock and before the next block is simulated. Idempotent. A fault is
    // rolled back to a savepoint and logged: the league still advances, and the bets stay open to settle at the next checkpoint.
    if (startedBlocks.length > 0 || out.state.stage !== stageBefore) {
      await client.query("SAVEPOINT betting_settle");
      try {
        await settleAtCheckpoint(client, leagueId, out.state, startedBlocks);
        await client.query("RELEASE SAVEPOINT betting_settle");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT betting_settle");
        // eslint-disable-next-line no-console
        console.error(`league ${leagueId}: betting could not settle at this checkpoint (bets stay open until the next one)`, err instanceof Error ? err.message : err);
      }
      await client.query("SAVEPOINT betting_ended");
      try {
        await settleEndedSeasons(client, leagueId, out.state.season);
        await client.query("RELEASE SAVEPOINT betting_ended");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT betting_ended");
        // eslint-disable-next-line no-console
        console.error(`league ${leagueId}: betting could not settle an earlier season's held bets (they stay held)`, err instanceof Error ? err.message : err);
      }
      // The same checkpoint discloses the block it leaves to every GM (watching is optional). Pure and in-memory: it moves reveal markers
      // forward on the state this transaction writes.
      try {
        // only a league that is actually betting (betting on for the server, and either its switch and a market, or a draft or bet on
        // file): every other league's reveals are untouched
        const betting =
          bettingEnabled() &&
          ((marketsFor(talentScaleOf(out.state.config)).size > 0 && (await bettingOnFor(client, leagueId))) ||
            ((await client.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 UNION ALL SELECT 1 FROM bets WHERE league_id = $1 LIMIT 1`, [leagueId])).rowCount ?? 0) > 0);
        if (betting) discloseBlockResults(out.state, startedBlocks, stageBefore);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`league ${leagueId}: the block's results could not be disclosed at this checkpoint`, err instanceof Error ? err.message : err);
      }
    }
    if (jobs.length > 0) {
      // the row lock and this connection are held, idle in the transaction, for as long as this takes
      trace.jobs = jobs.map((j) => (j.kind === "block" ? `${j.phase}${j.from}-${j.to}` : j.kind));
      const simStarted = Date.now();
      if (mode.games === "ahead") {
        const print = fingerprint(inputParts(out.state), jobs, buildTag());
        const played = takePlayed(leagueId, print);
        const delta = played ?? takeMatching(leagueId, print);
        if (!delta) throw new BlockNotPlayed(print, out.state, jobs);
        applyDelta(out.state, delta);
        trace.sim = played ? "played-ahead" : "prepared";
        trace.blockMs = Date.now() - simStarted;
      } else try {
        // A block prepared in the background, if the document this transaction holds is exactly the one it was prepared
        // from (prepare.ts): applied here, under the lock, by this transaction, so it is committed once or not at all.
        // Otherwise (the usual miss) the block is simulated now, from the current document, as it always was.
        // If it is still being prepared from this very document, the rest of that run is shorter than a new one. At most a
        // third of what is left of the budget, so a preparation that hangs still leaves room to simulate.
        await joinRunning(leagueId, jobs, (budgetEnd - Date.now()) / 3);
        const prepared = takePrepared(leagueId, out.state, jobs);
        if (prepared) {
          applyDelta(out.state, prepared.delta);
          trace.sim = "prepared";
        } else {
          out.state = await runBlockJobs(out.state, jobs, { key: leagueId, budgetMs: Math.max(0, budgetEnd - Date.now()) });
        }
        // a main-thread fallback cannot be interrupted, so it can return after the budget: do not go on to write it
        throwIfBudgetSpent(budgetEnd, "simulating");
      } catch (err) {
        // a hung worker (deadline) or a refusing pool: roll back, release the lock, and say so — see simPool.ts
        const limit = simulationLimitAsActionError(err);
        if (limit) {
          trace.sim = err instanceof SimulationTimeoutError ? `timeout after ${err.deadlineMs} ms` : `refused (${(err as { reason: string }).reason})`;
          throw limit;
        }
        throw err;
      } finally {
        trace.blockMs = Date.now() - simStarted;
      }
    }
    // committed with this: whatever was kept of a block being played week by week is spent
    if (jobs.length > 0) await client.query(`DELETE FROM block_runs WHERE league_id = $1`, [leagueId]);
    // fantasy's per-block capture rides the state out of the worker (blocks.ts); it is taken off here, before the document is
    // serialised, so it is never stored, fingerprinted or sent to a client (fantasy/journal.ts)
    const fantasyCapture = takeFantasyCapture(out.state);
    if (out.unchanged) {
      await client.query("ROLLBACK");
      trace.outcome = "unchanged";
      logTransaction();
      return { result: out.result, version: row.version };
    }

    // fortune shop: points owed back go back with the advance or reveal that makes them due, whether or not the shop is still
    // switched on. A fault is rolled back and logged: the league still moves, and they stay owed.
    await client.query("SAVEPOINT fortune_refunds");
    try {
      await refundDue(client, leagueId, out.state);
      await client.query("RELEASE SAVEPOINT fortune_refunds");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT fortune_refunds");
      // eslint-disable-next-line no-console
      console.error(`league ${leagueId}: the fortune shop could not refund at this checkpoint (it stays owed)`, err instanceof Error ? err.message : err);
    }

    const next = out.state;
    // serialised once, here: it is both what gets written and what the
    // league's next readers are handed (see `leagueText`)
    const nextText = JSON.stringify(next);
    const updated = await client.query<{ version: string }>(
      `UPDATE league_state
          SET state = $2, version = version + 1, season = $3, stage = $4, week = $5,
              phase_ends_at = $6, updated_at = now()
        WHERE league_id = $1 AND version = $7
        RETURNING version`,
      [
        leagueId,
        nextText,
        next.season,
        next.stage,
        next.week,
        out.phaseEndsAt === undefined ? loaded.phaseEndsAt : out.phaseEndsAt,
        row.version,
      ],
    );
    const newVersion = updated.rows[0]?.version;
    if (!newVersion) throw new ActionError("Another change landed first — try again.", 409);
    // written by THIS transaction, not in the hook's savepoint: the journal must land with the games whatever the hook does
    if (fantasyCapture) await persistFantasyJournal(client, leagueId, fantasyCapture);

    // A fired GM who took a new team (`hotSeat.ts`) changed seats inside the
    // document; the seat table follows it, so every later action finds them
    // on the right team.
    if (next.hotSeat?.entries.some((e) => e.chosen)) {
      for (const gm of next.gms) {
        if (!gm.isHuman || !gm.teamCode) continue;
        await client.query(
          `UPDATE franchises SET team_code = $3
            WHERE league_id = $1 AND gm_id = $2 AND team_code <> $3 AND team_code NOT LIKE 'unclaimed:%'`,
          [leagueId, gm.id, gm.teamCode],
        );
      }
    }

    for (const e of [...(out.events ?? []), ...notes]) {
      await client.query(
        `INSERT INTO events (league_id, actor_user, team_code, kind, summary, detail)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [leagueId, opts.actorUserId ?? null, e.teamCode ?? null, e.kind, e.summary, e.detail ?? null],
      );
    }

    for (const hook of transactionHooks) {
      await client.query("SAVEPOINT league_hook");
      try {
        await hook(client, { leagueId, state: next, version: newVersion });
        await client.query("RELEASE SAVEPOINT league_hook");
      } catch (err) {
        if (isConnectionError(err) || guard.lost()) throw err;
        await client.query("ROLLBACK TO SAVEPOINT league_hook");
        // eslint-disable-next-line no-console
        console.error(`league ${leagueId}: a post-write hook failed and was skipped (the league change still commits)`, err instanceof Error ? err.message : err);
      }
    }

    // The budget is checked again here, the last moment before COMMIT is sent: statements that were delayed by the
    // database (or a simulation that ran on this thread) may have carried the request past it. An expired request is
    // rolled back, never committed. This is before COMMIT, so "nothing was saved" is exact; once COMMIT is sent only the
    // commit-unknown handling below applies.
    throwIfBudgetSpent(budgetEnd, "saving");
    committing = true;
    await client.query("COMMIT");
    committing = false;
    trace.outcome = "committed";
    leagueText.delete(leagueId);
    leagueText.set(leagueId, { version: newVersion, text: nextText });
    if (leagueText.size > LEAGUE_TEXT_KEPT) leagueText.delete(leagueText.keys().next().value!);
    // any committed change to a simulation input unprepares the block and starts it again from this document
    noteCommit(leagueId, next, row.version, newVersion);
    for (const fn of commitListeners) {
      try {
        fn(leagueId, newVersion);
      } catch {
        // a notifier is not allowed to undo a committed action
      }
    }
    if (attentionBefore) {
      try {
        const nudges = nudgesFor(leagueId, row.name, attentionBefore, attentionOf(next), next);
        void deliverNudges(pool, leagueId, nudges).catch(() => {});
      } catch {
        // as above
      }
    }
    logTransaction();
    return { result: out.result, version: newVersion };
  } catch (err) {
    trace.outcome = guard.lost() || isConnectionError(err) ? (committing ? "commit-unknown" : "connection-lost") : trace.outcome === "committed" ? "committed" : "rolled-back";
    if (err instanceof BlockNotPlayed) trace.outcome = "games-first";
    logTransaction(err instanceof BlockNotPlayed ? undefined : err);
    // On a live connection this undoes everything. On a dead one it cannot
    // run, and does not need to: the server rolls back a transaction whose
    // connection closed before COMMIT, so nothing partial is ever visible.
    await client.query("ROLLBACK").catch(() => {
      rollbackFailed = true;
    });
    if (guard.lost() || isConnectionError(err)) {
      // the request did not succeed, and the GM is told so (503, not a 500
      // "something went wrong on our side"); the original error is logged
      // eslint-disable-next-line no-console
      console.error(`league ${leagueId}: transaction aborted by a database connection failure`, err);
      if (committing) {
        // what a prepared result was prepared against is now unknown
        invalidatePrepared(leagueId, "commit-unknown");
        // The connection went while COMMIT was in flight: the database may
        // have committed and the acknowledgement been lost. Don't claim
        // "not saved". Tell watchers to re-read (they compare versions, so a
        // spurious nudge is harmless), and tell the GM to look.
        void pool
          .query<{ version: string }>(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])
          .then((r) => {
            const v = r.rows[0]?.version;
            if (v) for (const fn of commitListeners) fn(leagueId, v);
          })
          .catch(() => undefined);
        throw new ActionError(
          "The connection dropped while saving, so we can't tell whether that move went through. Reload to see where things stand before trying again.",
          503,
        );
      }
      throw new ActionError(
        "The server lost its connection to the database, so that move was not saved. Try again in a moment.",
        503,
      );
    }
    if (err instanceof ScoutingUnavailable) throw new ActionError(err.message, 503);
    // lock_timeout (above): somebody else holds this league's row and this request's budget ran out waiting. Nothing
    // was written, and COMMIT cannot raise this, so "nothing was saved" is exact.
    if ((err as { code?: string } | null)?.code === "55P03") {
      throw new ActionError("The league is busy finishing something else, so nothing was saved. Try again in a moment.", 503);
    }
    throw err;
  } finally {
    guard.release(rollbackFailed);
  }
}

/** Read-only view of a league, for screens that aren't changing anything. */
/**
 * The league document as text, by version — the last few leagues read.
 *
 * Every change sends every GM in the league to fetch the same new version,
 * and each fetch pulled ~2MB of JSON out of the database (over the network,
 * from a hosted Postgres) and parsed it. The version is one small column, so
 * a read asks for that first and reuses the text it already has. A version
 * that moved on simply misses.
 */
const leagueText = new Map<string, { version: string; text: string }>();
const LEAGUE_TEXT_KEPT = 16;

export async function readLeague(leagueId: string): Promise<LoadedLeague | null> {
  const meta = await pool.query<{
    version: string;
    phase_ends_at: Date | null;
    name: string;
    commissioner: string;
    invite_code: string;
    phase_timeout_hours: number;
    pick_timeout_hours: number;
  }>(
    `SELECT s.version, s.phase_ends_at,
            l.name, l.commissioner, l.invite_code,
            l.phase_timeout_hours, l.pick_timeout_hours
       FROM league_state s JOIN leagues l ON l.id = s.league_id
      WHERE s.league_id = $1`,
    [leagueId],
  );
  const row = meta.rows[0];
  if (!row) return null;
  let text = leagueText.get(leagueId)?.version === row.version ? leagueText.get(leagueId)!.text : null;
  if (text === null) {
    const doc = await pool.query<{ state: string; version: string }>(
      `SELECT state::text AS state, version FROM league_state WHERE league_id = $1`,
      [leagueId],
    );
    const got = doc.rows[0];
    if (!got) return null;
    text = got.state;
    // the league may have moved between the two reads: keep what was read
    // with the version it was read at
    row.version = got.version;
    leagueText.delete(leagueId);
    leagueText.set(leagueId, { version: got.version, text });
    if (leagueText.size > LEAGUE_TEXT_KEPT) leagueText.delete(leagueText.keys().next().value!);
  }
  return {
    league: {
      id: leagueId,
      name: row.name,
      commissioner: row.commissioner,
      inviteCode: row.invite_code,
      phaseTimeoutHours: row.phase_timeout_hours,
      pickTimeoutHours: row.pick_timeout_hours,
    },
    state: upgraded(JSON.parse(text) as LeagueState),
    version: row.version,
    phaseEndsAt: row.phase_ends_at,
  };
}
