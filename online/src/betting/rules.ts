/**
 * What a bet is, who may place it, what it depends on, and how it settles. Pure: no database, no clock.
 */
import { MAX_PARLAY_LEGS, MAX_PAYOUT, MIN_PARLAY_LEGS } from "./config.js";

export type LegKind = "moneyline" | "spread" | "total" | "division" | "champion";
export type Side = "home" | "away" | "over" | "under";
export const GAME_KINDS: readonly LegKind[] = ["moneyline", "spread", "total"];

/** What a participant asks for. The server fills in the odds; a line may only be named where the book lists it. */
export interface LegRequest {
  kind: LegKind;
  /** `week:home:away`, as listed in the markets */
  game?: string;
  side?: Side;
  /** futures: the team backed */
  team?: string;
  /** spread (home's number) or total, when the book lists more than one line for the market */
  line?: number;
}

/** A leg as quoted, and as stored forever once accepted. */
export interface Leg {
  kind: LegKind;
  game?: { week: number; home: string; away: string };
  side?: Side;
  team?: string;
  /** spread: home's number. total: the over/under number. */
  line?: number;
  oddsX100: number;
  /** every NFL team this leg's settlement depends on */
  affects: string[];
  text: string;
}

export type LegResult = "won" | "lost" | "push" | "void";

export const gameKey = (week: number, home: string, away: string): string => `${week}:${home}:${away}`;
export function parseGameKey(k: unknown): { week: number; home: string; away: string } | null {
  if (typeof k !== "string") return null;
  const m = /^(\d{1,2}):([A-Z]{2,4}):([A-Z]{2,4})$/.exec(k);
  return m ? { week: Number(m[1]), home: m[2]!, away: m[3]! } : null;
}

export interface TeamMap {
  [code: string]: { conference: string; division: string };
}

const divisionOf = (t: TeamMap, code: string): string[] =>
  Object.keys(t).filter((c) => t[c]!.conference === t[code]!.conference && t[c]!.division === t[code]!.division);

/** The explicit set of NFL teams a leg's outcome depends on. */
export function affectedTeams(kind: LegKind, teams: TeamMap, game?: { home: string; away: string }, team?: string): string[] {
  if (GAME_KINDS.includes(kind)) return game ? [game.home, game.away] : [];
  if (!team || !teams[team]) return [];
  // a division race and a title run both depend on the backed team and everyone in its division
  return divisionOf(teams, team);
}

export interface EligibilityContext {
  /** the participant's own NFL team now (null: none) */
  ownTeam: string | null;
  /** teams this participant may not newly bet on this season (event purchases) */
  excluded: ReadonlyMap<string, string>;
  teams: TeamMap;
}

export class Refusal extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/**
 * Throws a `Refusal` saying why, or returns. Applies to every leg of a parlay, and to futures.
 *
 * Own team: back it to win, never bet against it. So: its moneyline on its own side, its division title, its
 * league title. Never a spread or total on its games (they can win while it loses or only because it wins by
 * little), never its opponent, never a rival's division title, never another team's league title (exactly one
 * team wins it, so that is a bet that this one does not).
 */
export function assertLegAllowed(leg: Leg, ctx: EligibilityContext): void {
  const own = ctx.ownTeam;
  if (own) {
    if (GAME_KINDS.includes(leg.kind) && leg.game && (leg.game.home === own || leg.game.away === own)) {
      const ownSide: Side = leg.game.home === own ? "home" : "away";
      if (leg.kind !== "moneyline") {
        throw new Refusal(`You can't bet a ${leg.kind} on ${own}'s games: those pay on margins or scores, not only on ${own} winning.`, "own_team");
      }
      if (leg.side !== ownSide) throw new Refusal(`You can't bet against ${own}.`, "own_team");
    } else if (leg.kind === "division" && leg.team !== own) {
      if (divisionOf(ctx.teams, own).includes(leg.team!)) throw new Refusal(`${leg.team} is in ${own}'s division: backing it to win the division is a bet against ${own}.`, "own_team");
    } else if (leg.kind === "champion" && leg.team !== own) {
      throw new Refusal(`Only one team wins the title, so backing ${leg.team} is a bet against ${own}. You can back ${own}.`, "own_team");
    }
  }
  for (const t of leg.affects) {
    const why = ctx.excluded.get(t);
    if (why) throw new Refusal(`You can't bet on anything that depends on ${t} this season, because you ${why} ${t}.`, "event_purchase");
  }
}

