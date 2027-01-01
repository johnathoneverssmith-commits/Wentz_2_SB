/**
 * AI fantasy managers.
 *
 * They are not NFL GMs: they share no state with `aiGms`, `aiStrategy` or the engine, and nothing they
 * decide can reach a simulation. They see the world only through `PublicPlayer`, a struct built by
 * `publicPlayerOf` from fields any human participant can read in the franchise UI:
 *
 *   id, name, position, age, current NFL team, `overall`, and last seasons' COMPLETED career totals.
 *
 * NOT in it, so structurally unreachable here: `potential`, a prospect's `trueOverall`, `attributes`,
 * `season_stats` or the `statLedger` (this season's, possibly unrevealed, results), `injury_status`
 * beyond what a `LockSnapshot` publishes at the checkpoint, game seeds, plans, the league's secret
 * salts and every future statistic. Randomness is derived only from public identifiers
 * (`hashSeed(league|season|manager|pick|player)`), never from the draft order's private seed.
 * `test/fantasy-ai-boundary.test.ts` mutates every hidden field and asserts the decisions do not move.
 */
import { SCORING, type FantasyStatLine } from "./scoring.js";
import {
  FANTASY_POSITIONS,
  MAX_AT,
  MIN_AT,
  hashSeed,
  pickIsLegal,
  rng,
  type FantasyPos,
  type PosCounts,
} from "./rules.js";

export interface PublicPlayer {
  id: string;
  name: string;
  position: FantasyPos;
  age: number;
  team: string;
  /** the visible overall rating (0-99) */
  overall: number;
  /** supported-category points per game over COMPLETED career seasons, or null with too few games */
  careerPpg: number | null;
}

/** Only these fields of the league's player are ever copied. Everything else stays out of reach. */
export function publicPlayerOf(p: {
  id: string;
  name: string;
  position: string;
  age: number;
  nfl_team: string;
  overall: number;
  career?: (FantasyStatLine & { gamesPlayed?: number }) | undefined;
}): PublicPlayer | null {
  if (!FANTASY_POSITIONS.includes(p.position as FantasyPos)) return null;
  let ppg: number | null = null;
  const c = p.career;
  if (c && (c.gamesPlayed ?? 0) >= 8) {
    let h = 0;
    for (const cat of SCORING) h += (c[cat.key] ?? 0) * cat.hundredthsPerUnit;
    ppg = h / 100 / c.gamesPlayed!;
  }
  return { id: p.id, name: p.name, position: p.position as FantasyPos, age: p.age, team: p.nfl_team, overall: p.overall, careerPpg: ppg };
}

// Projected points per game from a visible rating: a coarse, public, position-aware proxy.
const PROJ: Record<FantasyPos, { base: number; slope: number }> = {
  QB: { base: 17.5, slope: 0.5 },
  RB: { base: 9.5, slope: 0.36 },
  WR: { base: 9, slope: 0.34 },
  TE: { base: 6.5, slope: 0.26 },
};

/** Projected points per game: the rating proxy, pulled toward what the player has actually done over completed seasons. */
export function projection(p: PublicPlayer): number {
  const { base, slope } = PROJ[p.position];
  const fromRating = base + slope * (p.overall - 70);
  return p.careerPpg === null ? fromRating : 0.6 * fromRating + 0.4 * p.careerPpg;
}

/** Players ranked as the "replacement level" at each position: roughly the first one nobody starts. */
const REPLACEMENT_RANK: Record<FantasyPos, number> = { QB: 14, RB: 28, WR: 34, TE: 14 };

export function replacementLevels(pool: readonly PublicPlayer[]): Record<FantasyPos, number> {
  const out = { QB: 0, RB: 0, WR: 0, TE: 0 } as Record<FantasyPos, number>;
  for (const pos of FANTASY_POSITIONS) {
    const sorted = pool.filter((p) => p.position === pos).map(projection).sort((a, b) => b - a);
    out[pos] = sorted[Math.min(REPLACEMENT_RANK[pos], sorted.length) - 1] ?? 0;
  }
  return out;
}

export interface ManagerStyle {
  key: string;
  name: string;
  blurb: string;
  /** multiplies value over replacement, per position */
  posBias: Record<FantasyPos, number>;
  /** points per year of age younger than 27 (negative favours veterans) */
  youth: number;
  /** size of the seeded wobble, in points per game */
  noise: number;
}

