import { createHash } from "node:crypto";

import type { LeagueState } from "@/domain";

import type { BlockJob } from "./blockJobs.js";

/**
 * The pure half of block precomputation (`prepare.ts`): what a simulation's inputs are, how they are fingerprinted, and
 * how a prepared result is described. No database, no worker, no timers: the worker thread imports this too.
 *
 * WHAT IS PREPARED. Only the two kinds of block `simulateBlock` plays — preseason and regular-season weeks. A block is a
 * pure function of the league document at the moment its job is taken (`takeBlockJobs`, inside the advance transaction)
 * plus the job. Its seeds are derived from season/week/matchup, never from a clock or a stored random stream, so the
 * same document always produces the same games and no run can be "rerolled".
 *
 * WHAT A PREPARED RESULT IS. Not a whole document: a DELTA, the top-level keys the block changed (players, games, the
 * ledgers, the standings...). Applying it replaces exactly those keys on the live document. That is only sound when the
 * live document's value for each of those keys was identical to the one the delta was computed from, and that is what the
 * fingerprint establishes: it covers EVERY top-level key except the few listed in `SIM_IRRELEVANT_KEYS`. Anything that
 * is not on that list — including a key added next year — is part of the fingerprint, so forgetting to classify a new
 * key costs a missed reuse, never a wrong one.
 */

/** Bumped when the shape of a prepared delta or the fingerprint changes. */
export const PREPARE_FORMAT = 1;

/**
 * Top-level keys of the league document that no block reads or writes, and that change in ordinary play before one
 * (a GM checking in, watching a result, the clock's own deadline). A change to one of them does not touch a prepared
 * block. Everything else does. `online/test/prepare-core.test.ts` checks that a block neither reads nor writes any of these.
 */
export const SIM_IRRELEVANT_KEYS: ReadonlySet<string> = new Set([
  "readiness", // who has pressed ready: cleared by the transition itself before the block is taken
  "reveal", // each GM's own watch markers (revealBlocks.ts)
  "stageDeadlineAt", // the clock, not the games
  "pendingGameDay", // the Game Day screen's pointer
  "returnTo", // a UI breadcrumb
  "viewerGmId", // whose screen it is
  "pause", // a paused league refuses the advance before any of this
  "scouting", // reports for a draft
  "draftTargets", // a GM's draft wish list
]);

export function blockKey(jobs: readonly BlockJob[]): string {
  return JSON.stringify(jobs);
}

/** One block job is preparable only if it is a preseason or regular-season block. Playoffs and the offseason never are. */
export function isPreparableJob(job: BlockJob): job is Extract<BlockJob, { kind: "block" }> {
  return job.kind === "block" && (job.phase === "PRE" || job.phase === "REG");
}

/**
 * JSON with object keys in sorted order, at every depth. The same document reaches this code in different key orders
 * (PostgreSQL's jsonb reorders keys; the text cached after a commit keeps insertion order), and the same document must
 * always be the same fingerprint.
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i++) out += (i ? "," : "") + (canonical(value[i]) ?? "null");
    return out + "]";
  }
  const obj = value as Record<string, unknown>;
  let out = "{";
  let first = true;
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    if (v === undefined || typeof v === "function") continue;
    out += (first ? "" : ",") + JSON.stringify(k) + ":" + canonical(v);
    first = false;
  }
  return out + "}";
}

/** Each fingerprinted key of a document, as the JSON the fingerprint covers. */
export function inputParts(state: LeagueState, irrelevant = false): Map<string, string> {
  const parts = new Map<string, string>();
  for (const key of Object.keys(state).sort()) {
    if (SIM_IRRELEVANT_KEYS.has(key) !== irrelevant) continue;
    const value = (state as unknown as Record<string, unknown>)[key];
    if (value === undefined) continue;
    parts.set(key, canonical(value));
  }
  return parts;
}

/** Folds the parts, the jobs and the code tag into one fingerprint. `codeTag` is the build this process runs. */
export function fingerprint(parts: Map<string, string>, jobs: readonly BlockJob[], codeTag: string): string {
  const h = createHash("sha256");
  h.update(`prep:${PREPARE_FORMAT}|${codeTag}|${blockKey(jobs)}`);
  for (const [k, v] of parts) {
    h.update("\u0000");
    h.update(k);
    h.update("\u0000");
    h.update(v);
  }
  return h.digest("hex");
}

/** The fingerprint of a document with no job attached: what "did a simulation input change" compares across a commit. */
export function inputDigest(state: LeagueState): string {
  return fingerprint(inputParts(state), [], "inputs");
}

/** The configuration a prepared result is only valid under, beyond what the document says (the build, the engine data). */
export function codeTag(env: Record<string, string | undefined> = process.env): string {
  return env.RENDER_GIT_COMMIT ?? env.GIT_COMMIT ?? env.SOURCE_VERSION ?? "dev";
}

export interface PreparedDelta {
  /** the keys the block changed, with their new values */
  changed: Record<string, unknown>;
  /** keys the block removed */
  removed: string[];
  /** approximate size in characters of `changed`, for the memory bound */
  size: number;
}

/**
 * What a block did to a document, key by key. `before` is `inputParts` taken before the block ran; a changed key that
 * is one of the irrelevant ones, or one that was never fingerprinted, makes the result unusable (`null`): the
 * assumption the whole scheme rests on did not hold, so nothing is stored.
 */
export function deltaOf(before: Map<string, string>, ignoredBefore: Map<string, string>, after: LeagueState): PreparedDelta | null {
  const changed: Record<string, unknown> = {};
  const removed: string[] = [];
  let size = 0;
  const now = after as unknown as Record<string, unknown>;
  for (const key of Object.keys(now)) {
    if (now[key] === undefined) continue;
    const text = canonical(now[key]);
    if (SIM_IRRELEVANT_KEYS.has(key)) {
      if (ignoredBefore.get(key) === text) continue;
      return null; // the block touched a key declared irrelevant: the scheme's premise failed, store nothing
    }
    if (before.get(key) === text) continue;
    // (a key absent before and present now was ADDED by the block: absence is part of the fingerprint too)
    changed[key] = now[key];
    size += text.length;
  }
  for (const key of before.keys()) if (now[key] === undefined) removed.push(key);
  return { changed, removed, size };
}

/** Writes a prepared delta onto the live document, in place. */
export function applyDelta(state: LeagueState, delta: PreparedDelta): void {
  const live = state as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(delta.changed)) live[k] = v;
  for (const k of delta.removed) delete live[k];
}

/** A short hash per fingerprinted key, so a miss can say WHICH keys differed (names only, never content). */
export function keyHashes(parts: Map<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of parts) out[k] = createHash("sha1").update(v).digest("hex").slice(0, 8);
  return out;
}
