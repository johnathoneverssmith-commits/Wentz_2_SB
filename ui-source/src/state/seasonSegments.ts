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

/**
 * Names the checkpoint a league is waiting at, for the season's own stages (preseason, regular season, playoffs).
 * The stage alone cannot: a block inside the regular season and a playoff round both leave the stage as it was, so a
 * press whose response was lost and is sent again would advance a *second* block or round. The server computes this
 * from its own unredacted document and hands it out with the league; a press names the one it saw, and a press that
 * names an earlier one is refused rather than repeated.
 */
export function checkpointToken(
  s: Pick<LeagueState, "season" | "stage" | "seasonSegments" | "tradeDeadline" | "bracket">,
): string | null {
  // the season is part of the name: "the first block" of this year is not "the first block" of the last
  if (s.stage === "preseason") return `${s.season}:pre`;
  if (s.stage === "regularSeason") return `${s.season}:reg:${s.seasonSegments?.index ?? (s.tradeDeadline ? 1 : 0)}`;
  if (s.stage === "playoffs") {
    const decided = s.bracket?.matchups.filter((m) => m.winner != null).length ?? 0;
    return `${s.season}:po:${s.bracket?.currentRound ?? "-"}:${decided}:${s.bracket?.champion ? "done" : "live"}`;
  }
  return null;
}
