import { gunzipSync, gzipSync } from "node:zlib";

import type { LeagueState } from "@/domain";

import { type BlockJob, runBlockJob } from "./blockJobs.js";
import { inputParts, SIM_IRRELEVANT_KEYS, type PreparedDelta } from "./prepareCore.js";

/**
 * A block of games, one piece at a time: the part both simulation workers share.
 *
 * WHY. A block used to be all or nothing: every week inside one job, inside one request, inside one transaction, and
 * whatever ran out of time was thrown away. On a host with a tenth of a CPU a block never finished. A week does, easily. So
 * a block is cut into weeks (a postseason round is one piece), and the league as it stands after each week is saved
 * (`stepRunner.ts`), privately, until the last one is done and the whole block is committed at once.
 *
 * WHAT MAKES IT THE SAME BLOCK. `simulateBlock` plays its weeks in order and carries nothing between them but the document.
 * The few things it does once per block it still does once (`span`). `online/test/step-core.test.ts` compares a block played
 * whole with the same block played in pieces, through the saved form, byte for byte.
 */
export const STEP_FORMAT = 1;

/** The pieces a list of jobs is played in, in order. */
export function piecesOf(jobs: readonly BlockJob[]): BlockJob[] {
  return jobs.flatMap((job): BlockJob[] => {
    if (job.kind !== "block") return [job];
    const span = { from: job.from, to: job.to };
    return Array.from({ length: job.to - job.from + 1 }, (_, i) => ({ ...job, from: job.from + i, to: job.from + i, span }));
  });
}

/** What a piece is, for a log line and for the people waiting. Never anything about a result. */
export function pieceLabel(job: BlockJob): string {
  if (job.kind === "block") return `${job.phase === "PRE" ? "preseason week" : "week"} ${job.from}`;
  return job.kind === "playoffRound" ? "the playoff round" : "the playoffs";
}

/** The league part-way through its block, and what is needed to say at the end what the block did. */
interface Working {
  format: number;
  /** the document's keys before the first piece, so one the block removes can be named */
  keys: string[];
  /** the keys a block is not expected to touch, as they were: a round of the postseason does write one (`readiness`) */
  ignored: Record<string, string>;
  state: LeagueState;
}

export interface StepRequest {
  pieces: BlockJob[];
  /** how many pieces are already played: this request plays the next, or, when none is left, only answers with the outcome */
  done: number;
  /** the document before the first piece; needed only while nothing is saved */
  base?: LeagueState;
  /** what an earlier piece answered with */
  saved?: Uint8Array;
  /** names the run, so the worker that played the last piece need not unpack what it just packed */
  run: string;
}
export interface StepReply {
  done: number;
  saved: Uint8Array;
  /** with the last piece: what the whole block did to the document */
  delta?: PreparedDelta;
}

export function begin(base: LeagueState): Working {
  return { format: STEP_FORMAT, keys: Object.keys(base), ignored: Object.fromEntries(inputParts(base, true)), state: base };
}

export function pack(w: Working): Uint8Array {
  return gzipSync(JSON.stringify(w), { level: 1 });
}

export function unpack(saved: Uint8Array): Working {
  const w = JSON.parse(gunzipSync(saved).toString("utf8")) as Working;
  if (w.format !== STEP_FORMAT) throw new Error(`saved block is format ${w.format}, not ${STEP_FORMAT}`);
  return w;
}

/**
 * What the block did, as something `applyDelta` can write onto the live document: every key a block could have changed, as it
 * now is. Sound only where the live document is the one the block started from, which its fingerprint establishes.
 */
export function outcomeOf(w: Working): PreparedDelta {
  const now = w.state as unknown as Record<string, unknown>;
  const ignoredNow = inputParts(w.state, true);
  const changed: Record<string, unknown> = {};
  for (const key of Object.keys(now)) {
    if (now[key] === undefined) continue;
    if (SIM_IRRELEVANT_KEYS.has(key) && ignoredNow.get(key) === w.ignored[key]) continue;
    changed[key] = now[key];
  }
  return { changed, removed: w.keys.filter((k) => now[k] === undefined && !SIM_IRRELEVANT_KEYS.has(k)), size: 0 };
}

let held: { run: string; done: number; working: Working } | null = null;

export function playStep(req: StepRequest): StepReply {
  const mine = held && held.run === req.run && held.done === req.done ? held.working : null;
  held = null;
  const working = mine ?? (req.saved ? unpack(req.saved) : begin(req.base!));
  let done = req.done;
  let saved = req.saved;
  const piece = req.pieces[done];
  if (piece) {
    runBlockJob(working.state, piece);
    done++;
    saved = pack(working);
  }
  if (done >= req.pieces.length) return { done, saved: saved!, delta: outcomeOf(working) };
  held = { run: req.run, done, working };
  return { done, saved: saved! };
}
