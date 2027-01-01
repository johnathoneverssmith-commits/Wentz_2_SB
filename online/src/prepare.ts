import { engineStamp } from "./engineStamp.js";
import { Worker } from "node:worker_threads";

import type { LeagueState } from "@/domain";

import type { BlockJob } from "./blockJobs.js";
import {
  applyDelta,
  codeTag,
  fingerprint,
  inputDigest,
  inputParts,
  isPreparableJob,
  keyHashes,
  type PreparedDelta,
} from "./prepareCore.js";
import type { PrepReply } from "./prepWorker.js";
import { onForegroundSimulation, releaseIdleWorker } from "./simPool.js";

/**
 * Background precomputation of the preseason and regular-season blocks.
 *
 * THE IDEA. Pressing "advance" at a season checkpoint plays a block of games inside the league's locked transaction, which
 * is the one slow thing a press does. While the league sits at the checkpoint (GMs setting depth charts and game plans)
 * this module plays that block speculatively, on a COPY, on its own worker thread, and keeps the answer in memory. A press
 * that finds the league's inputs unchanged applies the stored answer instead of simulating; any other press simulates, as
 * it always did. Nothing here can change a league: the only writer is the existing advance transaction, which decides.
 *
 * WHY IT CANNOT BE WRONG.
 *  1. A prepared result is reused only inside the advance transaction (`db.ts`, after the seat, the commissioner and the
 *     checkpoint token have been checked under the row lock), and only when the fingerprint of the document AS THE
 *     TRANSACTION HOLDS IT, after the real transition ran, equals the fingerprint of the copy the result was computed
 *     from (`prepareCore.ts`: every key except a short list of irrelevant ones, the jobs, the build). A different roster,
 *     depth chart, game plan, staff, injury, setting, schedule, event or code is a different fingerprint: a miss, and the
 *     press simulates from the current document.
 *  2. Every commit is also compared with the one before it (`noteCommit`): any change to a fingerprinted key throws the
 *     prepared result away at once and starts a fresh preparation from the new document. This is explicit, in addition to
 *     (never instead of) the fingerprint, and it catches every writer because every writer commits through `withLeague`:
 *     human actions, staff and delegated actions, CPU turns, automatic repairs, the clock's sweep.
 *  3. A run is tagged with the league's `epoch` when it starts; an invalidation bumps the epoch, so a run that was already
 *     going when the league changed can only ever be discarded (or, if it can be, cancelled by stopping its worker).
 *  4. The results live in this process's memory only. Another process, a restart, or an expiry is simply a miss.
 *
 * ISOLATION. One dedicated worker, separate from the foreground pool (`simPool.ts`): cancelling or timing out a
 * speculative run terminates THAT worker and nothing a real press is using. Concurrency 1, a bounded queue (one place per
 * league), a bounded cache (entries and size), a time-to-live, a per-run deadline.
 *
 * A REAL PRESS COMES FIRST. A separate worker is not a separate CPU: on a one-CPU host a speculative run beside a real one
 * halves both. So while the foreground pool has any work (a press or a plan preview) nothing speculative runs: the current
 * run is stopped and put back at the head of the queue, and starts again when the pool is idle. A press for the league
 * being prepared is the exception that needs no second simulation: if the run is for the inputs the league still has, the
 * press waits for it (`joinRunning`) instead of throwing the work away and starting over; any other press for that league
 * drops its preparation, because the press itself is about to replace the document it was made from.
 *
 * WHEN IT STARTS. After a commit that enters a preparable checkpoint or changes an input there; at start-up, for the
 * leagues already waiting; and when a member opens a league whose result has since expired or been evicted (`noteOpened`):
 * people come back to a checkpoint hours later, and the press that follows is the one worth preparing for.
 *
 * PRIVACY. Results exist only here and in the transaction that applies them. They are never serialised to a client or a
 * log; log lines carry league id, stage, durations and reasons, never plans, rosters, scores or documents.
 */

