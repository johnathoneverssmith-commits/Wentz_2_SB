import { describe, expect, it } from "vitest";

import type { GameResult, LeagueState, ScheduledGame } from "@/domain";
import { TEAMS } from "@/data/teams";

import { injuryLine, lastFive, raceIn, raceLine, whatItChanged } from "./race";

const game = (week: number, homeTeam: string, awayTeam: string, homeScore: number, awayScore: number, extra: Partial<GameResult> = {}) =>
  ({ id: `${week}-${homeTeam}`, week, phase: "REG", played: true, homeTeam, awayTeam, homeScore, awayScore, injuries: [], ...extra }) as unknown as GameResult;

/** The 32 teams, and a season of `weeks` games for each AFC North team. */
function league(weeks: number, codes: string[] = TEAMS.map((t) => t.code), config: object = {}) {
  const schedule: ScheduledGame[] = [];
  for (let week = 1; week <= weeks; week++) {
    for (const [homeTeam, awayTeam] of [["BAL", "CLE"], ["PIT", "CIN"]] as const) schedule.push({ week, phase: "REG", homeTeam, awayTeam });
  }
  return { teams: Object.fromEntries(codes.map((c) => [c, {}])), games: [], schedule, config } as unknown as LeagueState;
}
const hurt = (player: string, team: string, weeks: [number, number]) => ({ player, team, position: "CB", projectedWeeks: weeks });

describe("the last five", () => {
  it("reads oldest first, whichever side the team was on, and only counts games seen in the season", () => {
    const seen = [
      game(6, "BAL", "CLE", 20, 20), game(1, "BAL", "CLE", 30, 0), game(2, "CLE", "BAL", 20, 10), game(3, "CLE", "BAL", 10, 20),
      game(4, "BAL", "PIT", 9, 10), game(5, "PIT", "BAL", 3, 6), game(9, "PIT", "CIN", 1, 0), game(1, "BAL", "CLE", 9, 0, { phase: "PRE" } as Partial<GameResult>),
    ];
    expect(lastFive("BAL", seen)).toBe("L W L W T");
    expect(lastFive("BAL", seen.slice(0, 2))).toBe("W T");
    expect(lastFive("BAL", [])).toBe("");
  });
});

describe("the division race", () => {
  it("counts games behind the leader and games left", () => {
    const seen = [game(1, "PIT", "CIN", 20, 10), game(1, "BAL", "CLE", 10, 20), game(2, "PIT", "CIN", 20, 10), game(2, "BAL", "CLE", 13, 13)];
    const r = raceIn(league(4), "BAL", seen)!;
    expect(r).toMatchObject({ rival: "PIT", games: 1.5, left: 2, division: "AFC North" });
    expect(raceLine(r)).toBe("1.5 games behind Pittsburgh in the AFC North, 2 to play.");
    const top = raceIn(league(4), "PIT", seen)!;
    expect(top.place).toBe(1);
    expect(raceLine(top)).toBe("Leading the AFC North by half a game over Cleveland, 2 to play.");
  });

  it("calls a tie at the top level, for both teams", () => {
    const seen = [game(1, "PIT", "CIN", 20, 10), game(1, "BAL", "CLE", 20, 10)];
    for (const [me, them] of [["BAL", "Pittsburgh"], ["PIT", "Baltimore"]] as const) {
      expect(raceLine(raceIn(league(2), me, seen)!)).toBe(`Level with ${them} at the top of the AFC North, 1 to play.`);
    }
  });

  it("says nothing before a game has been seen, or for preseason games", () => {
    expect(raceIn(league(2), "BAL", [])).toBeNull();
    expect(raceIn(league(2), "BAL", [game(1, "BAL", "CLE", 20, 10, { phase: "PRE" })])).toBeNull();
  });

  it("reads a humans-only league as one table", () => {
    const s = league(3, ["BAL", "CLE", "PIT", "CIN"], { leagueFormat: "humansOnly" });
    const r = raceIn(s, "CLE", [game(1, "BAL", "CLE", 20, 10), game(1, "PIT", "CIN", 30, 0)])!;
    expect(r).toMatchObject({ division: null, of: 4 });
    expect(raceLine(r)).toBe("1 game behind Pittsburgh, 2 to play.");
  });

  it("leaves off the games to play once there are none", () => {
    expect(raceLine(raceIn(league(1), "CLE", [game(1, "BAL", "CLE", 20, 10)])!)).toBe("1 game behind Baltimore in the AFC North.");
  });
});

describe("what a week changed", () => {
  const seen = [
    game(1, "PIT", "CIN", 20, 10), game(1, "BAL", "CLE", 10, 20),
    game(2, "PIT", "CIN", 14, 32), game(2, "BAL", "CLE", 24, 13, { injuries: [hurt("A Short", "BAL", [1, 1]), hurt("B Long", "BAL", [3, 5]), hurt("C Theirs", "CLE", [9, 9])] as never }),
    // a week played but not asked about
    game(3, "PIT", "CIN", 99, 0),
  ];
  it("gives the record, the place, the race with the rival's result, and the injuries", () => {
    const out = whatItChanged(league(4), "BAL", seen, 2);
    expect(out.map((c) => c.key)).toEqual(["record", "place", "race", "injuries"]);
    expect(out[0]!.text).toBe("Your record goes from 0-1 to 1-1.");
    expect(out[1]!.text).toMatch(/ in the AFC North\.$/);
    expect(out[3]!.text).toBe("2 new injuries, the longest B Long (CB), 3–5 wks.");
    expect(JSON.stringify(out)).not.toContain("99");
  });

  it("names the rival's own game only when it was not against you", () => {
    const [, , race] = whatItChanged(league(4), "BAL", [game(1, "PIT", "CIN", 20, 10), game(1, "BAL", "CLE", 10, 20)], 1);
    expect(race!.text).toMatch(/Pittsburgh beat Cincinnati 20–10\.$|Cleveland/);
    const [, , duel] = whatItChanged(league(4), "CLE", [game(1, "BAL", "CLE", 20, 10)], 1);
    expect(duel!.text).toBe("1 game behind Baltimore in the AFC North, 3 to play.");
  });

  it("on a bye keeps to the standings", () => {
    const out = whatItChanged(league(4), "BAL", [game(1, "BAL", "CLE", 20, 10), game(2, "PIT", "CIN", 20, 10)], 2);
    expect(out.map((c) => c.key)).toEqual(["place", "race"]);
    expect(out[0]!.text).toBe("Still 1st in the AFC North.");
  });

  it("speaks of one injury, or none, in the singular and plainly", () => {
    expect(injuryLine(game(1, "BAL", "CLE", 1, 0), "BAL")).toBe("No new injuries.");
    expect(injuryLine(game(1, "BAL", "CLE", 1, 0, { injuries: [hurt("B Long", "BAL", [3, 5])] as never }), "BAL")).toBe("One new injury: B Long (CB), 3–5 wks.");
  });
});