const bias = (QB: number, RB: number, WR: number, TE: number): Record<FantasyPos, number> => ({ QB, RB, WR, TE });

/** Nine distinct managers, so a one-human league fills every other slot with a different one. */
export const AI_MANAGERS: readonly ManagerStyle[] = [
  { key: "mgr-1", name: "Marlowe Quinn", blurb: "Balanced: best value on the board.", posBias: bias(1, 1, 1, 1), youth: 0, noise: 0.6 },
  { key: "mgr-2", name: "Dutch Okafor", blurb: "Running back first, always.", posBias: bias(0.85, 1.25, 0.95, 0.9), youth: 0, noise: 0.8 },
  { key: "mgr-3", name: "Priya Vance", blurb: "Takes the quarterback early.", posBias: bias(1.3, 0.95, 0.95, 0.9), youth: 0, noise: 0.7 },
  { key: "mgr-4", name: "Lars Whitfield", blurb: "Receivers win weeks.", posBias: bias(0.9, 0.9, 1.25, 1), youth: 0, noise: 0.8 },
  { key: "mgr-5", name: "Ximena Cole", blurb: "Chases youth and upside.", posBias: bias(1, 1, 1, 1), youth: 0.35, noise: 1.0 },
  { key: "mgr-6", name: "Gus Abernathy", blurb: "Trusts proven veterans.", posBias: bias(1, 1, 1, 1), youth: -0.3, noise: 0.5 },
  { key: "mgr-7", name: "Noor Delacroix", blurb: "Pays up for a tight end.", posBias: bias(0.95, 0.95, 0.95, 1.4), youth: 0, noise: 0.8 },
  { key: "mgr-8", name: "Tobias Reyes", blurb: "Zero-RB: wide receivers early.", posBias: bias(1, 0.8, 1.3, 1), youth: 0.1, noise: 0.9 },
  { key: "mgr-9", name: "Imani Sorensen", blurb: "Steady, low-variance picks.", posBias: bias(1, 1, 1, 1), youth: -0.1, noise: 0.3 },
];

export const NEUTRAL_STYLE: ManagerStyle = {
  key: "auto",
  name: "Autopick",
  blurb: "Best available, no preferences.",
  posBias: bias(1, 1, 1, 1),
  youth: 0,
  noise: 0,
};

export function managerByKey(key: string | null | undefined): ManagerStyle {
  return AI_MANAGERS.find((m) => m.key === key) ?? NEUTRAL_STYLE;
}

export interface DraftContext {
  /** public identifiers only: league id, season, and which pick this is */
  leagueId: string;
  season: number;
  pickNo: number;
}

/** A manager's score for one candidate; higher is picked first. */
export function draftScore(
  p: PublicPlayer,
  style: ManagerStyle,
  repl: Record<FantasyPos, number>,
  counts: PosCounts,
  ctx: DraftContext,
): number {
  const vor = Math.max(0, projection(p) - repl[p.position]) + 0.1 * projection(p);
  let s = vor * style.posBias[p.position] + style.youth * (27 - p.age);
  // need: a position still short of its minimum is worth more; a second QB/TE before the lineup is full is worth less
  if (counts[p.position] < MIN_AT[p.position]) s *= 1.12;
  else if ((p.position === "QB" || p.position === "TE") && counts[p.position] >= MIN_AT[p.position]) s *= 0.55;
  else if (counts[p.position] >= MAX_AT[p.position] - 1) s *= 0.7;
  if (style.noise > 0) s += (rng(hashSeed(`${ctx.leagueId}|${ctx.season}|${style.key}|${ctx.pickNo}|${p.id}`))() - 0.5) * 2 * style.noise;
  return s;
}

/**
 * The best legal player for a manager. Legality is the SAME check the server applies to a human pick
 * (`pickIsLegal`); the store re-validates before writing, so this function can never make an illegal one stick.
 */
export function chooseDraftPick(
  available: readonly PublicPlayer[],
  style: ManagerStyle,
  counts: PosCounts,
  picksHeld: number,
  ctx: DraftContext,
  repl: Record<FantasyPos, number>,
): PublicPlayer | null {
  let best: { p: PublicPlayer; s: number } | null = null;
  for (const p of available) {
    if (!pickIsLegal(counts, picksHeld, p.position).ok) continue;
    const s = draftScore(p, style, repl, counts, ctx);
    if (!best || s > best.s || (s === best.s && p.id < best.p.id)) best = { p, s };
  }
  return best?.p ?? null;
}
