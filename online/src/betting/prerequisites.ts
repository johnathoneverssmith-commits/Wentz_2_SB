/**
 * What must exist before betting may be activated. Betting REFUSES to open (no quotes, no placements, no markets) while any
 * of these is missing; a bet already placed still settles, and the account still reads.
 *
 *  1. PRIVATE RANDOMNESS (#152, `online/src/hiddenDraws.ts` + the per-league `league_secrets` salt). Without it a game's dice
 *     are a pure function of public inputs, so a participant could replay a block before it is revealed and bet on a result
 *     they already know. Needed twice: the module must exist, and THIS league must have its secret (a league created before
 *     the secret existed has no game played under one).
 *  2. THE PRECOMPUTE INTERFACE (#155, `online/src/prepare.ts`). Betting stays open while a block is prepared in the
 *     background, so it must be certain that placement and window closing never touch what preparation reads. That
 *     guarantee is only checkable against the agreed interface (prepareStats / noteCommit / invalidate / takePrepared).
 *
 * Probes are real module/DB lookups, never an environment switch an operator could set to pretend. Tests substitute a probe
 * through `setPrerequisitesForTest`, which refuses to exist outside a test run.
 */
import { pool } from "../db.js";

export interface Prerequisite {
  id: "private_randomness_module" | "private_randomness_league" | "precompute_interface";
  label: string;
  ok: boolean;
  detail: string;
}

export interface Activation {
  ok: boolean;
  missing: Prerequisite[];
  checked: Prerequisite[];
}

type Probe = (leagueId: string | null) => Promise<Prerequisite[]>;
let override: Probe | null = null;

export function setPrerequisitesForTest(probe: Probe | null): void {
  if (process.env.NODE_ENV !== "test" && process.env.VITEST !== "true") throw new Error("setPrerequisitesForTest is for tests only.");
  override = probe;
}

const PRECOMPUTE_EXPORTS = ["prepareStats", "noteCommit", "invalidate", "takePrepared"] as const;
const HIDDEN_EXPORTS = ["withHiddenDraws", "hiddenKeyFrom", "readHiddenKey"] as const;

async function load(spec: string): Promise<Record<string, unknown> | null> {
  try {
    return (await import(/* @vite-ignore */ spec)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const missingOf = (mod: Record<string, unknown> | null, names: readonly string[]): string[] => (mod ? names.filter((n) => typeof mod[n] !== "function") : [...names]);

async function realProbe(leagueId: string | null): Promise<Prerequisite[]> {
  const out: Prerequisite[] = [];
  const hidden = await load("../hiddenDraws.js");
  const hiddenMissing = missingOf(hidden, HIDDEN_EXPORTS);
  out.push({
    id: "private_randomness_module",
    label: "Private per-league randomness (#152)",
    ok: hiddenMissing.length === 0,
    detail: hiddenMissing.length === 0 ? "present" : hidden ? `missing exports: ${hiddenMissing.join(", ")}` : "online/src/hiddenDraws.ts is not part of this server",
  });
  if (leagueId) {
    let has = false;
    if (hiddenMissing.length === 0) {
      try {
        has = (await (hidden!.readHiddenKey as (db: typeof pool, id: string) => Promise<Buffer | null>)(pool, leagueId)) != null;
      } catch {
        has = false;
      }
    }
    out.push({ id: "private_randomness_league", label: "This league plays under its own secret", ok: has, detail: has ? "present" : "this league has no secret, so its games were not drawn from private randomness" });
  }
  const prep = await load("../prepare.js");
  const prepMissing = missingOf(prep, PRECOMPUTE_EXPORTS);
  out.push({
    id: "precompute_interface",
    label: "Precompute interface (#155)",
    ok: prepMissing.length === 0,
    detail: prepMissing.length === 0 ? "present" : prep ? `missing exports: ${prepMissing.join(", ")}` : "online/src/prepare.ts is not part of this server",
  });
  return out;
}

/** Whether betting may be activated (for one league, or in general with no id). */
export async function checkActivation(leagueId: string | null = null): Promise<Activation> {
  const checked = await (override ?? realProbe)(leagueId);
  const missing = checked.filter((p) => !p.ok);
  return { ok: missing.length === 0, missing, checked };
}

/** What a participant is told when activation is refused. No file names, no internals. */
export const ACTIVATION_REFUSAL = "Betting isn't available on this server yet: it needs protections that haven't been installed. Nothing was placed or debited.";
