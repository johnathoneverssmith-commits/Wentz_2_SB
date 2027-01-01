/**
 * The "Your job" page between owners' reviews: this season as this GM has been shown it, on top of the seasons already
 * reviewed. Display only: the verdict that can fire somebody is still the one made after the season (`hotSeat.ts`).
 */
import type { LeagueState } from "@/domain";

import { type HotSeatSeason, jobSecurity, levelFor, seasonDelta, type SecurityLevel } from "./hotSeat";
import { reputationPoints } from "./randomEvents";
import { visibleBracket, visibleGames } from "./reveal";

export interface JobReviewSeason extends HotSeatSeason {
  /** the season is still being played (or not all watched): the record so far */
  inProgress?: boolean;
  /** whether the playoff field is known to this GM yet */
  playoffsKnown?: boolean;
}

export interface JobReview {
  score: number;
  level: SecurityLevel;
  /** oldest first, the current season last */
  seasons: JobReviewSeason[];
}

export function jobReview(s: LeagueState, gmId: string, online: boolean): JobReview | null {
  const team = s.gms.find((g) => g.id === gmId)?.teamCode;
  if (!team || !s.teams[team]) return null;
  const reviewed = jobSecurity(s, gmId);
  // the season is over and on the books: those are the owners' own numbers
  if (s.history.some((h) => h.season === s.season && h.gmId === gmId)) {
    return reviewed && { score: reviewed.score, level: reviewed.level, seasons: reviewed.seasons };
  }

  // online, only what this GM has watched; solo, a game is shown as it is played
  const shown = (online ? visibleGames(s, gmId) : s.games.filter((g) => g.played)).filter(
    (g) => g.phase === "REG" && (g.homeTeam === team || g.awayTeam === team),
  );
  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const g of shown) {
    const mine = g.homeTeam === team ? g.homeScore : g.awayScore;
    const theirs = g.homeTeam === team ? g.awayScore : g.homeScore;
    if (mine > theirs) wins++;
    else if (mine < theirs) losses++;
    else ties++;
  }

  // the playoff field says how everyone finished, so it waits until this GM has seen every game of their own
  const scheduled = s.schedule.filter((g) => g.phase === "REG" && (g.homeTeam === team || g.awayTeam === team)).length;
  const bracket = s.bracket && (online ? visibleBracket(s.bracket, s, gmId) : s.bracket);
  const known = !!bracket && shown.length >= scheduled && shown.length > 0;
  let made = false;
  let roundsWon = 0;
  let champion = false;
  if (known) {
    const field = bracket.format === "single" ? [bracket.field ?? []] : [bracket.seeds.AFC, bracket.seeds.NFC];
    made = field.some((t) => t.includes(team));
    champion = bracket.champion === team;
    roundsWon = bracket.matchups.filter((m) => m.winner === team && m.highSeed && m.lowSeed && m.round !== "SB").length;
  }
  const above = (wins - losses) / 2;
  const delta = above * 4 + (known ? (made ? 10 : -2) : 0) + roundsWon * 5 + (champion ? 15 : 0);
  const current: JobReviewSeason = {
    season: s.season, wins, losses, ties, playoffs: made, roundsWon, champion, delta, inProgress: true, playoffsKnown: known,
  };

  // the score is the last five seasons, this one among them, plus the drought already run and the club's standing
  const past = s.history.filter((h) => h.gmId === gmId && h.teamCode === team).sort((a, b) => a.season - b.season).slice(-4);
  const base = past.reduce((n, o) => n + seasonDelta(o).delta, 60 + delta);
  const score = Math.max(0, Math.min(100, Math.round(base - (reviewed?.droughtPenalty ?? 0) + reputationPoints(s, team))));
  const level = levelFor(score);
  return {
    score,
    // nobody is fired in the middle of a season
    level: level === "fired" ? "hot" : level,
    seasons: [...(reviewed?.seasons.slice(-4) ?? []), current],
  };
}
