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
  // A preseason can be followed by one earlier opening (`leagueDevelopments`). Not promised here, since that it is coming
  // is still a secret, but no later date is claimed either.
  if (block?.phase !== "REG") return `the trade deadline, after Week ${deadlineWeek}, at the latest`;
  return block.firstWeek > deadlineWeek
    ? "the playoffs begin"
    : `the trade deadline, after Week ${deadlineWeek}`;
}
