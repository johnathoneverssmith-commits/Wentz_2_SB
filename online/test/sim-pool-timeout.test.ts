import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LeagueState } from "@/domain";

import type { BlockJob } from "../src/blockJobs.js";
import {
  readSimLimits,
  runBlockJobs,
  SimulationBusyError,
  SimulationTimeoutError,
  setSimLimitsForTest,
  setWorkerFactoryForTest,
  shutdownSimPool,
  simPoolStats,
} from "../src/simPool.js";

/**
 * The simulation worker manager's deadline, against REAL worker threads (a worker that accepts a job and never
 * answers is a real `Worker` running `for(;;){}`), with short test-only deadlines. No database here: the
 * transaction side is `sim-timeout-db.test.ts`.
 */
const JOB: BlockJob[] = [{ kind: "block", phase: "REG", from: 5, to: 9 }];
const state = (tag: string) => ({ tag }) as unknown as LeagueState;

/** accepts the job, then spins: it can never answer, and cannot even hear a polite shutdown */
const hangingWorker = () => new Worker("require('node:worker_threads').parentPort.on('message', () => { for (;;) {} });", { eval: true });
/** answers with the state it was given, tagged, so a reply can be traced to the worker that gave it */
const healthyWorker = () =>
  new Worker("const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => parentPort.postMessage({ id: m.id, state: { ...m.state, by: 'healthy' } }));", { eval: true });

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  setSimLimitsForTest({ jobTimeoutMs: 300, queueWaitMs: 5_000 });
});
afterEach(() => {
  shutdownSimPool();
  setWorkerFactoryForTest(null);
  setSimLimitsForTest(null);
  vi.restoreAllMocks();
});