/** The stages whose "advance" plays a preseason or regular-season block. Never the playoffs, never any other offseason stage. */
export const PREPARABLE_STAGES: ReadonlySet<string> = new Set([
  "offseasonDepthChart", // the press that opens the preseason block (and nothing else about the offseason is prepared)
  "preseason", // opens regular-season weeks 1-4
  "leagueDevelopments", // the same, behind the hooded figure's screen
  "regularSeason", // the next segment of the regular season, where the league is mid-season
  "midseasonDepthChart", // opens the block after the trade deadline
]);

export interface PrepareConfig {
  enabled: boolean;
  /** quiet time after the last change before a preparation starts */
  debounceMs: number;
  /** how long a result stays usable */
  ttlMs: number;
  /** most results kept, across leagues */
  maxEntries: number;
  /** most leagues waiting for the worker */
  maxQueue: number;
  /** most characters of results kept, across leagues */
  maxChars: number;
  /** how long a run may go without finishing another week before it is stopped */
  jobTimeoutMs: number;
}

export const PREPARE_DEFAULTS: PrepareConfig = {
  enabled: true,
  debounceMs: 4_000,
  ttlMs: 20 * 60_000,
  maxEntries: 6,
  maxQueue: 8,
  maxChars: 80_000_000,
  jobTimeoutMs: 120_000,
};

export function readPrepareConfig(env: Record<string, string | undefined>): { config: PrepareConfig; warnings: string[] } {
  const warnings: string[] = [];
  const num = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      warnings.push(`${name}=${JSON.stringify(raw.slice(0, 20))} ignored: expected a whole number from ${min} to ${max}; using ${fallback}`);
      return fallback;
    }
    return n;
  };
  const switchValue = (env.PREPARE_BLOCKS ?? "").toLowerCase();
  return {
    config: {
      enabled: !["off", "0", "false", "no", "disabled"].includes(switchValue),
      debounceMs: num("PREPARE_DEBOUNCE_MS", PREPARE_DEFAULTS.debounceMs, 0, 600_000),
      ttlMs: num("PREPARE_TTL_MS", PREPARE_DEFAULTS.ttlMs, 1_000, 24 * 3_600_000),
      maxEntries: num("PREPARE_MAX_ENTRIES", PREPARE_DEFAULTS.maxEntries, 1, 64),
      maxQueue: num("PREPARE_MAX_QUEUE", PREPARE_DEFAULTS.maxQueue, 1, 64),
      maxChars: num("PREPARE_MAX_CHARS", PREPARE_DEFAULTS.maxChars, 1_000_000, 2_000_000_000),
      jobTimeoutMs: num("PREPARE_JOB_TIMEOUT_MS", PREPARE_DEFAULTS.jobTimeoutMs, 1_000, 600_000),
    },
    warnings,
  };
}

export interface PrepareDeps {
  /** a league document read WITHOUT a lock or transaction (a snapshot) */
  readLeague: (leagueId: string) => Promise<{ state: LeagueState; version: string } | null>;
  /** leagues sitting at a preparable stage, for the start-up scan */
  listCandidates: (stages: string[], limit: number) => Promise<string[]>;
  /** the league's hidden-draw key, hex, by a plain read (never creating it); null when the league has none */
  readKey: (leagueId: string) => Promise<string | null>;
  /** where finished weeks are kept (`stepRunner.ts`), so that a restart, or giving way, costs one week and not the block */
  progress?: {
    load: (leagueId: string) => Promise<Progress | null>;
    save: (leagueId: string, fingerprint: string, done: number, total: number, data: Uint8Array) => Promise<void>;
  };
}
interface Progress {
  fingerprint: string;
  done: number;
  data: Uint8Array;
}

interface Entry {
  fingerprint: string;
  keys: Record<string, string>;
  delta: PreparedDelta;
  createdAt: number;
  forVersion: string;
  jobs: string[];
}
interface Slot {
  /** bumped by every change to a fingerprinted input: a run belongs to the epoch it started in */
  epoch: number;
  /** the epoch a run last finished (prepared, skipped or failed) for: no retry loop on the same inputs */
  settledEpoch: number;
  /** a finished result was dropped for age or space, not because it was wrong: worth making again when somebody is about */
  lapsed?: boolean;
  /** the epoch whose document is being read right now (begin() is waiting on the database); no timer, run or queue entry shows it */
  reading?: number;
  timer?: NodeJS.Timeout;
}
interface Run {
  id: number;
  leagueId: string;
  epoch: number;
  key: string;
  state: LeagueState;
  version: string;
  enqueuedAt: number;
  startedAt?: number;
  timer?: NodeJS.Timeout;
  /** the weeks already played, this time or an earlier one; the worker uses them only if they are from this document */
  saved?: Progress;
}

