import { type BookGame, type BookReplayInput, replayWeek } from "./betting/bookSim.js";
import { Worker } from "node:worker_threads";

import type { LeagueState } from "@/domain";

import { type BlockJob, runBlockJob } from "./blockJobs.js";
import type { PlanPreview } from "../../src/engine/plan-preview.js";
import { type PreviewInput, runPreview } from "./planPreview.js";
import { playStep, type StepReply, type StepRequest } from "./stepCore.js";

/**
 * One long-lived worker for block simulation (see `blockJobs.ts`).
 *
 * One is enough: a league's transaction holds its row lock while it waits, so two blocks for the same league never
 * overlap, and two leagues finishing a stage in the same second is rare enough to queue.
 *
 * LIFECYCLE
 *  - Jobs are queued here and handed to the worker ONE AT A TIME, so a job's wait in the queue and its execution
 *    on the worker are separate, separately bounded and separately logged.
 *  - Execution has a DEADLINE (`jobTimeoutMs`). The caller of a block job is a league transaction that holds a row
 *    lock and a database connection while it waits, so a worker that accepts a job and never answers (a hang, an
 *    infinite loop) would otherwise hold both for ever. When the deadline passes the job is rejected with
 *    `SimulationTimeoutError`, the worker is TERMINATED (it may be stuck), its listeners are removed, and the next
 *    job gets a fresh worker. The error propagates out of the transaction, which rolls back: nothing is saved, the
 *    lock is released, and the checkpoint the press named is still the league's checkpoint, so the same press is
 *    safe to send again.
 *  - A timed-out job is NEVER re-run on the main thread: a job that hung a worker could hang the event loop, which
 *    serves every league. (A worker that cannot START or CRASHES is different — see below — and keeps its in-process
 *    fallback.)
 *  - A late reply from a terminated or replaced worker, or for a job that is no longer the active one, is discarded.
 *  - After `MAX_CONSECUTIVE_TIMEOUTS` timeouts in a row the pool is quarantined for `COOL_OFF_MS`: jobs are refused
 *    at once (`SimulationBusyError`, "nothing was saved, try again shortly") instead of each burning a full deadline
 *    and a fresh worker. Any success resets the count. No restart loop is possible: a worker is only started when a
 *    job is about to be dispatched, and quarantine stops dispatch.
 *  - A worker that cannot start, errors or exits mid-job rejects only the job it was running; that job (and any
 *    queued behind it while the pool is broken) is played in-process, as before, and the worker is tried again after
 *    `COOL_OFF_MS`.
 *
 * RELATION TO THE OTHER LIMITS. A request's WAITS are bounded by `withLeague`'s budget (`LEAGUE_REQUEST_BUDGET_MS`,
 * default 270 s): the league's turn, a pooled connection, the row lock (`lock_timeout`) and this simulation all draw on
 * it, and a job's queue wait and execution deadline are clamped to what the request has left. So the waits it controls sum to
 * the budget, not to the sum of the separate limits. It is NOT an absolute deadline: see `db.ts` (`requestBudgetMs`) for what
 * obeys it and what does not (a main-thread fallback run, an individual statement, the commit). It is under the browser's 300 s
 * action timeout (`ACTION_TIMEOUT_MS`), which is the server's own margin, not a promise: a proxy in front of the server
 * may give up sooner, and the client then reconciles (its 4-minute bounded recovery). Within the budget: queue wait
 * `SIM_QUEUE_WAIT_MS` (default 30 s, refused unstarted, enforced per job while it waits) and execution
 * `SIM_JOB_TIMEOUT_MS` (default 120 s, from dispatch). One advance is ONE dispatch however many jobs it carries
 * (the worker plays them in order inside one message), so one deadline covers the batch.
 *
 * QUARANTINE. A league whose own jobs time out three times running is refused (its jobs only) for `COOL_OFF_MS`;
 * the rest of the pool carries on. Only a run of timeouts that spans more than one league quarantines the whole pool,
 * because then it is the worker or the machine. Any reply resets the run. After a cool-off the next job is a probe: it
 * runs on a fresh worker, and one more timeout starts the cool-off again. The pool is still ONE worker shared by every
 * league, so while a league's hung job runs, every other league's jobs wait (bounded by the queue wait, then refused):
 * that cost is accepted here and is the reason a durable, per-league job design would be a separate piece of work.
 */
