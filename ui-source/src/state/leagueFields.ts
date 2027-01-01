import type { LeagueState } from "@/domain";

type OptionalKey = { [K in keyof LeagueState]-?: Record<string, never> extends Pick<LeagueState, K> ? K : never }[keyof LeagueState];

/** Every field a league may lack. A new optional field on `LeagueState` fails the typecheck until it is listed here. */
const OPTIONAL: Record<OptionalKey, true> = {
  pause: true, recentReleases: true, simEngine: true, simEngineVersion: true, seed: true, capScale: true, capGrowthSeason: true,
  gamePlans: true, draftSalt: true, aiGms: true, aiGmMoves: true, gameArchive: true, seasonSegments: true, positionBaseline: true,
  dna: true, draftClassProfile: true, statLedger: true, replayBook: true, injuryLedger: true, agingIntegral: true,
  agingIntegralSeason: true, rosterFillPending: true, staffFill: true, rosterRepairs: true, draftTargets: true, scouting: true,
  offenseAdjust: true, accruedSeason: true, champions: true, records: true, careerRecords: true, allPro: true, teamSeasons: true,
  hallOfFame: true, awards: true, coachingChanges: true, randomEvents: true, coachingMarket: true, coachSourcePlayerIds: true,
  retireeEvidence: true, hotSeat: true, contractEvent: true,
};

/**
 * The store merges a whole league over the one it already holds, so a field the incoming league lacks would be kept
 * from the previous one: a new league (or one just joined) showed the last dynasty's hot-seat review, both being in
 * their first season. Every optional field the incoming league does not name is set to undefined. Anything that is
 * not a whole league is returned as it is.
 */
export function withoutStaleLeagueFields<T>(partial: T): T {
  if (typeof partial !== "object" || partial === null) return partial;
  const p = partial as Record<string, unknown>;
  if (!("teams" in p) || !("players" in p)) return partial;
  const out: Record<string, unknown> = { ...p };
  for (const k of Object.keys(OPTIONAL)) if (!(k in out)) out[k] = undefined;
  return out as T;
}
