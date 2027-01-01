/**
 * Prices from the book's replays (`bookSim.ts`). Pure: the same samples always give the same lines and odds.
 *
 * A chance is the share of replays the selection won, with half a count added to each side so nothing is ever priced at 0 or 1.
 * Spread and total lines are half points only, so no bet of the simulating book can push, and each market has several lines,
 * set at the chances the board's tiers need. A moneyline tie (returned at settlement) is left out of its chance.
 */
import { BETTING_CONFIG, MAX_ODDS_X100, MIN_ODDS_X100 } from "./config.js";
import type { Candidate } from "./offerings.js";
import { offeringKey } from "./draftRules.js";
import { parseGameKey, type LegKind, type Side } from "./rules.js";

/** `week:HOME:AWAY` to the replayed scores, flat: home, away, home, away, ... */
export type BookScores = Record<string, number[]>;

const margins = (flat: readonly number[]): number[] => Array.from({ length: flat.length / 2 }, (_, i) => flat[2 * i]! - flat[2 * i + 1]!);
const totals = (flat: readonly number[]): number[] => Array.from({ length: flat.length / 2 }, (_, i) => flat[2 * i]! + flat[2 * i + 1]!);
const share = (won: number, of: number): number => (won + 0.5) / (of + 1);

/** The normal distribution function (Abramowitz and Stegun 26.2.17). */
function normalCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const tail = 0.3989423 * Math.exp((-x * x) / 2) * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - tail : tail;
}

/**
 * Half the share of replays the side won, half what a normal curve through the same margins gives it: the curve uses every
 * replay's margin, not only who won, so the blend has less sampling noise (measured: docs/POINTS_BETTING.md). Spreads and totals
 * keep the plain share, because real margins bunch on 3 and 7 and a curve smooths that away.
 */
export function moneylineChance(flat: readonly number[], side: "home" | "away"): number {
  const m = margins(flat);
  const homeWins = m.filter((x) => x > 0).length;
  const counted = share(homeWins, homeWins + m.filter((x) => x < 0).length);
  const mean = m.reduce((a, x) => a + x, 0) / m.length;
  const sd = Math.max(1, Math.sqrt(m.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, m.length - 1)));
  // a margin of 0 is a tie (returned), so each side starts half a point away from it
  const above = normalCdf((mean - 0.5) / sd);
  const below = normalCdf((-mean - 0.5) / sd);
  const home = (counted + above / (above + below)) / 2;
  return side === "home" ? home : 1 - home;
}

/** Whether a game's moneyline is offered at all (both sides or neither). */
export function moneylineListed(flat: readonly number[]): boolean {
  const [low, high] = BETTING_CONFIG.book.moneylineRange;
  const p = moneylineChance(flat, "home");
  return p >= low && p <= high;
}

/** `line` is the home team's number, a half point: home covers when margin + line > 0. */
export function spreadChance(flat: readonly number[], line: number, side: "home" | "away"): number {
  const m = margins(flat);
  const home = share(m.filter((x) => x + line > 0).length, m.length);
  return side === "home" ? home : 1 - home;
}

export function totalChance(flat: readonly number[], line: number, side: "over" | "under"): number {
  const t = totals(flat);
  const over = share(t.filter((x) => x > line).length, t.length);
  return side === "over" ? over : 1 - over;
}

/** The half point `k` whose share of values above it is nearest `target`. */
function cut(values: readonly number[], target: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const at = sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((1 - target) * sorted.length)))]!;
  const above = (k: number) => sorted.filter((x) => x > k).length / sorted.length;
  return Math.abs(above(at - 0.5) - target) <= Math.abs(above(at + 0.5) - target) ? at - 0.5 : at + 0.5;
}

const unique = (xs: number[]): number[] => [...new Set(xs)];
/** The lines the book lists for a game's spread (home's number) and total. */
export const spreadLines = (flat: readonly number[]): number[] => unique(BETTING_CONFIG.book.lineTargets.map((t) => -cut(margins(flat), t)));
export const totalLines = (flat: readonly number[]): number[] => unique(BETTING_CONFIG.book.lineTargets.map((t) => cut(totals(flat), t)));
/** The line quoted when a request names none: the even one. */
export const mainSpreadLine = (flat: readonly number[]): number => -cut(margins(flat), 0.5);
export const mainTotalLine = (flat: readonly number[]): number => cut(totals(flat), 0.5);

export function bookOddsX100(p: number, hold: number = BETTING_CONFIG.book.hold): number {
  return Math.min(MAX_ODDS_X100, Math.max(MIN_ODDS_X100, Math.round((100 * (1 - hold)) / Math.max(p, 1e-6))));
}

/** Every selection the book lists, as the board builder takes them. */
export function bookCandidates(scores: BookScores, kinds: ReadonlySet<string>): Candidate[] {
  const out: Candidate[] = [];
  for (const [game, flat] of Object.entries(scores)) {
    const g = parseGameKey(game);
    if (!g) continue;
    const push = (kind: LegKind, side: Side, p: number, line?: number) => {
      const leg = { kind, game: g, side, ...(line !== undefined ? { line } : {}), oddsX100: 100, affects: [g.home, g.away], text: `${kind} ${side}` };
      out.push({ req: { kind, game, side, ...(line !== undefined ? { line } : {}) }, key: offeringKey(leg), game, market: `${kind}|${game}`, p, future: false, leg });
    };
    if (kinds.has("moneyline") && moneylineListed(flat)) for (const side of ["home", "away"] as const) push("moneyline", side, moneylineChance(flat, side));
    if (kinds.has("spread")) for (const line of spreadLines(flat)) for (const side of ["home", "away"] as const) push("spread", side, spreadChance(flat, line, side), line);
    if (kinds.has("total")) for (const line of totalLines(flat)) for (const side of ["over", "under"] as const) push("total", side, totalChance(flat, line, side), line);
  }
  return out;
}