let config: PrepareConfig = { ...PREPARE_DEFAULTS, enabled: false };
let deps: PrepareDeps | null = null;
/** bumped by every start and shutdown: a read begun in one session may not queue work in another */
let session = 0;
let sweepTimer: NodeJS.Timeout | undefined;
const slots = new Map<string, Slot>();
const entries = new Map<string, Entry>();
const entrySize = new Map<string, number>();
const lastDigest = new Map<string, { version: string; digest: string }>();
const queue: Run[] = [];
let active: Run | null = null;
/** the foreground pool has work, or a press is having its block played: nothing speculative starts or keeps running (see the header) */
let foregroundBusy = false;
let poolBusy = false;
let holds = 0;
/** presses waiting for the active run to end, however it ends (`joinRunning`) */
const joiners = new Set<() => void>();
let worker: Worker | null = null;
let nextId = 1;
let makeWorker: () => Worker = () => new Worker(new URL("./prepWorker.ts", import.meta.url));

/** Test-only: a controlled worker. */
export function setPrepWorkerFactoryForTest(factory: (() => Worker) | null): void {
  makeWorker = factory ?? (() => new Worker(new URL("./prepWorker.ts", import.meta.url)));
}

function log(event: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(`block-prep ${JSON.stringify(event)}`);
}

const slotOf = (leagueId: string): Slot => {
  let s = slots.get(leagueId);
  if (!s) slots.set(leagueId, (s = { epoch: 0, settledEpoch: -1 }));
  return s;
};

export function prepareEnabled(): boolean {
  return config.enabled && deps !== null;
}

/** What is held right now: for tests and the shutdown check. */
export function prepareStats(): { enabled: boolean; entries: string[]; versions: Record<string, string>; queued: string[]; running: string | null; chars: number; worker: boolean } {
  return {
    versions: Object.fromEntries([...entries].map(([k, e]) => [k, e.forVersion])),
    enabled: prepareEnabled(),
    entries: [...entries.keys()],
    queued: queue.map((r) => r.leagueId),
    running: active?.leagueId ?? null,
    chars: [...entrySize.values()].reduce((a, b) => a + b, 0),
    worker: worker !== null,
  };
}

/** Turns preparation on, with the pieces that touch the database. The server calls this; nothing else should. */
export function startPreparation(next: PrepareDeps, overrides: Partial<PrepareConfig> = {}): PrepareConfig {
  const read = readPrepareConfig(process.env);
  for (const w of read.warnings) console.warn(`block preparation: ${w}`);
  session++;
  config = { ...read.config, ...overrides };
  deps = next;
  onForegroundSimulation((busy) => {
    poolBusy = busy;
    setForegroundBusy(poolBusy || holds > 0);
  });
  if (!config.enabled) {
    log({ event: "disabled", note: "PREPARE_BLOCKS is off: every advance simulates as it always did" });
    return config;
  }
  clearInterval(sweepTimer);
  sweepTimer = setInterval(expireOld, 30_000);
  sweepTimer.unref();
  return config;
}

/** A result dropped for age or space. Nothing was wrong with it, so the league may be prepared again (`noteOpened`, or its next commit). */
function lapse(leagueId: string): void {
  dropEntry(leagueId);
  const slot = slots.get(leagueId);
  if (!slot) return;
  slot.lapsed = true;
  slot.settledEpoch = -1;
}

/** The leagues already sitting at a preparable checkpoint when the server starts (a restart empties the cache). */
export async function scanForCandidates(): Promise<void> {
  if (!prepareEnabled()) return;
  try {
    const ids = await deps!.listCandidates([...PREPARABLE_STAGES], config.maxQueue);
    ids.forEach((id, i) => schedule(id, config.debounceMs + i * 500, "startup"));
    if (ids.length) log({ event: "startup-scan", leagues: ids.length });
  } catch (err) {
    log({ event: "startup-scan-failed", error: String(err instanceof Error ? err.message : err).slice(0, 160) });
  }
}

