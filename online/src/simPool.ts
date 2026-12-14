import { Worker } from "node:worker_threads";

import type { LeagueState } from "@/domain";

import { type BlockJob, runBlockJob } from "./blockJobs.js";
import type { PlanPreview } from "../../src/engine/plan-preview.js";
import { type PreviewInput, runPreview } from "./planPreview.js";

/**
 * One long-lived worker for block simulation (see `blockJobs.ts`).
 *
 * One is enough: a league's transaction holds its row lock while it waits,
 * so two blocks for the same league never overlap, and two leagues finishing
 * a stage in the same second is rare enough to queue. If the worker can't be
 * started, or dies, the job runs in-process — slower for everyone else, but
 * never a league that can't advance — and a minute later it tries again.
 */
let worker: Worker | null = null;
// after a failure, blocks run in-process for a minute and then the worker
// is tried again — one crash used to pin every later block to the event loop
let brokenUntil = 0;
const COOL_OFF_MS = 60_000;
let nextId = 1;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const waiting = new Map<number, { resolve: (s: any) => void; reject: (e: Error) => void }>();

function getWorker(): Worker | null {
  if (Date.now() < brokenUntil) return null;
  if (worker) return worker;
  try {
    const w = new Worker(new URL("./simWorker.ts", import.meta.url));
    w.unref();
    w.on("message", (msg: { id: number; state?: LeagueState; preview?: PlanPreview; error?: string }) => {
      const p = waiting.get(msg.id);
      if (!p) return;
      waiting.delete(msg.id);
      const out = msg.preview ?? msg.state;
      if (msg.error || !out) p.reject(new Error(msg.error ?? "simulation worker returned nothing"));
      else p.resolve(out);
    });
    const fail = (err: unknown) => {
      console.error("simulation worker failed; running blocks in-process for a minute", err);
      brokenUntil = Date.now() + COOL_OFF_MS;
      worker = null;
      for (const [, p] of waiting) p.reject(new Error("simulation worker exited"));
      waiting.clear();
    };
    w.on("error", fail);
    w.on("exit", (code) => {
      if (code !== 0) fail(new Error(`exit ${code}`));
      worker = null;
    });
    worker = w;
    return w;
  } catch (err) {
    console.error("couldn't start the simulation worker; running blocks in-process for a minute", err);
    brokenUntil = Date.now() + COOL_OFF_MS;
    return null;
  }
}

/**
 * One line per block played, so a slow or failed checkpoint can be read off the server log: which jobs, how long, and
 * whether the worker thread or the event loop did the work. (Nothing else records this: the only trace of a
 * synchronous fallback used to be a console error with no timing.)
 */
function logBlock(jobs: BlockJob[], mode: "worker" | "in-process" | "in-process-after-worker-failure", started: number, extra?: string): void {
  // eslint-disable-next-line no-console
  console.log(
    `block-sim ${JSON.stringify({ jobs: jobs.map((j) => (j.kind === "block" ? `${j.phase}${j.from}-${j.to}` : j.kind)), mode, ms: Date.now() - started, ...(extra ? { note: extra } : {}) })}`,
  );
}

/** Plays `jobs` against `state` and returns the state they produce. */
export async function runBlockJobs(state: LeagueState, jobs: BlockJob[]): Promise<LeagueState> {
  if (jobs.length === 0) return state;
  const started = Date.now();
  const w = getWorker();
  let failure: string | undefined;
  if (w) {
    try {
      const out = await new Promise<LeagueState>((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        w.postMessage({ id, state, jobs });
      });
      logBlock(jobs, "worker", started);
      return out;
    } catch (err) {
      // a dead worker is not the league's fault: play it on this thread
      // instead (a job that genuinely throws will throw here too)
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

/** A game-plan preview (`planPreview.ts`): a few seconds of games, off the request thread. */
export async function runPreviewJob(input: PreviewInput): Promise<PlanPreview> {
  const w = getWorker();
  if (w) {
    try {
      return await new Promise<PlanPreview>((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { resolve, reject });
        w.postMessage({ id, preview: input });
      });
    } catch (err) {
      console.error("plan preview in the worker failed; running it in-process", err);
    }
  }
  return runPreview(input);
}
