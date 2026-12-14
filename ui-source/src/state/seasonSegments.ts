import type { LeagueState } from "@/domain";

import type { Block } from "./revealBlocks";
import type { SeasonShape } from "./leagueFormat";

/**
 * The online regular season as four blocks: weeks 1-4, 5-9, 10-13, 14-18.
 *
 * The trade deadline (and every random-event checkpoint) stays at the week-9 mark, so the only new boundaries are
 * plain checkpoints after weeks 4 and 13: nothing happens there but the commissioner advancing the league and the
 * next block being played. Only the NFL's 18-week shape is split; a humans-only round robin keeps its two blocks.
 */
export const NFL_SEGMENT_ENDS = [4, 9, 13, 18] as const;

/** The block ends for a league of this shape, or null when it keeps the two-block season. */
export function segmentEndsFor(shape: SeasonShape): number[] | null {
  return shape.regularSeasonWeeks === 18 && shape.deadlineWeek === 9 ? [...NFL_SEGMENT_ENDS] : null;
}

/** Whether pressing advance plays the next block inside the regular season, with no stage change. */
export function inSegmentAdvance(state: Pick<LeagueState, "stage" | "seasonSegments">, shape: SeasonShape): boolean {
  const seg = state.seasonSegments;
  if (state.stage !== "regularSeason" || !seg) return false;
  const end = seg.ends[seg.index];
  // the block that ends at the deadline leaves for the deadline stage, and the last one for the playoffs
  return end !== undefined && seg.index < seg.ends.length - 1 && end !== shape.deadlineWeek;
}

/** The block a segment index names: its weeks, and what its advance button and checkpoint say. */
export function segmentBlock(seg: { ends: number[]; index: number }, shape: SeasonShape): Block | null {
  const end = seg.ends[seg.index];
  if (end === undefined) return null;
  const firstWeek = (seg.ends[seg.index - 1] ?? 0) + 1;
  const last = seg.index === seg.ends.length - 1;
  const atDeadline = end === shape.deadlineWeek;
  const next = seg.ends[seg.index + 1];
  return {
    phase: "REG",
    firstWeek,
    lastWeek: end,
    watchAllLabel: `Simulate Weeks ${firstWeek}\u2013${end}`,
    advanceLabel: last ? "Advance to Playoffs" : atDeadline ? "Advance to Trade Deadline" : `Advance to Week ${end + 1}`,
    checkpoint: {
      from: `Regular Season Weeks ${firstWeek}\u2013${end}`,
      to: last ? "Playoffs" : atDeadline ? "Trade Deadline" : `Weeks ${end + 1}\u2013${next}`,
    },
    resultsOpenOn: "first",
  };
}