/** Stops everything and forgets everything: shutdown, and tests. */
export function shutdownPreparation(): void {
  session++;
  clearInterval(sweepTimer);
  sweepTimer = undefined;
  clearTimeout(idleTimer);
  idleTimer = undefined;
  for (const s of slots.values()) clearTimeout(s.timer);
  slots.clear();
  entries.clear();
  entrySize.clear();
  lastDigest.clear();
  queue.splice(0);
  if (active?.timer) clearTimeout(active.timer);
  endActive();
  foregroundBusy = false;
  poolBusy = false;
  stopWorker();
  config = { ...config, enabled: false };
  deps = null;
}

/** The active run is over, one way or another: whoever was waiting for it looks at what there is now. */
function endActive(): void {
  active = null;
  // after the caller has finished with the outcome (stored it, or not)
  if (joiners.size) queueMicrotask(() => [...joiners].forEach((wake) => wake()));
}

/** A press is having its block played week by week (`stepRunner.ts`): the moments between two weeks are not idle ones. */
export function holdPreparation(hold: boolean): void {
  holds += hold ? 1 : -1;
  setForegroundBusy(poolBusy || holds > 0);
}

/** The foreground pool went busy or idle: speculative work gives way, then carries on (see the header). */
function setForegroundBusy(busy: boolean): void {
  if (foregroundBusy === busy) return;
  foregroundBusy = busy;
  if (!prepareEnabled()) return;
  if (!busy) return pump();
  const run = active;
  if (!run) {
    if (smallHost()) stopWorker();
    return;
  }
  if (run.timer) clearTimeout(run.timer);
  endActive();
  stopWorker();
  queue.unshift(run);
  log({ event: "gave-way", league: run.leagueId, ranMs: Date.now() - (run.startedAt ?? run.enqueuedAt) });
}

/**
 * Whether this host is too small to keep two simulation workers comfortably. Each holds a league and the engine's tables
 * between jobs. On a 512 MB instance, a press straight after an edit peaked at 448 MB with both resident and 380 MB with one,
 * so there the one about to work has the memory and the other, if idle, is let go. (No limit reads as 0 or an absurd number.)
 */
const SMALL_HOST_BYTES = 1_000_000_000;
let smallHostForTest: boolean | null = null;
export function setSmallHostForTest(on: boolean | null): void {
  smallHostForTest = on;
}
function smallHost(): boolean {
  if (smallHostForTest !== null) return smallHostForTest;
  const limit = process.constrainedMemory();
  return limit > 0 && limit < SMALL_HOST_BYTES;
}

function stopWorker(): void {
  const w = worker;
  worker = null;
  if (!w) return;
  w.removeAllListeners("message");
  w.removeAllListeners("error");
  w.removeAllListeners("exit");
  w.on("error", () => undefined);
  try {
    void Promise.resolve(w.terminate()).catch(() => undefined);
  } catch {
    // already gone
  }
}

function dropEntry(leagueId: string): boolean {
  entrySize.delete(leagueId);
  return entries.delete(leagueId);
}

function expireOld(): void {
  const now = Date.now();
  for (const [leagueId, e] of entries) {
    if (now - e.createdAt > config.ttlMs) {
      lapse(leagueId);
      log({ event: "expired", league: leagueId, ageMs: now - e.createdAt });
    }
  }
}

/**
 * A league's simulation inputs changed (or it left the stages that can be prepared, or was archived or deleted): the
 * prepared result is unusable NOW, the running attempt (if any) is stopped or its output is doomed to be discarded, and
 * the epoch moves on so nothing started earlier can become current.
 */