describe("the deadline", () => {
  it("settles a job whose worker never answers, stops that worker and leaves nothing pending", async () => {
    const made: Worker[] = [];
    setWorkerFactoryForTest(() => (made.push(hangingWorker()), made.at(-1)!));
    const timers = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const started = Date.now();
    const err = await runBlockJobs(state("a"), JOB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SimulationTimeoutError);
    expect((err as SimulationTimeoutError).deadlineMs).toBe(300);
    expect(Date.now() - started).toBeLessThan(2_000);
    // bookkeeping cleared: no active job, no queue, no worker kept, no timer left behind
    expect(simPoolStats()).toMatchObject({ active: false, queued: 0, worker: false, consecutiveTimeouts: 1 });
    expect(process.getActiveResourcesInfo().filter((r) => r === "Timeout").length).toBeLessThanOrEqual(timers);
    // the worker was really stopped (a thread stuck in a loop only ends by terminate)
    await expect.poll(() => made[0]!.threadId, { timeout: 3_000 }).toBe(-1);
    // the evidence a log reader needs, and nothing else
    const line = logs.find((l) => l.startsWith("block-sim") && l.includes('"timeout"'))!;
    expect(JSON.parse(line.slice("block-sim ".length))).toMatchObject({ jobs: "REG5-9", mode: "worker", outcome: "timeout", deadlineMs: 300, worker: "terminated" });
    expect(line).not.toMatch(/tag|"a"|state/);
  });

  it("a fresh worker serves the next job, and a healthy job is unchanged", async () => {
    let n = 0;
    setWorkerFactoryForTest(() => (n++ === 0 ? hangingWorker() : healthyWorker()));
    await expect(runBlockJobs(state("first"), JOB)).rejects.toBeInstanceOf(SimulationTimeoutError);
    const out = (await runBlockJobs(state("second"), JOB)) as unknown as { tag: string; by: string };
    expect(out).toEqual({ tag: "second", by: "healthy" });
    expect(n).toBe(2);
    expect(simPoolStats()).toMatchObject({ consecutiveTimeouts: 0, worker: true, active: false });
  });

  it("jobs queued behind a hung one are not failed by it: each settles on its own", async () => {
    let n = 0;
    setWorkerFactoryForTest(() => (n++ === 0 ? hangingWorker() : healthyWorker()));
    const results = await Promise.allSettled([runBlockJobs(state("hung"), JOB), runBlockJobs(state("other-league-1"), JOB), runBlockJobs(state("other-league-2"), JOB)]);
    expect(results[0]!.status).toBe("rejected");
    expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(SimulationTimeoutError);
    expect(results.slice(1).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect((results[1] as unknown as PromiseFulfilledResult<{ tag: string }>).value.tag).toBe("other-league-1");
    expect((results[2] as unknown as PromiseFulfilledResult<{ tag: string }>).value.tag).toBe("other-league-2");
    expect(simPoolStats()).toMatchObject({ active: false, queued: 0 });
  });

  it("a late reply from an abandoned worker is discarded and cannot resolve a newer job", async () => {
    // a worker that cannot be stopped (terminate does nothing) and answers after the deadline
    const lates: EventEmitter[] = [];
    const stubborn = () => {
      const w = new EventEmitter() as EventEmitter & { postMessage: (m: { id: number }) => void; terminate: () => Promise<number>; unref: () => void };
      w.unref = () => undefined;
      w.terminate = async () => 0;
      w.postMessage = (m) => void setTimeout(() => w.emit("message", { id: m.id, state: { tag: "LATE" } }), 600);
      lates.push(w);
      return w as unknown as Worker;
    };
    let n = 0;
    setWorkerFactoryForTest(() => (n++ === 0 ? stubborn() : healthyWorker()));
    await expect(runBlockJobs(state("timed-out"), JOB)).rejects.toBeInstanceOf(SimulationTimeoutError);
    // a newer job is running when the old worker's reply finally arrives
    const next = (await runBlockJobs(state("newer"), JOB)) as unknown as { tag: string; by: string };
    await new Promise((r) => setTimeout(r, 700));
    expect(next).toEqual({ tag: "newer", by: "healthy" });
    // the stale reply was not delivered to anyone: its listeners were removed when it was abandoned
    expect(lates[0]!.listenerCount("message")).toBe(0);
  });

  it("a stale reply that does reach the handler is logged and dropped", async () => {
    // same id reused by nobody: a reply for a job that is not active
    let w!: EventEmitter & { postMessage: (m: { id: number }) => void; terminate: () => Promise<number>; unref: () => void };
    setWorkerFactoryForTest(() => {
      w = new EventEmitter() as typeof w;
      w.unref = () => undefined;
      w.terminate = async () => 0;
      w.postMessage = (m) => {
        w.emit("message", { id: m.id + 999, state: { tag: "WRONG" } }); // not the active job: dropped
        setTimeout(() => w.emit("message", { id: m.id, state: { tag: "RIGHT" } }), 20);
      };
      return w as unknown as Worker;
    });
    expect(await runBlockJobs(state("x"), JOB)).toEqual({ tag: "RIGHT" });
    expect(logs.some((l) => l.includes("late-reply-discarded"))).toBe(true);
  });
});

describe("bounded recovery", () => {
  it("never re-runs a timed-out job on the calling thread (and does not freeze the event loop)", async () => {
    setWorkerFactoryForTest(hangingWorker);
    let ticks = 0;
    const beat = setInterval(() => ticks++, 25);
    await expect(runBlockJobs(state("a"), JOB)).rejects.toBeInstanceOf(SimulationTimeoutError);
    clearInterval(beat);
    expect(ticks).toBeGreaterThan(5); // the loop kept running throughout
    expect(logs.some((l) => l.includes('"in-process"'))).toBe(false);
  });

  it("repeated timeouts quarantine the pool: jobs are refused at once instead of each burning a deadline and a worker", async () => {
    let made = 0;
    setWorkerFactoryForTest(() => (made++, hangingWorker()));
    for (let i = 0; i < 3; i++) await expect(runBlockJobs(state(`t${i}`), JOB)).rejects.toBeInstanceOf(SimulationTimeoutError);
    expect(simPoolStats().quarantined).toBe(true);
    const t = Date.now();
    const err = await runBlockJobs(state("refused"), JOB).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SimulationBusyError);
    expect((err as SimulationBusyError).reason).toBe("quarantined");
    expect(Date.now() - t).toBeLessThan(100);
    expect(made).toBe(3); // no fourth worker: no restart loop
    // an operator-visible way back: the pool recovers once the cool-off ends (here: reset)
    shutdownSimPool();
    setWorkerFactoryForTest(healthyWorker);
    expect(await runBlockJobs(state("ok"), JOB)).toMatchObject({ tag: "ok" });
  });

  it("a job that waited too long in the queue is refused without running, and says so", async () => {
    setSimLimitsForTest({ jobTimeoutMs: 600, queueWaitMs: 100 });
    let n = 0;
    setWorkerFactoryForTest(() => (n++ === 0 ? hangingWorker() : healthyWorker()));
    const hung = runBlockJobs(state("hung"), JOB);
    const waiter = runBlockJobs(state("waiter"), JOB);
    // refused at its own limit, not whenever the job ahead of it finishes
    const refusedAt = Date.now();
    const waiterResult = await waiter.then((v) => v, (e: unknown) => e);
    expect(Date.now() - refusedAt).toBeLessThan(400);
    expect(simPoolStats().active).toBe(true);
    const [a, b] = await Promise.allSettled([hung, Promise.reject(waiterResult)]);
    expect((a as PromiseRejectedResult).reason).toBeInstanceOf(SimulationTimeoutError);
    expect((b as PromiseRejectedResult).reason).toBeInstanceOf(SimulationBusyError);
    expect(((b as PromiseRejectedResult).reason as SimulationBusyError).reason).toBe("queue-wait");
    expect(logs.some((l) => l.includes("queue-wait-exceeded"))).toBe(true);
  });

  it("shutdown rejects what is waiting, stops the worker and leaves no timer", async () => {
    setSimLimitsForTest({ jobTimeoutMs: 60_000, queueWaitMs: 60_000 });
    setWorkerFactoryForTest(hangingWorker);
    const timers = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const running = runBlockJobs(state("a"), JOB).catch((e: unknown) => e);
    const queued = runBlockJobs(state("b"), JOB).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 50));
    expect(simPoolStats()).toMatchObject({ active: true, queued: 1, worker: true });
    shutdownSimPool();
    expect(await running).toMatchObject({ reason: "shutdown" });
    expect(await queued).toMatchObject({ reason: "shutdown" });
    expect(simPoolStats()).toMatchObject({ active: false, queued: 0, worker: false });
    expect(process.getActiveResourcesInfo().filter((r) => r === "Timeout").length).toBeLessThanOrEqual(timers);
  });
});

