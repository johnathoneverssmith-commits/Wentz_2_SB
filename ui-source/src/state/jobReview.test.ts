import { describe, expect, it } from "vitest";

import type { LeagueState, SeasonOutcome } from "@/domain";

import { jobReview } from "./jobReview";
import { emptyReveal, markRevealed } from "./reveal";
import { createLeague, DEFAULT_CONFIG } from "./seed";

function league(): LeagueState {
  const s = createLeague(5, DEFAULT_CONFIG);
  s.gms[0]!.teamCode = "KC";
  s.season = 2027;
  s.schedule = [];
  s.games = [];
  s.history = [];
  // 8 wins, 8 losses, 1 tie
  for (let week = 1; week <= 17; week++) {
    s.schedule.push({ week, phase: "REG", homeTeam: "KC", awayTeam: "BUF" });
    const [homeScore, awayScore] = week <= 8 ? [21, 10] : week <= 16 ? [10, 21] : [14, 14];
    s.games.push({ id: `g${week}`, week, phase: "REG", homeTeam: "KC", awayTeam: "BUF", played: true, homeScore, awayScore });
  }
  return s;
}

describe("Your job follows the season", () => {
  it("shows an 8-8-1 season as 8-8-1", () => {
    const s = league();
    expect(jobReview(s, "gm_you", false)!.seasons).toMatchObject([{ season: 2027, wins: 8, losses: 8, ties: 1, inProgress: true, playoffsKnown: false }]);
  });

  it("online, counts only the weeks this GM has watched", () => {
    const s = league();
    s.reveal = emptyReveal();
    markRevealed(s, "gm_you", "REG", 4);
    const r = jobReview(s, "gm_you", true)!;
    expect(r.seasons.at(-1)).toMatchObject({ wins: 4, losses: 0, ties: 0, playoffsKnown: false });
    expect(r.score).toBe(68);
  });

  it("uses the owners' own row once the season is on the books", () => {
    const s = league();
    const row: SeasonOutcome = {
      season: 2027, gmId: "gm_you", teamCode: "KC", madePlayoffs: false, seed: 0, furthestRound: "none", wonSuperBowl: false,
      regularSeasonRecord: { wins: 8, losses: 8, ties: 1 }, eliminationMargin: null, pointDifferential: 0, rivalsEliminated: [],
    };
    s.history = [row];
    expect(jobReview(s, "gm_you", false)).toMatchObject({ score: 58, seasons: [{ wins: 8, losses: 8, ties: 1, playoffs: false }] });
  });

  it("does not fire anyone mid-season", () => {
    const s = league();
    for (const g of s.games) [g.homeScore, g.awayScore] = [0, 30];
    expect(jobReview(s, "gm_you", false)!.level).toBe("hot");
  });
});