let worker: Worker | null = null;
let generation = 0;
// after a start failure or crash, jobs run in-process for a minute and then the worker is tried again
let brokenUntil = 0;
const COOL_OFF_MS = 60_000;
const MAX_CONSECUTIVE_TIMEOUTS = 3;
let consecutiveTimeouts = 0;
let quarantinedUntil = 0;
// the leagues behind the current run of timeouts, and each league's own run: see `noteTimeout`
const timeoutKeys = new Set<string>();
const keyStreaks = new Map<string, { n: number; until: number }>();
let nextId = 1;

export const SIM_JOB_TIMEOUT_DEFAULT_MS = 120_000;
export const SIM_QUEUE_WAIT_DEFAULT_MS = 30_000;

export interface SimLimits {
  /** How long one job may run on the worker before it is abandoned and the worker terminated. */
  jobTimeoutMs: number;
  /** How long a job may wait behind others before it is refused (never started). */
  queueWaitMs: number;
}

/** The limits an environment asks for; an invalid value is ignored (and reported), never half-applied. */
export function readSimLimits(env: Record<string, string | undefined>): { limits: SimLimits; warnings: string[] } {
  const warnings: string[] = [];
  const read = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      warnings.push(`${name}=${JSON.stringify(raw.slice(0, 20))} ignored: expected a whole number of milliseconds from ${min} to ${max}; using ${fallback}`);
      return fallback;
    }
    return n;
  };
  return {
    limits: {
      jobTimeoutMs: read("SIM_JOB_TIMEOUT_MS", SIM_JOB_TIMEOUT_DEFAULT_MS, 5_000, 240_000),
      queueWaitMs: read("SIM_QUEUE_WAIT_MS", SIM_QUEUE_WAIT_DEFAULT_MS, 1_000, 240_000),
    },
    warnings,
  };
}

let limits: SimLimits | null = null;
export function simLimits(): SimLimits {
  if (!limits) {
    const read = readSimLimits(process.env);
    for (const w of read.warnings) console.warn(`simulation limits: ${w}`);
    limits = read.limits;
  }
  return limits;
}
/** Test-only: shorter limits than the validated environment range allows. */
export function setSimLimitsForTest(next: Partial<SimLimits> | null): void {
  limits = next ? { ...simLimits(), ...next } : null;
}

/** The job outran its deadline. The worker was terminated; nothing from it will be used. */
export class SimulationTimeoutError extends Error {
  constructor(
    readonly deadlineMs: number,
    readonly what: string,
  ) {
    super(`simulation ${what} did not finish within ${deadlineMs} ms`);
    this.name = "SimulationTimeoutError";
  }
}
/** The job was refused without running (waited too long in the queue, or the pool is quarantined after repeated timeouts). */
export class SimulationBusyError extends Error {
  constructor(
    readonly reason: "queue-wait" | "quarantined" | "league-quarantined" | "budget" | "shutdown",
    readonly what: string,
  ) {
    super(`simulation ${what} refused: ${reason}`);
    this.name = "SimulationBusyError";
  }
}
export const isSimulationLimitError = (e: unknown): e is SimulationTimeoutError | SimulationBusyError =>
  e instanceof SimulationTimeoutError || e instanceof SimulationBusyError;

/** Thrown to a job only when no worker can be used right now: the caller falls back to running it in-process. */
class WorkerUnavailable extends Error {}

type Reply = { id: number; state?: LeagueState; preview?: PlanPreview; step?: StepReply; book?: BookGame[]; error?: string };
interface Job {
  id: number;
  what: string;
  message: Record<string, unknown>;
  enqueuedAt: number;
  /** which league asked: a league that keeps hanging the worker is refused without refusing the others */
  key: string | undefined;
  /** the request's own deadline (absolute ms): nothing here may run, or wait, past it */
  budgetEnd: number;
  startedAt?: number;
  timer?: NodeJS.Timeout;
  /** expires a job that has waited too long behind others, whether or not the head of the queue has finished */
  queueTimer?: NodeJS.Timeout;
  resolve: (out: LeagueState & PlanPreview) => void;
  reject: (e: Error) => void;
}
const queue: Job[] = [];
let active: Job | null = null;
/** Set once, by a server that is stopping (`closeSimPool`). */
let closed = false;

