/**
 * The betting draft's fixed board: exactly (participants x 3) offerings, built ONCE when a window's draft opens, from public
 * pricing information only (ratings, schedule, the book's own model). Nothing here reads a result, a reveal marker, a prepared
 * block or a bet, and nothing here uses the league's seed or any hidden draw: the same inputs always give the same board.
 *
 * Shape (owner-approved): the board is divided equally across three tiers of ESTIMATED SUCCESS PROBABILITY, centred on 75%,
 * 50% and 25%: N offerings per tier for N participants, so 3N in all and every participant can take their three.
 *
 * An offering is one selection:
 *  - a single (moneyline / spread / total, one side of one line of one game),
 *  - a season future (only in a season's first window, at most one per tier), or
 *  - a PREDETERMINED PARLAY: two legs in different games, chosen here, counted as ONE selection. Its legs are not offerings of
 *    their own and claiming a parlay never claims, hides or consumes any single on the board. (PROVISIONAL: at most one parlay
 *    per tier, and only when there are at least two participants so that every tier still has a single.)
 *
 * Numbers marked PROVISIONAL are this module's own and pending owner approval.
 */
import { createHash } from "node:crypto";

import type { Window } from "./windows.js";
import { futuresBook, gameBasis, moneyline, roundHalf, spread, teamStrengths, total, type PricingInput } from "./pricing.js";
import { assertParlayAllowed, gameKey, type Leg, type LegRequest } from "./rules.js";
import { offeringKey } from "./draftRules.js";

export const TIERS = [75, 50, 25] as const;
export type Tier = (typeof TIERS)[number];
/** Offerings every participant gets on the board: one selection each per round of the draft. */
export const OFFERINGS_PER_PARTICIPANT = TIERS.length;
/** PROVISIONAL: parlays per tier on the board (only with two or more participants). */
export const PARLAYS_PER_TIER = 1;
/** PROVISIONAL: futures per tier on the board (only with three or more participants, and only in a season's first window). */
export const FUTURES_PER_TIER = 1;

export interface Candidate {
  req: LegRequest;
  /** the one-leg identity, as `offeringKey` makes it */
  key: string;
  /** the game, or null for a future */
  game: string | null;
  /** the market (kind|game), or null for a future */
  market: string | null;
  /** estimated probability the selection wins */
  p: number;
  future: boolean;
  /** the leg as priced, for the parlay rule */
  leg: Pick<Leg, "kind" | "game" | "side" | "team" | "line" | "oddsX100" | "affects" | "text">;
}

export interface Offering {
  /** stable within a draft: `<tier>-<n>`; this is what a participant selects and what an exclusive claim names */
  id: string;
  tier: Tier;
  type: "single" | "parlay" | "future";
  reqs: LegRequest[];
  /** estimated probability this offering succeeds (a parlay: the product of its legs) */
  p: number;
}

const hash = (s: string): number => createHash("sha256").update(s).digest().readUInt32BE(0);

/** Every single selection of the window's games, with its estimated win probability. Pricing is computed once for all of them. */
export function singleCandidates(input: PricingInput, win: Window, kinds: ReadonlySet<string>): Candidate[] {
  const strengths = teamStrengths(input, Object.keys(input.teams));
  const out: Candidate[] = [];
  for (const g of input.schedule) {
    if (g.week < win.firstWeek || g.week > win.lastWeek) continue;
    if (!strengths[g.homeTeam] || !strengths[g.awayTeam]) continue;
    const basis = gameBasis(strengths, g.homeTeam, g.awayTeam);
    const game = gameKey(g.week, g.homeTeam, g.awayTeam);
    const gm = { week: g.week, home: g.homeTeam, away: g.awayTeam };
    const push = (kind: "moneyline" | "spread" | "total", side: "home" | "away" | "over" | "under", p: number, line?: number) => {
      const leg = { kind, game: gm, side, ...(line !== undefined ? { line } : {}), oddsX100: 100, affects: [g.homeTeam, g.awayTeam], text: `${kind} ${side}` };
      out.push({ req: { kind, game, side }, key: offeringKey(leg), game, market: `${kind}|${game}`, p, future: false, leg });
    };
    if (kinds.has("moneyline")) for (const side of ["home", "away"] as const) push("moneyline", side, moneyline(basis, side).win);
    if (kinds.has("spread")) {
      const line = roundHalf(-basis.margin);
      for (const side of ["home", "away"] as const) push("spread", side, spread(basis, line, side).win, line);
    }
    if (kinds.has("total")) {
      const line = roundHalf(basis.total);
      for (const side of ["over", "under"] as const) push("total", side, total(basis, line, side).win, line);
    }
  }
  return out;
}

