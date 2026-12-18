import { Worker } from "node:worker_threads";

import type { LeagueState } from "@/domain";

import { type BlockJob, runBlockJob } from "./blockJobs.js";
import type { PlanPreview } from "../../src/engine/plan-preview.js";
import { type PreviewInput, runPreview } from "./planPreview.js";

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
 * RELATION TO THE OTHER LIMITS. The browser gives an action 300 s (`ACTION_TIMEOUT_MS`) before it treats it as
 * unanswered and starts its 4-minute reconcile; a league request waits at most `LEAGUE_QUEUE_WAIT_MS` (120 s) for the
 * league's turn. The defaults here (queue 90 s, execution 120 s) keep a request that only waits for the simulation
 * under that 300 s, so the GM gets a definite "not saved, press again" instead of an unknown. Both are configurable
 * with `SIM_JOB_TIMEOUT_MS` and `SIM_QUEUE_WAIT_MS` (milliseconds; whole numbers, 5000-240000 and 1000-240000;
 * anything else is ignored with a warning).
 */
let worker: Worker | null = null;
let generation = 0;
// after a start failure or crash, jobs run in-process for a minute and then the worker is tried again
let brokenUntil = 0;
const COOL_OFF_MS = 60_000;
const MAX_CONSECUTIVE_TIMEOUTS = 3;
let consecutiveTimeouts = 0;
let quarantinedUntil = 0;
let nextId = 1;

export const SIM_JOB_TIMEOUT_DEFAULT_MS = 120_000;
export const SIM_QUEUE_WAIT_DEFAULT_MS = 90_000;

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
    readonly reason: "queue-wait" | "quarantined" | "shutdown",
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

type Reply = { id: number; state?: LeagueState; preview?: PlanPreview; error?: string };
interface Job {
  id: number;
  what: string;
  message: Record<string, unknown>;
  enqueuedAt: number;
  startedAt?: number;
  timer?: NodeJS.Timeout;
  resolve: (out: LeagueState & PlanPreview) => void;
  reject: (e: Error) => void;
}
const queue: Job[] = [];
let active: Job | null = null;

let makeWorker: () => Worker = () => new Worker(new URL("./simWorker.ts", import.meta.url));
/** Test-only: a controlled worker (one that accepts a job and never answers, answers late, ...). */
export function setWorkerFactoryForTest(factory: (() => Worker) | null): void {
  makeWorker = factory ?? (() => new Worker(new URL("./simWorker.ts", import.meta.url)));
}

/** What the pool holds right now: for tests and for the shutdown check. */
export function simPoolStats(): { worker: boolean; generation: number; active: boolean; queued: number; consecutiveTimeouts: number; quarantined: boolean } {
  return { worker: worker !== null, generation, active: active !== null, queued: queue.length, consecutiveTimeouts, quarantined: Date.now() < quarantinedUntil };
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
  void Promise.resolve(w.terminate()).catch(() => undefined);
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
      const out = msg.preview ?? msg.state;
      finish(job);
      consecutiveTimeouts = 0;
      if (msg.error || !out) job.reject(new Error(msg.error ?? "simulation worker returned nothing"));
      else job.resolve(out as LeagueState & PlanPreview);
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
  if (active === job) active = null;
}

function onDeadline(job: Job, w: Worker, gen: number): void {
  if (active !== job) return;
  const { jobTimeoutMs } = simLimits();
  finish(job);
  terminate(w);
  consecutiveTimeouts++;
  const quarantine = consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS;
  if (quarantine) quarantinedUntil = Date.now() + COOL_OFF_MS;
  logEvent({
    jobs: job.what,
    mode: "worker",
    outcome: "timeout",
    executionMs: Date.now() - (job.startedAt ?? Date.now()),
    queueMs: (job.startedAt ?? Date.now()) - job.enqueuedAt,
    deadlineMs: jobTimeoutMs,
    generation: gen,
    worker: "terminated",
    recovery: quarantine ? `quarantined ${COOL_OFF_MS} ms after ${consecutiveTimeouts} timeouts in a row` : "fresh worker for the next job",
  });
  job.reject(new SimulationTimeoutError(jobTimeoutMs, job.what));
  pump();
}

/** Hands the next queued job to the worker, if it is idle. Jobs that cannot be served are settled, never left waiting. */
function pump(): void {
  while (!active && queue.length > 0) {
    const job = queue.shift()!;
    const { queueWaitMs, jobTimeoutMs } = simLimits();
    const waited = Date.now() - job.enqueuedAt;
    if (waited > queueWaitMs) {
      logEvent({ jobs: job.what, mode: "worker", outcome: "queue-wait-exceeded", queueMs: waited, queueWaitMs });
      job.reject(new SimulationBusyError("queue-wait", job.what));
      continue;
    }
    if (Date.now() < quarantinedUntil) {
      logEvent({ jobs: job.what, mode: "worker", outcome: "refused-quarantined", queueMs: waited });
      job.reject(new SimulationBusyError("quarantined", job.what));
      continue;
    }
    const w = getWorker();
    if (!w) {
      job.reject(new WorkerUnavailable("no simulation worker is available"));
      continue;
    }
    job.startedAt = Date.now();
    active = job;
    job.timer = setTimeout(() => onDeadline(job, w, generation), jobTimeoutMs);
    job.timer.unref();
    try {
      w.postMessage({ id: job.id, ...job.message });
    } catch (err) {
      finish(job);
      job.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

function dispatch<T>(what: string, message: Record<string, unknown>): Promise<{ out: T; queueMs: number }> {
  return new Promise((resolve, reject) => {
    const job: Job = {
      id: nextId++,
      what,
      message,
      enqueuedAt: Date.now(),
      resolve: (out) => resolve({ out: out as T, queueMs: (job.startedAt ?? job.enqueuedAt) - job.enqueuedAt }),
      reject,
    };
    queue.push(job);
    pump();
  });
}

/** Rejects everything waiting or running and stops the worker and its timers. For shutdown and tests. */
export function shutdownSimPool(): void {
  for (const job of queue.splice(0)) job.reject(new SimulationBusyError("shutdown", job.what));
  if (active) {
    const job = active;
    finish(job);
    job.reject(new SimulationBusyError("shutdown", job.what));
  }
  if (worker) terminate(worker);
  consecutiveTimeouts = 0;
  quarantinedUntil = 0;
  brokenUntil = 0;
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
export async function runBlockJobs(state: LeagueState, jobs: BlockJob[]): Promise<LeagueState> {
  if (jobs.length === 0) return state;
  const started = Date.now();
  const what = jobs.map((j) => (j.kind === "block" ? `${j.phase}${j.from}-${j.to}` : j.kind)).join("+");
  let failure: string | undefined;
  try {
    const { out, queueMs } = await dispatch<LeagueState>(what, { state, jobs });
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

/** A game-plan preview (`planPreview.ts`): a few seconds of games, off the request thread. Same deadline as a block. */
export async function runPreviewJob(input: PreviewInput): Promise<PlanPreview> {
  try {
    return (await dispatch<PlanPreview>("preview", { preview: input })).out;
  } catch (err) {
    if (isSimulationLimitError(err)) throw err;
    if (!(err instanceof WorkerUnavailable)) console.error("plan preview in the worker failed; running it in-process", err);
  }
  return runPreview(input);
}