/**
 * A parlay multiplies prices, which is only honest for independent events. Supported: 2-6 single-game legs (moneyline,
 * spread or total) in DIFFERENT games. Two legs on one game are the textbook correlated pair (a favourite's moneyline
 * and its spread, a favourite and the over) and are refused rather than priced as if independent. Futures are
 * refused: a division or title price is built from the same games the legs are on.
 */
export function assertParlayAllowed(legs: readonly Leg[]): void {
  if (legs.length < MIN_PARLAY_LEGS || legs.length > MAX_PARLAY_LEGS) {
    throw new Refusal(`A parlay has ${MIN_PARLAY_LEGS} to ${MAX_PARLAY_LEGS} legs.`, "parlay_size");
  }
  const seen = new Set<string>();
  for (const l of legs) {
    if (!GAME_KINDS.includes(l.kind) || !l.game) throw new Refusal("Futures can't be combined into a parlay: they depend on the same games.", "parlay_futures");
    const k = gameKey(l.game.week, l.game.home, l.game.away);
    if (seen.has(k)) throw new Refusal("Two legs on the same game are correlated, so that parlay isn't offered. Use one leg per game.", "parlay_correlated");
    seen.add(k);
  }
}

export interface Terms {
  stake: number;
  legs: Leg[];
  /** combined decimal odds x100, after any push/void legs are removed at settlement, not here */
  oddsX100: number;
  /** total return if it wins, stake included, after the payout cap */
  totalReturn: number;
  netProfit: number;
  capped: boolean;
}

export function combinedOddsX100(legs: readonly { oddsX100: number }[]): number {
  return legs.reduce((acc, l) => Math.floor((acc * l.oddsX100) / 100), 100);
}

export function priced(stake: number, legs: Leg[]): Terms {
  const oddsX100 = combinedOddsX100(legs);
  const uncapped = Math.floor((stake * oddsX100) / 100);
  const totalReturn = Math.min(uncapped, MAX_PAYOUT);
  return { stake, legs, oddsX100, totalReturn, netProfit: totalReturn - stake, capped: uncapped > MAX_PAYOUT };
}

export type Outcome =
  | { status: "won" | "lost" | "push" | "void"; totalReturn: number; legs: LegResult[] };

/** A finished game, as the settlement reads it. */
export interface FinalScore {
  homeScore: number;
  awayScore: number;
  /** a canceled game voids every leg on it */
  canceled?: boolean;
}

export function settleGameLeg(leg: Leg, f: FinalScore): LegResult {
  if (f.canceled) return "void";
  const margin = f.homeScore - f.awayScore;
  if (leg.kind === "moneyline") {
    if (margin === 0) return "push";
    return (margin > 0) === (leg.side === "home") ? "won" : "lost";
  }
  if (leg.kind === "spread") {
    const adj = margin + leg.line!;
    if (adj === 0) return "push";
    return (adj > 0) === (leg.side === "home") ? "won" : "lost";
  }
  const sum = f.homeScore + f.awayScore;
  if (sum === leg.line) return "push";
  return (sum > leg.line!) === (leg.side === "over") ? "won" : "lost";
}

/**
 * Parlay and single settlement from per-leg results. A push or void leg drops out at odds 1.00; all out refunds the stake;
 * any loss loses it. The payout cap applies to the final figure exactly as it did when quoted.
 */
export function settleFromLegs(stake: number, legs: readonly Leg[], results: readonly LegResult[]): Outcome {
  if (results.includes("lost")) return { status: "lost", totalReturn: 0, legs: [...results] };
  const live = legs.filter((_, i) => results[i] === "won");
  if (live.length === 0) {
    const allVoid = results.every((r) => r === "void");
    return { status: allVoid ? "void" : "push", totalReturn: stake, legs: [...results] };
  }
  const total = Math.min(Math.floor((stake * combinedOddsX100(live)) / 100), MAX_PAYOUT);
  return { status: "won", totalReturn: total, legs: [...results] };
}