export function invalidate(leagueId: string, reason: string): void {
  const slot = slots.get(leagueId);
  if (slot) {
    slot.epoch++;
    delete slot.lapsed;
    clearTimeout(slot.timer);
    delete slot.timer;
  }
  const had = dropEntry(leagueId);
  const queuedAt = queue.findIndex((r) => r.leagueId === leagueId);
  if (queuedAt >= 0) queue.splice(queuedAt, 1);
  let cancelled = false;
  if (active && active.leagueId === leagueId) {
    // the worker may be mid-simulation: stop it. It is this module's own worker, so no real press loses anything.
    const run = active;
    if (run.timer) clearTimeout(run.timer);
    endActive();
    stopWorker();
    cancelled = true;
    log({ event: "cancelled", league: leagueId, reason, ranMs: Date.now() - (run.startedAt ?? run.enqueuedAt) });
    pump();
  }
  if (had || cancelled || queuedAt >= 0) log({ event: "invalidated", league: leagueId, reason, hadResult: had, cancelledRun: cancelled, wasQueued: queuedAt >= 0 });
}

/** The league is gone (archived, deleted): nothing to keep, nothing to prepare. */
export function forgetLeague(leagueId: string, reason: string): void {
  if (!deps && slots.size === 0 && entries.size === 0) return;
  invalidate(leagueId, reason);
  slots.delete(leagueId);
  lastDigest.delete(leagueId);
}

function schedule(leagueId: string, delayMs: number, why: string): void {
  if (!prepareEnabled()) return;
  const slot = slotOf(leagueId);
  clearTimeout(slot.timer);
  const epoch = slot.epoch;
  slot.timer = setTimeout(() => {
    delete slot.timer;
    void begin(leagueId, epoch, why);
  }, delayMs);
  slot.timer.unref();
}

async function begin(leagueId: string, epoch: number, why: string): Promise<void> {
  const slot = slotOf(leagueId);
  const mine = session;
  if (slot.epoch !== epoch || !prepareEnabled()) return;
  // reading and parsing a league is main-thread work too: not while a real press is being played
  if (foregroundBusy) return schedule(leagueId, config.debounceMs, why);
  if (queue.length >= config.maxQueue) {
    log({ event: "skipped", league: leagueId, reason: "queue-full" });
    return;
  }
  // Still the same session, the same slot and the same epoch: nothing changed while a read was outstanding.
  const current = () => session === mine && slots.get(leagueId) === slot && slot.epoch === epoch;
  slot.reading = epoch;
  try {
    const loaded = await deps!.readLeague(leagueId);
    if (!loaded || !current()) return;
    // No key row yet means no ordinary advance has run under this league's secret: nothing to match, so nothing to prepare.
    const key = await deps!.readKey(leagueId);
    if (!current()) return; // an edit, a shutdown or a restart while it was being read: the new inputs have their own run
    if (!key) {
      slot.settledEpoch = epoch;
      log({ event: "skipped", league: leagueId, reason: "no-hidden-key" });
      return;
    }
    if (!PREPARABLE_STAGES.has(loaded.state.stage) || loaded.state.pause) return;
    const saved = await deps!.progress?.load(leagueId).catch(() => null);
    if (!current()) return;
    // After a restart nothing here has seen this league commit. Remember what it is being prepared from, or its next
    // commit (a check-in) would look like a change and throw the result away.
    if (!lastDigest.has(leagueId)) lastDigest.set(leagueId, { version: loaded.version, digest: inputDigest(loaded.state) });
    delete slot.lapsed;
    queue.push({ id: nextId++, leagueId, epoch, key, state: loaded.state, version: loaded.version, enqueuedAt: Date.now(), ...(saved ? { saved } : {}) });
    log({ event: "queued", league: leagueId, stage: loaded.state.stage, version: loaded.version, why });
    pump();
  } catch (err) {
    if (!current()) return;
    slot.settledEpoch = epoch;
    log({ event: "failed", league: leagueId, phase: "read", error: String(err instanceof Error ? err.message : err).slice(0, 160) });
  } finally {
    if (slot.reading === epoch) delete slot.reading;
  }
}

/** An idle preparation worker is stopped after this long: it holds a copy of the last league it prepared. */
const IDLE_STOP_MS = 60_000;
let idleTimer: NodeJS.Timeout | undefined;

