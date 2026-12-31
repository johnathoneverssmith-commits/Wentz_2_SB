import type { DraftPickAsset, LeagueState } from "@/domain";
import { pickKey, pickLabel, picksOwnedBy, projectedPick } from "@/state/draftPicks";

/** What sits under a pick: where it would fall today (nothing until there are results to go on). */
export function projectionNote(s: LeagueState, pick: DraftPickAsset): string {
  const p = projectedPick(s, pick);
  return p ? `Projected pick #${p.overall}${p.rough ? " (rough: a later draft)" : ""}` : "";
}

/** A team's picks as rows of a trade column. */
export function tradePickRows(s: LeagueState, team: string) {
  return picksOwnedBy(s, team).map((pk) => ({
    id: `pick:${pickKey(pk.year, pk.round, pk.originalTeam)}`,
    name: pickLabel(pk),
    position: "PICK",
    overall: 0,
    badge: `R${pk.round}`,
    note: projectionNote(s, pk),
  }));
}