let makeWorker: () => Worker = () => new Worker(new URL("./simWorker.ts", import.meta.url));
/** Test-only: a controlled worker (one that accepts a job and never answers, answers late, ...). */
export function setWorkerFactoryForTest(factory: (() => Worker) | null): void {
  makeWorker = factory ?? (() => new Worker(new URL("./simWorker.ts", import.meta.url)));
}

/** What the pool holds right now: for tests and for the shutdown check. */
export function simPoolStats(): { worker: boolean; generation: number; active: boolean; queued: number; consecutiveTimeouts: number; quarantined: boolean; quarantinedLeagues: string[] } {
  const now = Date.now();
  return {
    worker: worker !== null,
    generation,
    active: active !== null,
    queued: queue.length,
    consecutiveTimeouts,
    quarantined: now < quarantinedUntil,
    quarantinedLeagues: [...keyStreaks].filter(([, v]) => now < v.until).map(([k]) => k),
  };
}

/**
 * Told when this pool goes from idle to busy and back, whichever thread does the work. Background preparation
 * (`prepare.ts`) stands aside in between: a worker of its own does not give it a CPU of its own.
 */
let foregroundListener: ((busy: boolean) => void) | null = null;
let foregroundJobs = 0;
export function onForegroundSimulation(fn: (busy: boolean) => void): void {
  foregroundListener = fn;
}
async function inForeground<T>(run: () => Promise<T>): Promise<T> {
  if (++foregroundJobs === 1) foregroundListener?.(true);
  try {
    return await run();
  } finally {
    if (--foregroundJobs === 0) foregroundListener?.(false);
  }
}

function logEvent(event: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(`block-sim ${JSON.stringify(event)}`);
}

function detach(w: Worker): void {
  w.removeAllListeners("message");
  w.removeAllListeners("error");
  w.removeAllListeners("exit");
  // a terminated worker may still emit an error while it goes; nobody is listening, and that must not crash the server
  w.on("error", () => undefined);
}

/** Stops a worker that may be stuck. Never awaited: terminating a worker in a tight loop is the point. */
function terminate(w: Worker): void {
  detach(w);
  if (worker === w) worker = null;
  try {
    // a terminate that throws or rejects must not take the server down from inside a timer: the worker is already
    // detached and forgotten, so the worst case is a thread that lingers until the process ends
    void Promise.resolve(w.terminate()).catch((err: unknown) => logEvent({ outcome: "terminate-failed", error: String(err).slice(0, 200) }));
  } catch (err) {
    logEvent({ outcome: "terminate-failed", error: String(err).slice(0, 200) });
  }
}

/**
 * Lets the worker go if it has nothing to do; the next job starts another (about half a second on one core).
 * For a host too small to keep this worker's memory and the preparation worker's at once (`prepare.ts`).
 */
export function releaseIdleWorker(): void {
  if (worker && !active && queue.length === 0) terminate(worker);
}

function getWorker(): Worker | null {
  if (Date.now() < brokenUntil) return null;
  if (worker) return worker;
  try {
    const w = makeWorker();
    const gen = ++generation;
    w.unref();
    w.on("message", (msg: Reply) => {
      // a reply from a worker that was replaced or terminated, or for a job that is no longer the active one
      if (worker !== w || !active || active.id !== msg.id) {
        logEvent({ outcome: "late-reply-discarded", generation: gen, id: msg.id });
        return;
      }
      const job = active;
      const out = msg.preview ?? msg.step ?? msg.book ?? msg.state;
      finish(job);
      noteResponsive(job);
      if (msg.error || !out) job.reject(new Error(msg.error ?? "simulation worker returned nothing"));
      else job.resolve(out as unknown as LeagueState & PlanPreview);
      pump();
    });
    const fail = (err: unknown) => {
      if (worker !== w) return;
      console.error("simulation worker failed; running blocks in-process for a minute", err);
      brokenUntil = Date.now() + COOL_OFF_MS;
      terminate(w);
      const job = active;
      if (job) {
        finish(job);
        job.reject(new Error("simulation worker exited"));
      }
      pump();
    };
    w.on("error", fail);
    w.on("exit", (code) => fail(new Error(`exit ${code}`)));
    worker = w;
    return w;
  } catch (err) {
    console.error("couldn't start the simulation worker; running blocks in-process for a minute", err);
    brokenUntil = Date.now() + COOL_OFF_MS;
    return null;
  }
}

