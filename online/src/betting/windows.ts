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
  if (PRE_SEASON.has(s.stage)) return mk(1, seg ? seg.ends[0]! : shape.deadlineWeek, true, "Advance to Regular Season");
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
