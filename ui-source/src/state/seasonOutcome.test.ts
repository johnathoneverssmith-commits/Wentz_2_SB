import { describe, expect, it } from "vitest";
import type { BracketState, LeagueState } from "@/domain";
import { bucketB } from "@/sim/scoring";
import { seasonDelta, securityOfTenure } from "./hotSeat";
import { seasonOutcomeFor } from "./seasonOutcome";
import { advanceSingleBracket, seedSingleBracket } from "./singleBracket";

const even = () => 50;
/** `wins` by team; the better seed always wins, so the best record is the champion. */
function humansOnly(wins: Record<string, number>, play = true): LeagueState {
  const teams = Object.fromEntries(Object.entries(wins).map(([c, w]) => [c, { wins: w, losses: 18 - w, ties: 0, pointsFor: 400, pointsAgainst: 400 }]));
  const s = { season: 2030, teams, gms: Object.keys(wins).slice(0, 3).map((c) => ({ id: c, isHuman: true, teamCode: c })) } as unknown as LeagueState;
  const b: BracketState = seedSingleBracket(s, even);
  if (play) {
    for (const r of [...(b.rounds ?? [])]) {
      for (const m of b.matchups.filter((x) => x.round === r)) Object.assign(m, { homeScore: 24, awayScore: 17, winner: m.highSeed!.code });
      advanceSingleBracket(b, r, even);
    }
  }
  s.bracket = b;
  return s;
}

describe("a humans-only season's outcome", () => {
  it("credits the two finalists of a four-team league", () => {
    const s = humansOnly({ GB: 13, KC: 9, PIT: 8, LAR: 6 });
    const [champ, runnerUp, out] = ["GB", "KC", "PIT"].map((c) => seasonOutcomeFor(s, c, c));
    expect(champ).toMatchObject({ madePlayoffs: true, seed: 1, wonSuperBowl: true, furthestRound: "SB", rivalsEliminated: ["KC"], playoffWins: 1 });
    expect(runnerUp).toMatchObject({ madePlayoffs: true, seed: 2, wonSuperBowl: false, furthestRound: "SB", eliminationMargin: 7, playoffWins: 0 });
    expect(out).toMatchObject({ madePlayoffs: false, seed: 0, furthestRound: "none" });
  });

  it("pays job security for games won, not for the final being called SB", () => {
    const s = humansOnly({ GB: 13, KC: 9, PIT: 8, LAR: 6 });
    // 13-5 is +16; +10 for the playoffs, +15 for the title, and no earlier round
    expect(seasonDelta(seasonOutcomeFor(s, "GB", "GB")).delta).toBe(16 + 10 + 15);
    // the runner-up won no playoff game: the bid is worth +10 and the drought runs on
    const kc = seasonOutcomeFor(s, "KC", "KC");
    expect(seasonDelta(kc)).toMatchObject({ playoffs: true, roundsWon: 0, delta: 10 });
    expect(securityOfTenure([kc, kc, kc])!.drought).toBe(3);
  });

  it("follows a semifinal and a final", () => {
    const s = humansOnly({ GB: 13, KC: 12, PIT: 11, LAR: 10, DAL: 8, CHI: 7, NYJ: 6, CLE: 5 });
    const [champ, second, third] = ["GB", "KC", "PIT"].map((c) => seasonOutcomeFor(s, c, c));
    expect(champ).toMatchObject({ furthestRound: "SB", playoffWins: 2, wonSuperBowl: true });
    expect(second).toMatchObject({ furthestRound: "SB", playoffWins: 1, rivalsEliminated: ["PIT"] });
    expect(third).toMatchObject({ furthestRound: "CONF", playoffWins: 0, madePlayoffs: true });
    expect(seasonDelta(second!).roundsWon).toBe(1);
  });

  it("scores the season on the same games", () => {
    const s = humansOnly({ GB: 13, KC: 9, PIT: 8, LAR: 6 });
    expect(bucketB(seasonOutcomeFor(s, "GB", "GB"))).toBe(1 + 1 + 2);
    expect(bucketB(seasonOutcomeFor(s, "KC", "KC"))).toBe(1);
    expect(bucketB(seasonOutcomeFor(s, "PIT", "PIT"))).toBe(0);
  });
});

describe("outcomes the single bracket does not touch", () => {
  const base = { season: 2030, gmId: "g", teamCode: "GB", madePlayoffs: true, seed: 1, eliminationMargin: 3, pointDifferential: 0, rivalsEliminated: [] as string[], regularSeasonRecord: { wins: 9, losses: 8, ties: 0 } };

  it("reads a stored outcome without playoffWins exactly as before", () => {
    // 9-8 is +2, the playoffs +10, and +5 for each round got past
    expect(["WC", "DIV", "CONF", "SB"].map((r) => seasonDelta({ ...base, wonSuperBowl: false, furthestRound: r as "WC" }).delta)).toEqual([12, 17, 22, 27]);
    expect(bucketB({ ...base, wonSuperBowl: false, furthestRound: "SB" })).toBe(1 + 3);
    expect(bucketB({ ...base, wonSuperBowl: true, furthestRound: "SB" })).toBe(1 + 4 + 2);
  });

  it("still credits an NFL top seed with the round its bye skipped", () => {
    const s = { season: 2030, teams: { GB: { wins: 14, losses: 3, ties: 0, pointsFor: 1, pointsAgainst: 0 } }, gms: [] } as unknown as LeagueState;
    s.bracket = {
      seeds: { AFC: [], NFC: ["GB", "DAL"] }, champion: null,
      // a bye is stored as a wild-card game already won, with nobody on the other side
      matchups: [{ round: "WC", highSeed: { code: "GB" }, lowSeed: null, winner: "GB" }, { round: "DIV", highSeed: { code: "GB" }, lowSeed: { code: "DAL" }, homeScore: 10, awayScore: 20, winner: "DAL" }],
    } as unknown as BracketState;
    const o = seasonOutcomeFor(s, "g", "GB");
    expect(o).toMatchObject({ madePlayoffs: true, seed: 1, furthestRound: "DIV" });
    expect(o).not.toHaveProperty("playoffWins");
    expect(seasonDelta(o).roundsWon).toBe(1);
  });
});