function finish(job: Job): void {
  if (job.timer) clearTimeout(job.timer);
  delete job.timer;
  if (job.queueTimer) clearTimeout(job.queueTimer);
  delete job.queueTimer;
  if (active === job) active = null;
}

/** A reply (even an error) proves the worker is alive and answering: forget the run of timeouts, for the pool and the league. */
function noteResponsive(job: Job): void {
  consecutiveTimeouts = 0;
  timeoutKeys.clear();
  if (job.key !== undefined) keyStreaks.delete(job.key);
}

/**
 * Counts a timeout. One league that keeps hanging the worker is refused for a cool-off after
 * `MAX_CONSECUTIVE_TIMEOUTS` of its own jobs, and the other leagues carry on; the whole pool is quarantined only when
 * the run of timeouts spans more than one league (then it is the worker or the machine, not one league's data).
 */
function noteTimeout(job: Job): string {
  consecutiveTimeouts++;
  if (job.key !== undefined) {
    timeoutKeys.add(job.key);
    const streak = keyStreaks.get(job.key) ?? { n: 0, until: 0 };
    streak.n++;
    if (streak.n >= MAX_CONSECUTIVE_TIMEOUTS) streak.until = Date.now() + COOL_OFF_MS;
    keyStreaks.set(job.key, streak);
    if (streak.n >= MAX_CONSECUTIVE_TIMEOUTS) {
      if (timeoutKeys.size < 2) return `league refused for ${COOL_OFF_MS} ms after ${streak.n} timeouts of its own`;
    }
  }
  if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS && (job.key === undefined || timeoutKeys.size >= 2)) {
    quarantinedUntil = Date.now() + COOL_OFF_MS;
    return `pool quarantined for ${COOL_OFF_MS} ms after ${consecutiveTimeouts} timeouts in a row across ${Math.max(timeoutKeys.size, 1)} league(s)`;
  }
  return "fresh worker for the next job";
}

function onDeadline(job: Job, w: Worker, gen: number, deadlineMs: number): void {
  if (active !== job) return;
  finish(job);
  terminate(w);
  const recovery = noteTimeout(job);
  logEvent({
    jobs: job.what,
    mode: "worker",
    outcome: "timeout",
    executionMs: Date.now() - (job.startedAt ?? Date.now()),
    queueMs: (job.startedAt ?? Date.now()) - job.enqueuedAt,
    deadlineMs,
    generation: gen,
    worker: "terminated",
    recovery,
  });
  job.reject(new SimulationTimeoutError(deadlineMs, job.what));
  pump();
}

