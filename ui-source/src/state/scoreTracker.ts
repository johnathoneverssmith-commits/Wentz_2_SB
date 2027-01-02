import type { LeagueState, SeasonScoreBreakdown } from "@/domain";
import { scoreSeason } from "@/sim/scoring";

export interface ScoreTracker {
  seasons: Array<{ season: number; breakdowns: SeasonScoreBreakdown[] }>;
  cumulative: Map<string, number>;
  leader: { gmId: string; total: number } | null;
}

/** Who a row on the sheet belongs to: a person, or (in single player) a CPU general manager. */
export function scoredGm(s: LeagueState, id: string): { name: string; teamCode: string | null } {
  const g = s.gms.find((x) => x.id === id) ?? s.aiGms?.find((x) => x.id === id);
  return { name: g?.name ?? "—", teamCode: g?.teamCode || null };
}

/**
 * Roll `state.history` through the §5 scoring into per-season + cumulative totals.
 * In single player the CPU GMs are on the sheet too, and compete for the same placement point.
 */
export function buildScoreTracker(s: LeagueState): ScoreTracker {
  const solo = s.gms.filter((g) => g.isHuman).length === 1;
  const cpu = solo ? (s.aiGms ?? []).flatMap((g) => g.seasons) : [];
  // only seasons the league finished: the person's history says which those are
  const seasonNums = [...new Set(s.history.map((h) => h.season))].sort((a, b) => a - b);
  const seasons = seasonNums.map((season) => {
    // a GM who took over a reopened seat isn't scored on the seasons before
    // they arrived — those belonged to whoever held it then
    const joined = new Map(s.gms.map((g) => [g.id, g.joinedSeason ?? 0]));
    const outcomes = s.history.filter((h) => h.season === season && season >= (joined.get(h.gmId) ?? 0));
    outcomes.push(...cpu.filter((h) => h.season === season));
    return {
      season,
      breakdowns: scoreSeason({ season, outcomes, headToHead: () => 0 }),
    };
  });

  const cumulative = new Map<string, number>(
    s.gms.filter((g) => g.isHuman).map((g) => [g.id, 0]),
  );
  for (const { breakdowns } of seasons) {
    for (const b of breakdowns) cumulative.set(b.gmId, (cumulative.get(b.gmId) ?? 0) + b.seasonTotal);
  }

  const sorted = [...cumulative.entries()].sort((a, b) => b[1] - a[1]);
  return {
    seasons,
    cumulative,
    leader: sorted[0] ? { gmId: sorted[0][0], total: sorted[0][1] } : null,
  };
}
