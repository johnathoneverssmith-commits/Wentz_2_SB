import type { LeagueState } from "@/domain";

/**
 * What a trade form may still have ticked.
 *
 * A trade that goes through moves the assets, but a form's selection is a list
 * of ids: left alone it went on naming players and picks that had moved. They
 * were not in the list any more, so they could not be unticked, and every later
 * offer was refused as "already moved" — one trade a season.
 */
export function stillHeld(s: LeagueState, team: string, id: string): boolean {
  if (id.startsWith("pick:")) return s.draftPicks?.[id.slice(5)]?.ownedBy === team;
  const p = s.players[id];
  return !!p && p.nfl_team === team && !p.retired && !p.free_agent;
}

/** The selection with everything that has left `team` dropped; the same array when nothing has. */
export function pruneSelection(s: LeagueState, team: string, ids: string[]): string[] {
  const kept = ids.filter((id) => stillHeld(s, team, id));
  return kept.length === ids.length ? ids : kept;
}
