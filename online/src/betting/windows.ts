/**
 * Which markets are open, as a pure function of the saved league's STAGE and schedule. Never of whether a block has
 * been prepared, cached, played, or of any result.
 *
 * A market is open for the next block of weeks to be simulated, and only until the checkpoint that simulates it. The
 * checkpoints are the ones that already exist (`phases.ts`): advancing out of the preseason opens the first block
 * (and takes the season's futures with it), the regular-season checkpoints after weeks 4 and 13, the deadline.
 */
import type { LeagueState } from "@/domain";
import { seasonShape } from "@/state/leagueFormat.ts";
import { segmentEndsFor } from "@/state/seasonSegments.ts";

export interface Window {
  /** `<season>:reg:w<firstWeek>`: the same key the checkpoint writes into `betting_market_locks` */
  lockKey: string;
  firstWeek: number;
  lastWeek: number;
  /** season-long futures are sold only while the season's first block is still unsimulated */
  futures: boolean;
  /** the control that closes it, in the game's own words */
  closesAt: string;
}

const PRE_SEASON = new Set(["preseason", "leagueDevelopments"]);
const DEADLINE = new Set(["tradeDeadline", "tradeDeadlineSummary", "midseasonFreeAgency", "midseasonFreeAgencySummary", "midseasonDepthChart"]);

export const lockKeyFor = (season: number, firstWeek: number): string => `${season}:reg:w${firstWeek}`;
export const futuresLockKey = (season: number): string => `${season}:futures`;

export function windowOf(s: LeagueState): Window | null {
  const shape = seasonShape(s);
  const seg = s.seasonSegments;
  const mk = (first: number, last: number, futures: boolean, closesAt: string): Window | null =>
    first > last ? null : { lockKey: lockKeyFor(s.season, first), firstWeek: first, lastWeek: last, futures, closesAt };
  // the first window sells the FIRST block only: in a segmented format that is weeks 1 to the first block end (the segment plan is not
  // written into the document until the regular season starts, so it is read from the format, not from `seasonSegments`)
  if (PRE_SEASON.has(s.stage)) return mk(1, segmentEndsFor(shape)?.[0] ?? seg?.ends[0] ?? shape.deadlineWeek, true, "Advance to Regular Season");
  if (s.stage === "regularSeason" || DEADLINE.has(s.stage)) {
    if (seg) {
      const next = seg.index + 1;
      if (next >= seg.ends.length) return null;
      const atDeadline = seg.ends[seg.index] === shape.deadlineWeek;
      return mk(seg.ends[seg.index]! + 1, seg.ends[next]!, false, atDeadline ? "Advance to Regular Season (after the trade deadline)" : "the next regular-season checkpoint");
    }
    // a league that is not segmented: the first half is one block, the second opens after the deadline
    if (DEADLINE.has(s.stage) || !s.tradeDeadline) {
      return mk(shape.deadlineWeek + 1, shape.regularSeasonWeeks, false, "Advance to Regular Season (after the trade deadline)");
    }
  }
  return null;
}

/**
 * How many betting windows a season has and which one is open now (1-based), from the FORMAT: the regular season is four blocks
 * (4 windows) when the format has 18 weeks and a week-9 deadline (the NFL, and humans-only leagues of 4 or 10 teams), and two
 * blocks (2 windows) otherwise. `index` is null when no window is open. Allowance installments follow this.
 */
export function windowPlan(s: LeagueState): { count: number; index: number | null } {
  const count = segmentEndsFor(seasonShape(s))?.length ?? 2;
  const win = windowOf(s);
  if (!win) return { count, index: null };
  const seg = s.seasonSegments;
  if (PRE_SEASON.has(s.stage)) return { count, index: 1 };
  return { count, index: seg ? seg.index + 2 : 2 };
}

/** The allowance for window `i` of `n` out of a seasonal total S: floor(S*i/n) - floor(S*(i-1)/n). Sums to exactly S. */
export const installment = (total: number, i: number, n: number): number => Math.floor((total * i) / n) - Math.floor((total * (i - 1)) / n);

/** The season is before its playoffs: preseason, the regular season and the trade-deadline stages. */
export const isBeforePlayoffs = (stage: string): boolean => PRE_SEASON.has(stage) || DEADLINE.has(stage) || stage === "regularSeason";

export interface BlockFunds {
  /** 1-based block (and the window that sells it) */
  block: number;
  weeks: [number, number];
  /** what the league does that settles bets on this block, in the game's words */
  settlesWhen: string;
  /** the first window whose turns can be staked from these proceeds (null: none left this season, so the next season's first window) */
  usableFromWindow: number | null;
}

/**
 * THE FUNDS TIMELINE (one source for the screen, the docs and the tests; asserted on real stage transitions in betting-timeline.test.ts).
 * Bets on block k are sold in window k and settle at the checkpoint that LEAVES block k, whether or not that checkpoint simulates a
 * block: the one that starts block k+1, or, for the block that ends at the trade deadline, the entry into the trade-deadline stage.
 * Settlement runs before the block being started is simulated, from the games already saved. The window open right after that
 * checkpoint is the first that can use the proceeds. The accepted funds gap is where the next window closes at that same advance
 * (block 1 cannot fund window 2; block 3 cannot fund window 4), so those proceeds wait for the next window that opens.
 */
export function fundsTimeline(s: LeagueState): BlockFunds[] {
  const shape = seasonShape(s);
  const ends = segmentEndsFor(shape) ?? [shape.deadlineWeek, shape.regularSeasonWeeks];
  return ends.map((last, i) => {
    const first = (ends[i - 1] ?? 0) + 1;
    const next = ends[i + 1];
    const k = i + 1;
    const atDeadline = last === shape.deadlineWeek;
    // the window open once that checkpoint has happened: the deadline entry leaves the open window in place (turns after it use the proceeds)
    const usable = next === undefined ? null : atDeadline ? (k + 1 <= ends.length ? k + 1 : null) : k + 2 <= ends.length ? k + 2 : null;
    return {
      block: k,
      weeks: [first, last] as [number, number],
      settlesWhen:
        next === undefined
          ? "when the league leaves the regular season (the advance to the playoffs)"
          : atDeadline
            ? `when the league enters the trade-deadline stage (the checkpoint that leaves Weeks ${first}\u2013${last}; no new block is simulated)`
            : `when the league leaves Weeks ${first}\u2013${last} (the checkpoint that starts Weeks ${last + 1}\u2013${next})`,
      usableFromWindow: usable,
    };
  });
}
