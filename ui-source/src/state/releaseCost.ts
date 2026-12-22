/**
 * The cost of releasing a player, on its own so the trade valuation (`sim/MockSimulationService.ts`) and the roster rules
 * (`seed.ts`) share one function without importing each other.
 */
import type { LeagueState, Player } from "@/domain";

import { averageHit, remainingBonus, scheduleOf } from "./contractStructure.ts";

/**
 * What releasing a player costs against this year's cap.
 *
 * The lesser of twenty percent of the annual value for each year left, or
 * eighty percent of one year. The cap stops a long deal from being ruinous to
 * escape while still making it expensive — releasing somebody in year one of
 * five should hurt, but not more than paying him.
 */
export function releasePenalty(p: Player): number {
  return releaseCharge(p).now;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * What a release puts on the books, split by league year: `now` lands on this year's cap, `later[k]` on the cap `k + 1`
 * years ahead (the obligation that outlives the season, see `deadLater` on a team's cap).
 *
 * THE RULE (one function; every release path charges through `chargeRelease`):
 *  1. The old price (the lesser of 22%-a-year-left or 75% of one year, or the unamortized bonus if higher) is
 *     charged this year, as it always was.
 *  2. On top, the *unpaid guarantee beyond that bonus* stays on the books: `contract.guaranteed` less what years already
 *     played have paid down (`expireContracts` pays guaranteed money first), less the bonus the price above already
 *     accelerates (so a guarantee that is bonus, or was converted by a restructure, is never charged twice), and never
 *     more than the deal had left to pay. It is spread over the remaining years in proportion to the cap hits it replaces.
 */
export interface ReleaseCharge {
  now: number;
  later: number[];
}

export function releaseCharge(p: Player): ReleaseCharge {
  const c = p.contract;
  if (!c) return { now: 0, later: [] };
  const base = releaseBase(p);
  const bonus = scheduleOf(c) !== null ? remainingBonus(c) : (c.prorated_per_year ?? 0) * c.years_remaining;
  const hits = c.cap_hit_by_year.slice(0, Math.max(1, c.years_remaining));
  const left = hits.reduce((a, b) => a + b, 0);
  // the guarantee that is not already inside the accelerated price
  const extra = left > 0 ? Math.min(Math.max(0, (c.guaranteed ?? 0) - Math.max(bonus, 0) - Math.max(0, base - bonus)), left) : 0;
  if (extra <= 0) return { now: base, later: [] };
  const share = (i: number): number => r1((extra * (hits[i] ?? 0)) / left);
  const later = hits.slice(1).map((_h, i) => share(i + 1));
  return { now: r1(base + (extra - later.reduce((a, b) => a + b, 0))), later };
}

/**
 * What demoting a player to the practice squad puts on the books. THE DEMOTION RULE: the squad deal replaces the old
 * contract, so whatever the old one still owed is charged now, exactly as releasing it would (`releaseCharge`, through
 * `chargeRelease`). A deal with no guarantee and no unamortized bonus owed nothing and still goes to the squad for
 * free. The squad deal itself is unguaranteed; promotion does not bring the old guarantee back.
 */
export function demotionCharge(p: Player): ReleaseCharge {
  const c = p.contract;
  if (!c) return { now: 0, later: [] };
  const bonus = scheduleOf(c) !== null ? remainingBonus(c) : (c.prorated_per_year ?? 0) * c.years_remaining;
  if ((c.guaranteed ?? 0) <= 0 && bonus <= 0) return { now: 0, later: [] };
  return releaseCharge(p);
}

/** Everything a release leaves owing, this year and after. */
export function releaseObligation(p: Player): number {
  const ch = releaseCharge(p);
  return r1(ch.now + ch.later.reduce((a, b) => a + b, 0));
}

/** Charge a release's dead money to a team: this year onto `cap.dead`, the rest onto `cap.deadLater`. The one place it happens. */
export function chargeRelease(team: { cap: { dead: number; deadLater?: number[] } } | undefined, ch: ReleaseCharge): void {
  if (!team) return;
  team.cap.dead = r1((team.cap.dead ?? 0) + ch.now);
  if (!ch.later.some((x) => x > 0)) return;
  const l = (team.cap.deadLater ??= []);
  ch.later.forEach((x, i) => {
    l[i] = r1((l[i] ?? 0) + x);
  });
}

/** Dead money already owed to a team for next league year, for commitment sums. */
export function deadNextYearFor(state: LeagueState, teamCode: string): number {
  return state.teams[teamCode]?.cap.deadLater?.[0] ?? 0;
}

/**
 * What a team's dead money owes in each league year from this one: index 0 is `cap.dead` (this year), index k the
 * `deadLater` slot that lands k years ahead. Every multi-year commitment sum adds this row, so a later-year cap check
 * cannot ignore an obligation a release (or a demotion) already booked.
 */
export function deadBySeason(state: LeagueState, teamCode: string): number[] {
  const c = state.teams[teamCode]?.cap;
  return c ? [c.dead ?? 0, ...(c.deadLater ?? [])] : [];
}

function releaseBase(p: Player): number {
  const c = p.contract;
  if (!c) return 0;
  // A deal with a persisted schedule is priced off its *average* hit and its unamortized
  // bonus: its first year no longer says what the whole deal is worth, and a backloaded
  // year one must not double as a cheap way out of the expensive years (contractStructure.ts).
  const structured = scheduleOf(c) !== null;
  const annual = structured ? averageHit(c) : (c.cap_hit_by_year[0] ?? 0);
  // Free Agency + Contracts optimization pass (contracts.release_penalty).
  const byYears = annual * 0.22 * c.years_remaining;
  const capped = annual * 0.75;
  const base = Math.min(byYears, capped);
  // exploit audit (contracts §3, "restructure then release"): a restructure
  // converts base salary into bonus money prorated across the *later* years
  // (`prorated_per_year`) — this formula otherwise only looks at this year's
  // (now-shrunk) hit, so restructuring a contract down and releasing him
  // right after made the deferred money vanish instead of ever coming due.
  // `extendContract` already carries this money forward through an
  // extension; releasing has to accelerate the same remaining amount onto
  // the cap now, the way a real signing bonus's unamortized proration does.
  // with a persisted split the split is the whole truth about unamortized bonus (it already holds any restructure
  // money, and `prorated_per_year` x years left can overshoot it after a shortening extension)
  const acceleratedProration = structured ? remainingBonus(c) : (c.prorated_per_year ?? 0) * c.years_remaining;
  return Math.round(Math.max(base, acceleratedProration) * 10) / 10;
}

/**
 * What a set of releases leaves owing, rounded to $0.1M: `now` is this year's dead money, `later` the guaranteed money
 * that outlives the season. Read on the players as they stand BEFORE the cuts (the staff's plan), it is exactly what
 * committing them charges (`chargeRelease`), so an approval dialog can name the cost it is about to book.
 */
export function releaseTotals(players: readonly Player[]): { now: number; later: number } {
  let now = 0;
  let later = 0;
  for (const p of players) {
    const c = releaseCharge(p);
    now += c.now;
    later += c.later.reduce((a, b) => a + b, 0);
  }
  return { now: r1(now), later: r1(later) };
}
