import { describe, expect, it } from "vitest";

import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";
import { DEFAULT_CONFIG, createLeague, fillRosterGaps } from "@/state/seed.ts";

import { regenerateBroadcast, simulatePlayoffBlock } from "../src/blocks.js";
import { hiddenKeyFrom, withHiddenDraws } from "../src/hiddenDraws.js";

/** A postseason game is replayed from the dice it was played with: the replay's final score is the stored one. */
describe("a postseason game's replay is the game that was played", () => {
  const league = () => {
    const s = createLeague(5, { ...DEFAULT_CONFIG, fantasyDraft: false });
    fillRosterGaps(s);
    const sim = new MockSimulationService();
    s.schedule = sim.generateSchedule(s.season, Object.keys(s.teams));
    s.reveal = emptyReveal();
    s.bracket = sim.seedBracket(s);
    s.stage = "playoffs";
    return s;
  };
  const replayed = (s: ReturnType<typeof league>) => {
    const games = s.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE");
    expect(games.length).toBeGreaterThanOrEqual(13);
    return games.filter((g) => {
      const b = regenerateBroadcast(s, g.id)!;
      return b.finalScore[0] === g.homeScore && b.finalScore[1] === g.awayScore;
    }).length;
  };

  it("under the public seed (a league with no secret)", () => {
    const s = league();
    simulatePlayoffBlock(s);
    expect(replayed(s)).toBe(s.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE").length);
  });

  it("under the league's secret, which the replay must be given", () => {
    const key = hiddenKeyFrom(Buffer.alloc(32, 7));
    const s = league();
    withHiddenDraws(key, () => simulatePlayoffBlock(s));
    expect(s.games.every((g) => g.seedKeyed)).toBe(true);
    expect(withHiddenDraws(key, () => replayed(s))).toBe(s.games.length);
    // without the secret a keyed game is refused, not replayed as some other game
    expect(() => regenerateBroadcast(s, s.games[0]!.id)).toThrow(/secret/);
  });
});