describe("the request's own budget", () => {
  it("clamps the execution deadline to what the request has left", async () => {
    setSimLimitsForTest({ jobTimeoutMs: 30_000, queueWaitMs: 30_000 });
    setWorkerFactoryForTest(hangingWorker);
    const t = Date.now();
    const err = await runBlockJobs(state("a"), JOB, { key: "L", budgetMs: 250 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SimulationTimeoutError);
    expect((err as SimulationTimeoutError).deadlineMs).toBeLessThanOrEqual(250);
    expect(Date.now() - t).toBeLessThan(1_500);
  });

  it("a job that waits out its request's budget in the queue is refused, not started", async () => {
    setSimLimitsForTest({ jobTimeoutMs: 800, queueWaitMs: 30_000 });
    let n = 0;
    setWorkerFactoryForTest(() => (n++ === 0 ? hangingWorker() : healthyWorker()));
    const hung = runBlockJobs(state("hung"), JOB).catch((e: unknown) => e);
    const err = await runBlockJobs(state("late"), JOB, { budgetMs: 150 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "budget" });
    expect(await hung).toBeInstanceOf(SimulationTimeoutError);
    expect(n).toBe(1);
  });

  it("a worker that fails after the budget is spent does not hand the job to the main thread", async () => {
    // fails 200 ms in: the 100 ms budget has gone, and the in-process fallback (uninterruptible) must not start
    setSimLimitsForTest({ jobTimeoutMs: 30_000, queueWaitMs: 30_000 });
    setWorkerFactoryForTest(() => new Worker("const { parentPort } = require('node:worker_threads'); parentPort.on('message', () => setTimeout(() => { throw new Error('late crash'); }, 200));", { eval: true }));
    const err = await runBlockJobs(state("a"), JOB, { key: "L", budgetMs: 100 }).catch((e: unknown) => e);
    // either the deadline got there first or the crash did: never an in-process run
    expect(err).toSatisfy((e: unknown) => e instanceof SimulationTimeoutError || (e instanceof SimulationBusyError && e.reason === "budget"));
    expect(logs.some((l) => l.includes('"mode":"in-process"') && !l.includes("request-budget-exhausted"))).toBe(false);
  });

  it("an advance submits one dispatch however many jobs it carries: one worker message, one deadline for the whole batch", async () => {
    const messages: number[] = [];
    setWorkerFactoryForTest(() => {
      const w = new EventEmitter() as EventEmitter & { postMessage: (m: { jobs: unknown[] }) => void; terminate: () => Promise<number>; unref: () => void };
      w.unref = () => undefined;
      w.terminate = async () => 0;
      w.postMessage = (m) => void messages.push(m.jobs.length);
      return w as unknown as Worker;
    });
    const two: BlockJob[] = [{ kind: "block", phase: "PRE", from: 1, to: 4 }, { kind: "playoffs" }];
    await expect(runBlockJobs(state("two"), two)).rejects.toBeInstanceOf(SimulationTimeoutError);
    expect(messages).toEqual([2]);
  });
});

describe("isolation between leagues", () => {
  it("a league that keeps hanging the worker is refused on its own; other leagues carry on", async () => {
    let hangs = true;
    setWorkerFactoryForTest(() => (hangs ? hangingWorker() : healthyWorker()));
    for (let i = 0; i < 3; i++) await expect(runBlockJobs(state("a"), JOB, { key: "A" })).rejects.toBeInstanceOf(SimulationTimeoutError);
    expect(simPoolStats()).toMatchObject({ quarantined: false, quarantinedLeagues: ["A"] });
    const t = Date.now();
    await expect(runBlockJobs(state("a"), JOB, { key: "A" })).rejects.toMatchObject({ reason: "league-quarantined" });
    expect(Date.now() - t).toBeLessThan(100);
    hangs = false;
    expect(await runBlockJobs(state("b"), JOB, { key: "B" })).toMatchObject({ tag: "b", by: "healthy" });
    // B's success clears the pool's run of timeouts; A stays refused until its own cool-off ends
    expect(simPoolStats()).toMatchObject({ consecutiveTimeouts: 0, quarantinedLeagues: ["A"] });
    await expect(runBlockJobs(state("a"), JOB, { key: "A" })).rejects.toMatchObject({ reason: "league-quarantined" });
  });

  it("timeouts that span leagues are the worker's, not one league's: then the whole pool is quarantined", async () => {
    setWorkerFactoryForTest(hangingWorker);
    await expect(runBlockJobs(state("a"), JOB, { key: "A" })).rejects.toBeInstanceOf(SimulationTimeoutError);
    await expect(runBlockJobs(state("b"), JOB, { key: "B" })).rejects.toBeInstanceOf(SimulationTimeoutError);
    await expect(runBlockJobs(state("c"), JOB, { key: "C" })).rejects.toBeInstanceOf(SimulationTimeoutError);
    expect(simPoolStats().quarantined).toBe(true);
    await expect(runBlockJobs(state("d"), JOB, { key: "D" })).rejects.toMatchObject({ reason: "quarantined" });
  });

  it("jobs queued when quarantine starts all settle at once, with the same plain refusal", async () => {
    setSimLimitsForTest({ jobTimeoutMs: 200, queueWaitMs: 30_000 });
    setWorkerFactoryForTest(hangingWorker);
    const ks = ["A", "B", "C"];
    const results = await Promise.allSettled([...ks.map((k) => runBlockJobs(state(k), JOB, { key: k })), runBlockJobs(state("q1"), JOB, { key: "Q1" }), runBlockJobs(state("q2"), JOB, { key: "Q2" })]);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    const reasons = results.slice(3).map((r) => (r as PromiseRejectedResult).reason?.reason);
    expect(reasons).toEqual(["quarantined", "quarantined"]);
    expect(simPoolStats()).toMatchObject({ active: false, queued: 0 });
  });
});

describe("termination failures and crashes with a queue", () => {
  it("a terminate that throws or rejects cannot crash the server or strand the job", async () => {
    for (const kind of ["throws", "rejects"] as const) {
      const w = new EventEmitter() as EventEmitter & { postMessage: () => void; terminate: () => Promise<number>; unref: () => void };
      w.unref = () => undefined;
      w.postMessage = () => undefined;
      w.terminate = kind === "throws" ? () => { throw new Error("no"); } : async () => { throw new Error("no"); };
      let n = 0;
      setWorkerFactoryForTest(() => (n++ === 0 ? (w as unknown as Worker) : healthyWorker()));
      await expect(runBlockJobs(state("a"), JOB)).rejects.toBeInstanceOf(SimulationTimeoutError);
      expect(await runBlockJobs(state("next"), JOB)).toMatchObject({ tag: "next", by: "healthy" });
      expect(logs.some((l) => l.includes("terminate-failed")) || kind === "rejects").toBe(true);
      shutdownSimPool();
    }
  });

  it("jobs queued behind a crash are not stranded and are not sent to the dead worker", async () => {
    let made = 0;
    setWorkerFactoryForTest(() => (made++, new Worker("require('node:worker_threads').parentPort.on('message', () => { throw new Error('boom'); });", { eval: true })));
    const noop = (from: number): BlockJob[] => [{ kind: "block", phase: "REG", from, to: from }];
    const results = await Promise.allSettled([runBlockJobs(state("1"), noop(97)), runBlockJobs(state("2"), noop(98)), runBlockJobs(state("3"), noop(99))]);
    expect(results).toHaveLength(3); // all settled
    expect(made).toBe(1); // the worker that died was not asked again; the cool-off sent the rest in-process
    expect(simPoolStats()).toMatchObject({ active: false, queued: 0, worker: false });
  });
});

describe("existing crash handling is preserved", () => {
  it("a worker that dies mid-job rejects only that job with an ordinary error (the caller then plays it in-process)", async () => {
    setWorkerFactoryForTest(() => new Worker("require('node:worker_threads').parentPort.on('message', () => { throw new Error('boom'); });", { eval: true }));
    const jobs: BlockJob[] = [{ kind: "block", phase: "REG", from: 99, to: 99 }]; // nothing to play in-process: a no-op fallback is enough to see it was reached
    const out = await runBlockJobs(state("crash"), jobs).catch((e: unknown) => e);
    expect(out).not.toBeInstanceOf(SimulationTimeoutError);
    expect(logs.some((l) => l.includes("in-process-after-worker-failure"))).toBe(true);
    expect(simPoolStats()).toMatchObject({ active: false, queued: 0, worker: false });
  });
});

describe("configuration", () => {
  it("defaults, and ignores (with a warning) anything that is not a whole number of milliseconds in range", () => {
    expect(readSimLimits({}).limits).toEqual({ jobTimeoutMs: 120_000, queueWaitMs: 30_000 });
    expect(readSimLimits({ SIM_JOB_TIMEOUT_MS: "30000", SIM_QUEUE_WAIT_MS: "20000" }).limits).toEqual({ jobTimeoutMs: 30_000, queueWaitMs: 20_000 });
    for (const bad of ["abc", "-5", "1.5", "10", "99999999", "NaN", "0"]) {
      const r = readSimLimits({ SIM_JOB_TIMEOUT_MS: bad });
      expect(r.limits.jobTimeoutMs, bad).toBe(120_000);
      expect(r.warnings, bad).toHaveLength(1);
      expect(r.warnings[0]).not.toContain("secret");
    }
  });
});
