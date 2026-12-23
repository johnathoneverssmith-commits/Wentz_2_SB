import type { LeagueState } from "@/domain";
import { seasonShape } from "@/state/leagueFormat";
import { currentBlock } from "@/state/revealBlocks";

/**
 * When a locked lineup opens again, in words that finish "locked until …".
 *
 * Online, the server refuses lineup moves, cuts and coaching hires for the whole of the preseason and regular-season
 * stages (`refuseDuringBlock`). The screens said "the next break", but a checkpoint between two stretches of the season
 * (after week 4, say) changes nothing: the lock really ends at the trade deadline, then at the playoffs.
 */
export function lockedUntil(s: LeagueState): string {
  const { deadlineWeek } = seasonShape(s);
  const block = currentBlock(s);
  return block?.phase === "REG" && block.firstWeek > deadlineWeek
    ? "the playoffs begin"
    : `the trade deadline, after Week ${deadlineWeek}`;
}