function pump(): void {
  if (active || foregroundBusy) return;
  clearTimeout(idleTimer);
  idleTimer = undefined;
  while (queue.length > 0) {
    const run = queue.shift()!;
    if (slotOf(run.leagueId).epoch !== run.epoch) continue;
    let w: Worker;
    try {
      if (smallHost()) releaseIdleWorker();
      w = worker ?? startWorker();
    } catch (err) {
      slotOf(run.leagueId).settledEpoch = run.epoch;
      log({ event: "failed", league: run.leagueId, phase: "worker-start", error: String(err instanceof Error ? err.message : err).slice(0, 160) });
      continue;
    }
    active = run;
    run.startedAt = Date.now();
    run.timer = setTimeout(() => onTimeout(run), config.jobTimeoutMs);
    run.timer.unref();
    try {
      w.postMessage({ id: run.id, state: run.state, key: run.key, codeTag: buildTag(), ...(run.saved ? { saved: run.saved } : {}) });
    } catch (err) {
      clearTimeout(run.timer);
      endActive();
      slotOf(run.leagueId).settledEpoch = run.epoch;
      log({ event: "failed", league: run.leagueId, phase: "post", error: String(err instanceof Error ? err.message : err).slice(0, 160) });
      continue;
    }
    return;
  }
  if (worker) {
    idleTimer = setTimeout(() => {
      if (!active && queue.length === 0 && worker) {
        stopWorker();
        log({ event: "worker-idle-stopped" });
      }
    }, IDLE_STOP_MS);
    idleTimer.unref();
  }
}

function startWorker(): Worker {
  const w = makeWorker();
  w.unref();
  w.on("message", (msg: PrepReply) => onReply(w, msg));
  const died = (err: unknown) => {
    if (worker !== w) return;
    worker = null;
    const run = active;
    endActive();
    if (run) {
      if (run.timer) clearTimeout(run.timer);
      slotOf(run.leagueId).settledEpoch = run.epoch;
      log({ event: "failed", league: run.leagueId, phase: "worker", error: String(err instanceof Error ? err.message : err).slice(0, 160) });
    }
    pump();
  };
  w.on("error", died);
  w.on("exit", (code) => died(new Error(`exit ${code}`)));
  worker = w;
  return w;
}

function onTimeout(run: Run): void {
  if (active !== run) return;
  endActive();
  stopWorker();
  slotOf(run.leagueId).settledEpoch = run.epoch;
  log({ event: "failed", league: run.leagueId, phase: "timeout", deadlineMs: config.jobTimeoutMs });
  pump();
}

function onReply(w: Worker, msg: PrepReply): void {
  const run = active;
  // a reply from a worker that was stopped, or for a run that is no longer the active one: obsolete output, never used
  if (worker !== w || !run || run.id !== msg.id) {
    log({ event: "late-output-discarded", id: msg.id });
    return;
  }
  if (run.timer) clearTimeout(run.timer);
  if (msg.outcome === "progress") {
    run.timer = setTimeout(() => onTimeout(run), config.jobTimeoutMs);
    run.timer.unref();
    run.saved = { fingerprint: msg.fingerprint, done: msg.done, data: msg.data };
    void deps?.progress?.save(run.leagueId, msg.fingerprint, msg.done, msg.total, msg.data).catch((err: unknown) => {
      log({ event: "progress-not-saved", league: run.leagueId, error: String(err instanceof Error ? err.message : err).slice(0, 160) });
    });
    return;
  }
  endActive();
  const slot = slotOf(run.leagueId);
  if (slot.epoch !== run.epoch) {
    log({ event: "late-output-discarded", league: run.leagueId, reason: "inputs-changed-during-run" });
    pump();
    return;
  }
  slot.settledEpoch = run.epoch;
  if (msg.outcome === "prepared") {
    store(run, msg);
  } else if (msg.outcome === "skipped") {
    log({ event: "skipped", league: run.leagueId, reason: msg.reason });
  } else {
    log({ event: "failed", league: run.leagueId, phase: "simulate", error: msg.error.split("\n")[0]!.slice(0, 200) });
  }
  pump();
}

