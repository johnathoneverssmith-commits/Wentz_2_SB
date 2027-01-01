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
  it("drops every stored plan, whoever controls either team now (a person may have left, a team changed hands)", () => {
    const s = league() as LeagueState;
    s.gameArchive = [{ ...game("AAA", "BBB"), season: 2025 }, { ...game("CCC", "DDD"), season: 2025 }];
    stripOthersGamePlans(s);
    expect(s.games.filter((g) => g.plans)).toEqual([]);
    expect((s.gameArchive ?? []).filter((g) => g.plans)).toEqual([]);
  });

  it("a team a person has since left (now CPU) no longer exposes the plans they played", () => {
    const s = league() as LeagueState;
    s.teams.BBB!.controlledBy = { kind: "ai" } as never; // their GM left; the plans were theirs
    stripOthersGamePlans(s);
    expect(s.games.find((g) => g.id === "AAA-BBB")!.plans).toBeUndefined();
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