/** Hands the next queued job to the worker, if it is idle. Jobs that cannot be served are settled, never left waiting. */
function pump(): void {
  while (!active && queue.length > 0) {
    const job = queue.shift()!;
    if (job.queueTimer) clearTimeout(job.queueTimer);
    delete job.queueTimer;
    const { jobTimeoutMs } = simLimits();
    const now = Date.now();
    const waited = now - job.enqueuedAt;
    const remaining = job.budgetEnd - now;
    if (remaining <= 0) {
      logEvent({ jobs: job.what, mode: "worker", outcome: "request-budget-exhausted", queueMs: waited });
      job.reject(new SimulationBusyError("budget", job.what));
      continue;
    }
    if (now < quarantinedUntil) {
      logEvent({ jobs: job.what, mode: "worker", outcome: "refused-quarantined", queueMs: waited });
      job.reject(new SimulationBusyError("quarantined", job.what));
      continue;
    }
    if (job.key !== undefined && now < (keyStreaks.get(job.key)?.until ?? 0)) {
      logEvent({ jobs: job.what, mode: "worker", outcome: "refused-league-quarantined", queueMs: waited });
      job.reject(new SimulationBusyError("league-quarantined", job.what));
      continue;
    }
    const w = getWorker();
    if (!w) {
      job.reject(new WorkerUnavailable("no simulation worker is available"));
      continue;
    }
    // the deadline starts here, at dispatch (queue wait is bounded separately), and never outlasts the request's budget
    const deadlineMs = Math.min(jobTimeoutMs, remaining);
    job.startedAt = now;
    active = job;
    job.timer = setTimeout(() => onDeadline(job, w, generation, deadlineMs), deadlineMs);
    job.timer.unref();
    try {
      w.postMessage({ id: job.id, ...job.message });
    } catch (err) {
      finish(job);
      job.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

/** A job that has waited `queueWaitMs` (or until its request's budget ends) behind others is refused, wherever it is in the queue. */
function expireQueued(job: Job): void {
  const at = queue.indexOf(job);
  if (at < 0) return;
  queue.splice(at, 1);
  delete job.queueTimer;
  const waited = Date.now() - job.enqueuedAt;
  // which limit set this timer (not a clock comparison: a timer may fire a millisecond before its own deadline)
  const budget = job.budgetEnd - job.enqueuedAt <= simLimits().queueWaitMs;
  logEvent({ jobs: job.what, mode: "worker", outcome: budget ? "request-budget-exhausted" : "queue-wait-exceeded", queueMs: waited, queueWaitMs: simLimits().queueWaitMs });
  job.reject(new SimulationBusyError(budget ? "budget" : "queue-wait", job.what));
}

export interface RunOptions {
  /** the league asking (so one league's repeated hangs are refused on their own) */
  key?: string;
  /** how long the whole request has left (ms): the job neither waits nor runs past it. Default: no request budget. */
  budgetMs?: number;
}

function dispatch<T>(what: string, message: Record<string, unknown>, opts: RunOptions = {}): Promise<{ out: T; queueMs: number }> {
  return new Promise((resolve, reject) => {
    if (closed) return reject(new SimulationBusyError("shutdown", what));
    const now = Date.now();
    const job: Job = {
      id: nextId++,
      what,
      message,
      key: opts.key,
      enqueuedAt: now,
      budgetEnd: opts.budgetMs === undefined ? Number.POSITIVE_INFINITY : now + opts.budgetMs,
      resolve: (out) => resolve({ out: out as T, queueMs: (job.startedAt ?? job.enqueuedAt) - job.enqueuedAt }),
      reject,
    };
    queue.push(job);
    // only a job that is actually waiting behind another needs an expiry; `pump` below starts an idle pool's job at once
    job.queueTimer = setTimeout(() => expireQueued(job), Math.max(0, Math.min(simLimits().queueWaitMs, job.budgetEnd - now)));
    job.queueTimer.unref();
    pump();
  });
}

/**
 * For a server that is stopping: ends what is running and refuses whatever comes later. A press can hold its league and
 * not have handed its games over yet; without the refusal it started a new worker and played the whole block.
 */
export function closeSimPool(): void {
  closed = true;
  shutdownSimPool();
}

/** Rejects everything waiting or running and stops the worker and its timers; the next job starts afresh. For tests and tools: a server closes. */
export function shutdownSimPool(): void {
  for (const job of queue.splice(0)) {
    if (job.queueTimer) clearTimeout(job.queueTimer);
    job.reject(new SimulationBusyError("shutdown", job.what));
  }
  if (active) {
    const job = active;
    finish(job);
    job.reject(new SimulationBusyError("shutdown", job.what));
  }
  if (worker) terminate(worker);
  consecutiveTimeouts = 0;
  quarantinedUntil = 0;
  brokenUntil = 0;
  timeoutKeys.clear();
  keyStreaks.clear();
}

/**
 * One line per block played, so a slow or failed checkpoint can be read off the server log: which jobs, how long, and
 * whether the worker thread or the event loop did the work. (Nothing else records this: the only trace of a
 * synchronous fallback used to be a console error with no timing.)
 */
function logBlock(jobs: BlockJob[], mode: "worker" | "in-process" | "in-process-after-worker-failure", started: number, extra?: string, queueMs?: number): void {
  logEvent({
    jobs: jobs.map((j) => (j.kind === "block" ? `${j.phase}${j.from}-${j.to}` : j.kind)),
    mode,
    ms: Date.now() - started,
    ...(queueMs !== undefined ? { queueMs, deadlineMs: simLimits().jobTimeoutMs } : {}),
    ...(extra ? { note: extra } : {}),
  });
}

/**
 * Plays `jobs` against `state` and returns the state they produce.
 * Throws `SimulationTimeoutError` / `SimulationBusyError` (never re-run in-process) when the worker hangs or is refusing work.
 */
export async function runBlockJobs(state: LeagueState, jobs: BlockJob[], opts: RunOptions = {}): Promise<LeagueState> {
  if (jobs.length === 0) return state;
  return inForeground(() => playBlockJobs(state, jobs, opts));
}

async function playBlockJobs(state: LeagueState, jobs: BlockJob[], opts: RunOptions): Promise<LeagueState> {
  const started = Date.now();
  const what = jobs.map((j) => (j.kind === "block" ? `${j.phase}${j.from}-${j.to}` : j.kind)).join("+");
  let failure: string | undefined;
  try {
    const { out, queueMs } = await dispatch<LeagueState>(what, { state, jobs }, opts);
    logBlock(jobs, "worker", started, undefined, queueMs);
    return out;
  } catch (err) {
    // a hung or refusing worker is not retried here: the same job could hang this thread, which serves every league
    if (isSimulationLimitError(err)) throw err;
    // a worker that could not start or died is not the league's fault: play it on this thread instead
    // (a job that genuinely throws will throw here too)
    if (!(err instanceof WorkerUnavailable)) {
      failure = err instanceof Error ? err.message.split("\n")[0] : String(err);
      console.error("block simulation in the worker failed; retrying in-process", err);
    }
  }
  // The in-process fallback cannot be interrupted once it starts, so a request whose budget is already spent must not
  // start it (a worker that crashed just before the deadline would otherwise hand it a main-thread run it has no time for).
  if (opts.budgetMs !== undefined && Date.now() - started >= opts.budgetMs) {
    logEvent({ jobs: what, mode: "in-process", outcome: "request-budget-exhausted", note: "fallback not started" });
    throw new SimulationBusyError("budget", what);
  }
  try {
    for (const job of jobs) runBlockJob(state, job);
  } catch (err) {
    // the evidence a success-only duration line cannot give: it ran here, it took this long, and it threw
    logBlock(jobs, failure ? "in-process-after-worker-failure" : "in-process", started, `FAILED: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    throw err;
  }
  logBlock(jobs, failure ? "in-process-after-worker-failure" : "in-process", started, failure ?? (Date.now() < brokenUntil ? "worker cooling off" : undefined));
  return state;
}

/**
 * One week (or one postseason round) of a block being played piece by piece (`stepRunner.ts`). Its own deadline and its own
 * place in the queue, so another league waits for a week at most, never for a whole block. A worker that cannot start or
 * has died is stood in for on this thread, as for a whole block, and only for this one week.
 */
export async function runStep(what: string, step: StepRequest, opts: RunOptions = {}): Promise<StepReply> {
  return inForeground(async () => {
    const started = Date.now();
    try {
      const { out, queueMs } = await dispatch<StepReply>(what, { step }, opts);
      logEvent({ jobs: [what], mode: "worker", ms: Date.now() - started, queueMs, deadlineMs: simLimits().jobTimeoutMs });
      return out;
    } catch (err) {
      if (isSimulationLimitError(err)) throw err;
      if (!(err instanceof WorkerUnavailable)) console.error(`${what} failed in the worker; playing it in-process`, err);
    }
    if (closed) throw new SimulationBusyError("shutdown", what);
    return playStep(step);
  });
}

/** Whether the worker has nothing to do: background work (the betting book) starts only then. */
export const simIdle = (): boolean => !active && queue.length === 0 && foregroundJobs === 0;

/** One replay for the betting book (`betting/bookSim.ts`). Not foreground: a press that arrives waits for this one replay at most. */
export async function runBookReplay(input: BookReplayInput): Promise<BookGame[]> {
  try {
    return (await dispatch<BookGame[]>("book", { replay: input })).out;
  } catch (err) {
    if (isSimulationLimitError(err)) throw err;
    if (!(err instanceof WorkerUnavailable)) console.error("book replay in the worker failed; running it in-process", err);
  }
  return replayWeek(input.text, input.week, Buffer.from(input.key, "hex"), input.only);
}

/** A game-plan preview (`planPreview.ts`): a few seconds of games, off the request thread. Same deadline as a block. */
export async function runPreviewJob(input: PreviewInput, opts: RunOptions = {}): Promise<PlanPreview> {
  return inForeground(() => playPreviewJob(input, opts));
}

async function playPreviewJob(input: PreviewInput, opts: RunOptions): Promise<PlanPreview> {
  try {
    return (await dispatch<PlanPreview>("preview", { preview: input }, opts)).out;
  } catch (err) {
    if (isSimulationLimitError(err)) throw err;
    if (!(err instanceof WorkerUnavailable)) console.error("plan preview in the worker failed; running it in-process", err);
  }
  return runPreview(input);
}
