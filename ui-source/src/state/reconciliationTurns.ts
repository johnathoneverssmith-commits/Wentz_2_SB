import type { LeagueState } from "@/domain";

/**
 * Squaring the roster after free agency, one GM at a time, like the drafts and the markets.
 *
 * Nothing is stored: the turn is the first team in the order whose GM has not checked in, so checking in is what
 * ends a turn. The weakest roster goes first (the market's order, reversed).
 */
export const RECONCILE_STAGES: ReadonlySet<string> = new Set(["freeAgencySummary", "midseasonFreeAgencySummary"]);

/** The team whose turn it is, or null outside these stages and once every GM has checked in. */
export function reconciliationOnTheClock(s: LeagueState): string | null {
  if (!RECONCILE_STAGES.has(s.stage)) return null;
  const waiting = s.gms.filter((g) => g.isHuman && g.teamCode && !s.readiness[g.id]).map((g) => g.teamCode);
  const order = [...(s.freeAgencyEvent?.order ?? [])].reverse();
  return order.find((team) => waiting.includes(team)) ?? waiting[0] ?? null;
}