function store(run: Run, msg: Extract<PrepReply, { outcome: "prepared" }>): void {
  dropEntry(run.leagueId);
  const entry: Entry = { fingerprint: msg.fingerprint, keys: msg.keys, delta: msg.delta, createdAt: Date.now(), forVersion: run.version, jobs: msg.jobs };
  entries.set(run.leagueId, entry);
  entrySize.set(run.leagueId, msg.delta.size);
  // bounded: oldest out first, by count and by size
  while (entries.size > config.maxEntries || [...entrySize.values()].reduce((a, b) => a + b, 0) > config.maxChars) {
    const oldest = entries.keys().next().value as string;
    if (oldest === run.leagueId && entries.size === 1) break;
    lapse(oldest);
    log({ event: "evicted", league: oldest, reason: "cache-bound" });
  }
  log({
    event: "prepared",
    league: run.leagueId,
    version: run.version,
    jobs: msg.jobs,
    waitMs: (run.startedAt ?? run.enqueuedAt) - run.enqueuedAt,
    ...(msg.resumed ? { resumedWeeks: msg.resumed } : {}),
    transitionMs: msg.transitionMs,
    simMs: msg.simMs,
    chars: msg.delta.size,
  });
}

/**
 * Called after a league's transaction COMMITS (and only then: a rolled-back one changed nothing). `next` is the document
 * as committed, `loadedVersion` the version the transaction started from.
 */
export function noteCommit(leagueId: string, next: LeagueState, loadedVersion: string, newVersion: string): void {
  if (!prepareEnabled()) return;
  try {
    const eligible = PREPARABLE_STAGES.has(next.stage) && !next.pause;
    if (!eligible) {
      lastDigest.delete(leagueId);
      // whatever there is: a result, a run, a timer, a place in the queue, or a read still outstanding
      if (slots.has(leagueId)) invalidate(leagueId, "stage-not-preparable");
      return;
    }
    const digest = inputDigest(next);
    const prev = lastDigest.get(leagueId);
    lastDigest.set(leagueId, { version: newVersion, digest });
    const unchanged = prev !== undefined && prev.version === loadedVersion && prev.digest === digest;
    const slot = slotOf(leagueId);
    if (!unchanged) {
      // any change to a simulation input, however small, however it was made: the whole block is unprepared
      invalidate(leagueId, prev ? "inputs-changed" : "checkpoint-entered");
      schedule(leagueId, config.debounceMs, "inputs-changed");
    } else if (!entries.has(leagueId) && !active && !queue.some((r) => r.leagueId === leagueId) && slot.settledEpoch !== slot.epoch && !slot.timer && slot.reading !== slot.epoch) {
      schedule(leagueId, config.debounceMs, "no-result");
    }
  } catch (err) {
    // preparation is never a reason to disturb a committed action; the safe default is no prepared result
    invalidate(leagueId, "commit-hook-error");
    log({ event: "failed", league: leagueId, phase: "commit-hook", error: String(err instanceof Error ? err.message : err).slice(0, 160) });
  }
}

/**
 * A member has the league open. Prepares it again if its result lapsed (expired or evicted) while nobody was changing
 * anything: without this a league left at a checkpoint for longer than the time-to-live was never prepared again, and the
 * press that finally came always simulated. Map lookups and nothing else in every other case.
 */
export function noteOpened(leagueId: string): void {
  const slot = slots.get(leagueId);
  if (!slot || !prepareEnabled()) return;
  const held = entries.get(leagueId);
  if (held && Date.now() - held.createdAt > config.ttlMs) lapse(leagueId); // expired, and the sweep has not come round yet
  if (!slot.lapsed) return;
  delete slot.lapsed;
  schedule(leagueId, 0, "opened-after-lapse");
}

/**
 * Inside the advance transaction, before `takePrepared`: if this league is being prepared right now from the inputs it
 * still has, waits for that run to end (at most `maxMs`, and never past the run's own deadline). It says nothing about the
 * outcome: `takePrepared` then finds a result whose fingerprint matches, or the press simulates as usual.
 */
