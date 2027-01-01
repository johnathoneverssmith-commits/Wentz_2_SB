import type { DraftProspect } from "@/domain";
import { expectedRatings } from "./draftBoard.ts";

/** A pick counts for what he is projected to be above this; a camp body adds nothing to a class. */
const REPLACEMENT = 60;

/**
 * Teams from the best rookie haul to the worst, as a magazine would rank them the morning after: the public board's
 * projection of each player taken (`expectedRatings`: projected round and college grade, never a scouting report or a
 * true rating), summed over the class, so higher and extra picks make a better draft. Specialists are left out: they
 * are graded on their own, higher scale.
 */
export function publishedClassRank(
  draftClass: readonly DraftProspect[],
  classes: ReadonlyMap<string, readonly { p: DraftProspect }[]>,
  teams: readonly string[],
): string[] {
  const projected = expectedRatings(draftClass, 1);
  const score = (team: string): number =>
    (classes.get(team) ?? [])
      .filter((x) => x.p.position !== "K" && x.p.position !== "P")
      .reduce((n, x) => n + Math.max(0, (projected.get(x.p.id) ?? 0) - REPLACEMENT), 0);
  return [...teams].sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));
}
