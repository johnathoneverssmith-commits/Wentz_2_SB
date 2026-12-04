import { describe, expect, it } from "vitest";

import type { GameResult, LeagueState } from "@/domain";
import { cleanPlan } from "@/state/gamePlan.ts";

import { stripOthersGamePlans } from "../src/privacyView.js";

/** `GameResult.plans` is kept for the replay; it must not carry another person's plan to a client. */
const plans = { home: cleanPlan({ blitz: 80 }), away: cleanPlan({ passRate: 9 }) };
const game = (home: string, away: string): GameResult => ({ id: `${home}-${away}`, week: 1, phase: "REG", homeTeam: home, awayTeam: away, played: true, homeScore: 1, awayScore: 0, plans }) as GameResult;
const league = (): Pick<LeagueState, "teams" | "games"> =>
  ({
    teams: {
      AAA: { controlledBy: { kind: "human" } },
      BBB: { controlledBy: { kind: "human" } },
      CCC: { controlledBy: { kind: "ai" } },
      DDD: { controlledBy: { kind: "ai" } },
    },
    games: [game("AAA", "BBB"), game("AAA", "CCC"), game("CCC", "DDD"), game("BBB", "CCC")],
  }) as never;

describe("stripOthersGamePlans", () => {
  it("drops the plans of any game that involves another person's team", () => {
    const s = league() as LeagueState;
    stripOthersGamePlans(s, "AAA");
    const byId = Object.fromEntries(s.games.map((g) => [g.id, g]));
    expect(byId["AAA-BBB"]!.plans).toBeUndefined(); // the other person's plan
    expect(byId["BBB-CCC"]!.plans).toBeUndefined();
    expect(byId["AAA-CCC"]!.plans).toEqual(plans); // my game against the CPU
    expect(byId["CCC-DDD"]!.plans).toEqual(plans); // a CPU plan is public
  });

  it("a viewer with no team sees no person's plan", () => {
    const s = league() as LeagueState;
    stripOthersGamePlans(s, undefined);
    expect(s.games.filter((g) => g.plans).map((g) => g.id)).toEqual(["CCC-DDD"]);
  });
});

describe("the preview lab", () => {
  it("assumes the standard plan for another person's team and the real one for a CPU team", async () => {
    const { opponentPlan } = await import("../src/planPreview.js");
    const s = league() as LeagueState;
    expect(opponentPlan(s, "BBB", plans.home)).toEqual(cleanPlan({}));
    expect(opponentPlan(s, "CCC", plans.home)).toEqual(plans.home);
  });
});