export async function joinRunning(leagueId: string, jobs: readonly BlockJob[], maxMs: number): Promise<void> {
  const run = active;
  if (!prepareEnabled() || !run || run.leagueId !== leagueId || slots.get(leagueId)?.epoch !== run.epoch) return;
  if (jobs.length === 0 || !jobs.every(isPreparableJob)) return;
  const started = Date.now();
  await new Promise<void>((resolve) => {
    const wake = () => {
      if (active === run) return;
      clearTimeout(timer);
      joiners.delete(wake);
      resolve();
    };
    const timer = setTimeout(() => {
      joiners.delete(wake);
      resolve();
    }, Math.max(0, maxMs));
    joiners.add(wake);
  });
  log({ event: "joined", league: leagueId, waitedMs: Date.now() - started, ended: active !== run });
}

/**
 * Inside the advance transaction: the prepared answer for `state` (the document as the transaction holds it, after the
 * stage transition and before any block was played) and `jobs`, or null for "simulate it". Synchronous, no I/O.
 */
export function takePrepared(leagueId: string, state: LeagueState, jobs: readonly BlockJob[]): { delta: PreparedDelta; ageMs: number } | null {
  if (!prepareEnabled()) return null;
  // The press is about to simulate and replace this document, so preparing the old one is wasted work on the CPU the press
  // needs: stop it. If the press fails the league is still here, and is prepared again once the pool is idle.
  const standDown = (): null => {
    invalidate(leagueId, "press-simulating");
    schedule(leagueId, config.debounceMs, "after-a-press");
    return null;
  };
  const miss = (reason: string): null => {
    log({ event: "miss", league: leagueId, reason });
    return standDown();
  };
  if (jobs.length === 0 || !jobs.every(isPreparableJob)) {
    log({ event: "miss", league: leagueId, reason: "not-a-preparable-block" });
    return null;
  }
  const entry = entries.get(leagueId);
  if (!entry) return miss(active?.leagueId === leagueId ? "still-running" : "no-result");
  const now = Date.now();
  if (now - entry.createdAt > config.ttlMs) {
    log({ event: "expired", league: leagueId, ageMs: now - entry.createdAt });
    return miss("expired");
  }
  const started = now;
  const parts = inputParts(state);
  const print = fingerprint(parts, jobs, buildTag());
  if (print !== entry.fingerprint) {
    // stale for good: whatever it was computed from is not what this transaction holds
    dropEntry(leagueId);
    const now_ = keyHashes(parts);
    const differing = [...new Set([...Object.keys(now_), ...Object.keys(entry.keys)])].filter((k) => now_[k] !== entry.keys[k]);
    log({ event: "miss", league: leagueId, reason: "fingerprint-mismatch", differingKeys: differing });
    return standDown();
  }
  log({ event: "hit", league: leagueId, jobs: entry.jobs, ageMs: now - entry.createdAt, checkMs: Date.now() - started });
  return { delta: entry.delta, ageMs: now - entry.createdAt };
}

/** Whether a result for exactly this document is held. */
export function holdsPrepared(leagueId: string, print: string): boolean {
  const entry = entries.get(leagueId);
  return entry?.fingerprint === print && Date.now() - entry.createdAt <= config.ttlMs;
}

/** `takePrepared` for a caller that has the fingerprint already and will not simulate on the spot if there is nothing. */
export function takeMatching(leagueId: string, print: string): PreparedDelta | null {
  if (!prepareEnabled()) return null;
  const entry = entries.get(leagueId);
  if (!entry || !holdsPrepared(leagueId, print)) {
    log({ event: "miss", league: leagueId, reason: entry ? "fingerprint-mismatch" : active?.leagueId === leagueId ? "still-running" : "no-result" });
    return null;
  }
  log({ event: "hit", league: leagueId, jobs: entry.jobs, ageMs: Date.now() - entry.createdAt });
  return entry.delta;
}

/** A press is about to have this league's block played: preparing it as well is the same work twice. */
export function standDown(leagueId: string): void {
  if (!prepareEnabled()) return;
  invalidate(leagueId, "press-simulating");
  schedule(leagueId, config.debounceMs, "after-a-press");
}

/** The build a prepared block is valid under: the deploy plus the engine's own content stamp (a block from another engine misses). */
export function buildTag(): string {
  return `${codeTag()}|${engineStamp()}`;
}

export { applyDelta };
