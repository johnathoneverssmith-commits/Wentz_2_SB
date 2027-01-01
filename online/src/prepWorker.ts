import { parentPort } from "node:worker_threads";

import type { LeagueState } from "@/domain";

import { deferBlockJobs, runBlockJob, takeBlockJobs } from "./blockJobs.js";
import { withHiddenDraws } from "./hiddenDraws.js";
import { advanceAsIfEveryoneReady } from "./phases.js";
import { deltaOf, fingerprint, inputParts, isPreparableJob, keyHashes, type PreparedDelta } from "./prepareCore.js";
import { begin, pack, piecesOf, unpack } from "./stepCore.js";

/**
 * The precomputation worker (`prepare.ts`): its own thread, never the foreground pool's (`simPool.ts`), so that stopping it
 * (an edit invalidated its run, or it ran too long) can never cost an interactive request its worker.
 *
 * Given a COPY of a league document it applies the commissioner's press (`advanceAsIfEveryoneReady`), takes the block jobs
 * that queues, fingerprints the document exactly as the advance transaction will, plays the blocks, and answers with the
 * fingerprint and the delta. It writes nothing anywhere and answers only to its caller.
 */
export type PrepRequest = { id: number; state: LeagueState; codeTag: string; key: string; saved?: { fingerprint: string; done: number; data: Uint8Array } };
export type PrepReply =
  | { id: number; outcome: "prepared"; fingerprint: string; keys: Record<string, string>; delta: PreparedDelta; jobs: string[]; resumed: number; transitionMs: number; simMs: number }
  /** a week is finished, and here is the league after it: more follows */
  | { id: number; outcome: "progress"; fingerprint: string; done: number; total: number; data: Uint8Array }
  | { id: number; outcome: "skipped"; reason: string }
  | { id: number; outcome: "error"; error: string };

deferBlockJobs(true);

parentPort?.on("message", (msg: PrepRequest) => withHiddenDraws(Buffer.from(msg.key, "hex"), () => handle(msg)));

function handle(msg: PrepRequest): void {
  const reply = (r: PrepReply) => parentPort!.postMessage(r);
  try {
    const t0 = Date.now();
    const state = msg.state;
    if (!advanceAsIfEveryoneReady(state)) return reply({ id: msg.id, outcome: "skipped", reason: "gates-closed" });
    const jobs = takeBlockJobs(state);
    if (jobs.length === 0) return reply({ id: msg.id, outcome: "skipped", reason: "no-block" });
    if (!jobs.every(isPreparableJob)) return reply({ id: msg.id, outcome: "skipped", reason: "not-preparable" });
    const before = inputParts(state);
    const ignored = inputParts(state, true);
    const print = fingerprint(before, jobs, msg.codeTag);
    const t1 = Date.now();
    // week by week, each reported as it finishes, carrying on from whatever an earlier run of the same document left
    const pieces = piecesOf(jobs);
    const kept = msg.saved?.fingerprint === print ? msg.saved : undefined;
    const working = kept ? unpack(kept.data) : begin(state);
    const resumed = kept?.done ?? 0;
    for (let done = resumed; done < pieces.length; done++) {
      runBlockJob(working.state, pieces[done]!);
      reply({ id: msg.id, outcome: "progress", fingerprint: print, done: done + 1, total: pieces.length, data: pack(working) });
    }
    const delta = deltaOf(before, ignored, working.state);
    if (!delta) return reply({ id: msg.id, outcome: "skipped", reason: "unsound-delta" });
    reply({
      id: msg.id,
      outcome: "prepared",
      fingerprint: print,
      keys: keyHashes(before),
      delta,
      jobs: jobs.map((j) => (j.kind === "block" ? `${j.phase}${j.from}-${j.to}` : j.kind)),
      resumed,
      transitionMs: t1 - t0,
      simMs: Date.now() - t1,
    });
  } catch (err) {
    reply({ id: msg.id, outcome: "error", error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  }
}