/** Every season future (division winner and league champion for each team), with its estimated probability. Computed once. */
export function futureCandidates(input: PricingInput): Candidate[] {
  const book = futuresBook(input);
  const out: Candidate[] = [];
  for (const kind of ["division", "champion"] as const) {
    for (const team of Object.keys(input.teams)) {
      const p = (kind === "division" ? book.division : book.champion)[team];
      if (p === undefined) continue;
      const leg = { kind, team, oddsX100: 100, affects: [team], text: `${team} ${kind}` };
      out.push({ req: { kind, team }, key: offeringKey(leg), game: null, market: null, p, future: true, leg });
    }
  }
  return out;
}

const asLeg = (c: Candidate): Leg => c.leg as Leg;

/** A pair of candidates the parlay rule accepts: different games, game legs only. */
function pairable(a: Candidate, b: Candidate): boolean {
  if (a.future || b.future || a.game === b.game) return false;
  try {
    assertParlayAllowed([asLeg(a), asLeg(b)]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds the fixed board. Deterministic in (candidates, participants, seed). Returns exactly `participants x 3` offerings when
 * the window has that many distinct selections to choose from, otherwise as many as there are (never a repeat).
 */
export function buildOfferings(
  candidates: readonly Candidate[],
  participants: number,
  seed: string,
  opts: { parlays: boolean; futures: boolean; /** can EVERY participant take this selection (own-team rules)? Preferred, so no one is left with a board they cannot use. */ takeableByAll?: (c: Candidate) => boolean;
    /**
     * PROPOSED SMALL-FORMAT EXCEPTION (NOT APPROVED; off unless a server sets it): when no parlay exists whose legs EVERY participant may take
     * (the own-team rule makes that impossible on a board where every game involves a seated GM), accept the pair that the MOST participants
     * may take, at least one. `takers` counts the participants who may take every leg of the pair. Nothing about who may take what is weakened:
     * eligibility is still checked for the selecting user at selection.
     */
    smallFormatParlays?: { takers: (cs: readonly Candidate[]) => number };
    /** a selection (or parlay) further than this from its tier is never offered under it; the board is then short */
    maxGap?: number;
    /** selections this close to the tier count as equally close */
    tolerance?: number;
  } = { parlays: true, futures: true },
): Offering[] {
  const n = Math.max(0, Math.floor(participants));
  if (n === 0) return [];
  const tie = (k: string): number => hash(`${seed}|${k}`);
  const strict = (c: Candidate): boolean => (opts.takeableByAll ? opts.takeableByAll(c) : true);
  const singles = candidates.filter((c) => !c.future);
  const maxGap = opts.maxGap ?? 1;
  const tolerance = opts.tolerance ?? 0;
  // a future nobody (or almost nobody) may take is no use on a shared board: futures are offered only where every participant may take them
  const futures = opts.futures ? candidates.filter((c) => c.future && strict(c)) : [];
  const usedKeys = new Set<string>();
  const usedGames = new Set<string>();
  const out: Offering[] = [];
  for (const tier of TIERS) {
    const target = tier / 100;
    const mine: Offering[] = [];
    const idOf = (): string => `${tier}-${mine.length + 1}`;
    const off = (p: number): number => Math.max(0, Math.abs(p - target) - tolerance);
    const closest = <T extends { p: number }>(pool: readonly T[], keyOf: (x: T) => string): T[] => [...pool].sort((a, b) => off(a.p) - off(b.p) || tie(keyOf(a)) - tie(keyOf(b)));

    // a predetermined parlay: the pair of different-game legs whose product is nearest the tier
    if (opts.parlays && n >= 2) {
      for (let k = 0; k < PARLAYS_PER_TIER && mine.length < n; k++) {
        const pool = singles.filter((c) => strict(c) && !usedKeys.has(c.key) && !(c.game && usedGames.has(c.game)));
        // a leg at or below the target can never be half of a parlay at the target, so it is not searched (every other pair is)
        const near = closest(pool.filter((c) => c.p > target && c.p < 0.97), (c) => c.key);
        let best: { a: Candidate; b: Candidate; gap: number } | null = null;
        for (let i = 0; i < near.length; i++) {
          for (let j = i + 1; j < near.length; j++) {
            const a = near[i]!;
            const b = near[j]!;
            if (!pairable(a, b)) continue;
            if (Math.abs(a.p * b.p - target) > maxGap) continue;
            const gap = off(a.p * b.p);
            if (!best || gap < best.gap - 1e-9 || (Math.abs(gap - best.gap) <= 1e-9 && tie(`${a.key}+${b.key}`) < tie(`${best.a.key}+${best.b.key}`))) best = { a, b, gap };
          }
        }
        let note = best;
        if (!note && opts.smallFormatParlays) {
          const takers = opts.smallFormatParlays.takers;
          const loose = closest(singles.filter((c) => !usedKeys.has(c.key) && !(c.game && usedGames.has(c.game)) && c.p > target && c.p < 0.97), (c) => c.key);
          let fb: { a: Candidate; b: Candidate; gap: number; t: number } | null = null;
          for (let i = 0; i < loose.length; i++) {
            for (let j = i + 1; j < loose.length; j++) {
              const a = loose[i]!;
              const b = loose[j]!;
              if (!pairable(a, b)) continue;
              const t = takers([a, b]);
              if (t < 1) continue;
              if (Math.abs(a.p * b.p - target) > maxGap) continue;
              const gap = off(a.p * b.p);
              if (!fb || t > fb.t || (t === fb.t && gap < fb.gap - 1e-9)) fb = { a, b, gap, t };
            }
          }
          if (fb) note = fb;
        }
        if (!note) break;
        const best2 = note;
        for (const c of [best2.a, best2.b]) {
          usedKeys.add(c.key);
          if (c.game) usedGames.add(c.game);
        }
        mine.push({ id: idOf(), tier, type: "parlay", reqs: [best2.a.req, best2.b.req], p: best2.a.p * best2.b.p });
      }
    }

    // at most one future per tier, and only with three or more participants (so a small board is not all parlays and futures);
    // then singles on games nothing else on the board uses (then any unused selection)
    const futs = n >= 3 ? closest(futures.filter((c) => !usedKeys.has(c.key) && Math.abs(c.p - target) <= 0.1), (c) => c.key) : [];
    for (const c of futs.slice(0, FUTURES_PER_TIER)) {
      if (mine.length >= n) break;
      usedKeys.add(c.key);
      mine.push({ id: idOf(), tier, type: "future", reqs: [c.req], p: c.p });
    }
    // singles, most to least preferred: takeable by everyone on a fresh game, takeable by everyone, any on a fresh game, any
    for (const pass of [0, 1, 2, 3]) {
      const everyone = pass < 2;
      const fresh = pass % 2 === 0;
      for (const c of closest(singles.filter((x) => Math.abs(x.p - target) <= maxGap && !usedKeys.has(x.key) && (!everyone || strict(x)) && (!fresh || !(x.game && usedGames.has(x.game)))), (x) => x.key)) {
        if (mine.length >= n) break;
        if (usedKeys.has(c.key)) continue;
        if (fresh && c.game && usedGames.has(c.game)) continue; // one side per game while there are fresh games to spread over
        usedKeys.add(c.key);
        if (c.game) usedGames.add(c.game);
        mine.push({ id: idOf(), tier, type: "single", reqs: [c.req], p: c.p });
      }
    }
    out.push(...mine);
  }
  return out;
}

/** Display names for the tiers. */
export const TIER_LABEL: Record<Tier, string> = { 75: "Likely (about 3 in 4)", 50: "Toss-up (about 1 in 2)", 25: "Long shot (about 1 in 4)" };
