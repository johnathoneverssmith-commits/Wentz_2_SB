import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { aiGamePlan, cleanPlan } from "@/state/gamePlan.ts";
import { emptyReveal } from "@/state/reveal.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { MockSimulationService } from "@/sim/MockSimulationService";

import { regenerateBroadcast, simulateBlock } from "../src/blocks.js";
import { previewInput, runPreview } from "../src/planPreview.js";
import { stripOthersGamePlans } from "../src/privacyView.js";

/**
 * What a person's private plan can and cannot reach.
 *  - the preseason lab never reads another person's saved plan (human-vs-human), and does read
 *    a CPU team's real, public one (human-vs-CPU)
 *  - a person's own saved plan does not move their lab either: the plan being tried replaces it
 *  - sanitising a pull leaves the authoritative state alone, and a replay is the game as it was
 *    played however the plans are edited afterwards
 */
const WILD = cleanPlan({ blitz: 100, passRate: 15, qbRun: 100, fourthOpp: 100, p11: 40, p12: 40, p13: 20 });
const TRY = cleanPlan({ blitz: 60, passRate: -6 });

function ready(): LeagueState {
  const s = createLeague(3141, { ...DEFAULT_CONFIG, humanGmCount: 2 });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  s.gms[1]!.teamCode = "BUF";
  s.gms[1]!.isHuman = true;
  s.teams.KC!.controlledBy = { kind: "human", gmId: s.gms[0]!.id };
  s.teams.BUF!.controlledBy = { kind: "human", gmId: s.gms[1]!.id };
  s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
  s.stage = "preseason";
  s.week = 1;
  s.reveal = emptyReveal();
  return s;
}

/** KC's next preseason opponent, made a person (human-vs-human) or left to the CPU. */
function withOpponent(kind: "human" | "ai"): { s: LeagueState; opp: string } {
  const s = ready();
  const g = s.schedule.filter((x) => x.phase === "PRE" && (x.homeTeam === "KC" || x.awayTeam === "KC")).sort((a, b) => a.week - b.week)[0]!;
  const opp = g.homeTeam === "KC" ? g.awayTeam : g.homeTeam;
  s.teams[opp]!.controlledBy = kind === "human" ? { kind: "human", gmId: s.gms[1]!.id } : { kind: "ai" };
  return { s, opp };
}

const lab = (s: LeagueState, plan = TRY) => {
  const built = previewInput(s, "KC", plan, 0, 6)!;
  return { input: JSON.stringify(built.input), answer: JSON.stringify(runPreview(built.input)) };
};

describe("the preseason lab and another person's saved plan", () => {
  it("human vs human: the opponent's saved plan changes neither the lab's inputs nor its answer", () => {
    const { s, opp } = withOpponent("human");
    s.gamePlans = {};
    const before = lab(s);
    s.gamePlans = { [opp]: WILD };
    const after = lab(s);
    expect(after.input).toBe(before.input);
    expect(after.answer).toBe(before.answer);
    // and the lab really did play the opponent on the standard plan
    const o = previewInput(s, "KC", TRY, 0, 6)!.input.options as { homePlan: unknown; awayPlan: unknown };
    const oppSide = (o.homePlan as { blitz: number }).blitz === TRY.blitz ? o.awayPlan : o.homePlan;
    expect(oppSide).toEqual(cleanPlan({}));
  });

  it("human vs CPU: the CPU's real plan is used, and a saved plan on its team code is ignored", () => {
    const { s, opp } = withOpponent("ai");
    s.gamePlans = {};
    const before = lab(s);
    s.gamePlans = { [opp]: WILD };
    expect(lab(s).input).toBe(before.input);
    const o = previewInput(s, "KC", TRY, 0, 6)!.input.options as { homePlan: unknown; awayPlan: unknown };
    expect([o.homePlan, o.awayPlan]).toContainEqual(aiGamePlan(s, opp));
  });

  it("a person's own saved plan does not move their lab: the plan being tried replaces it", () => {
    const { s } = withOpponent("human");
    s.gamePlans = {};
    const before = lab(s);
    s.gamePlans = { KC: WILD };
    const after = lab(s);
    expect(after.answer).toBe(before.answer);
    // ...while the plan being tried does
    expect(lab(s, cleanPlan({ blitz: -100, passRate: 15 })).answer).not.toBe(before.answer);
  });

  it("building a preview does not touch the authoritative state", () => {
    const { s, opp } = withOpponent("human");
    s.gamePlans = { [opp]: WILD, KC: TRY };
    const snapshot = JSON.stringify(s.gamePlans);
    lab(s);
    expect(JSON.stringify(s.gamePlans)).toBe(snapshot);
  });
});

describe("replay and sanitisation", () => {
  it("a replay is the game as played, however the plans are edited later; sanitising a pull keeps stored plans", () => {
    const { s, opp } = withOpponent("human");
    s.gamePlans = { KC: TRY, [opp]: cleanPlan({ blitz: 70, passRate: 10 }) };
    simulateBlock(s, "PRE", 1, 1);
    const game = s.games.find((g) => g.phase === "PRE" && (g.homeTeam === "KC" || g.awayTeam === "KC"))!;
    expect(game.plans).toBeDefined();
    const stored = JSON.stringify(game.plans);
    const played = JSON.stringify(regenerateBroadcast(s, game.id));

    // a pull sanitises a copy; the authoritative result keeps its plans
    const pulled = structuredClone(s);
    stripOthersGamePlans(pulled, "KC");
    expect(pulled.games.find((g) => g.id === game.id)!.plans).toBeUndefined();
    expect(JSON.stringify(s.games.find((g) => g.id === game.id)!.plans)).toBe(stored);

    // both GMs rewrite their plans afterwards
    s.gamePlans = { KC: WILD, [opp]: WILD };
    expect(JSON.stringify(regenerateBroadcast(s, game.id))).toBe(played);

    // the control: without the stored plans the replay would be a different game
    const forgotten = structuredClone(s);
    delete forgotten.games.find((g) => g.id === game.id)!.plans;
    expect(JSON.stringify(regenerateBroadcast(forgotten, game.id))).not.toBe(played);
  }, 300_000);

  it("a spectator (no team) sees no person's plan; a member sees only their own", () => {
    const { s, opp } = withOpponent("human");
    s.gamePlans = { KC: TRY, [opp]: WILD };
    simulateBlock(s, "PRE", 1, 1);
    const spectator = structuredClone(s);
    stripOthersGamePlans(spectator, undefined);
    expect(spectator.games.filter((g) => g.plans && [g.homeTeam, g.awayTeam].some((t) => s.teams[t]?.controlledBy.kind === "human"))).toEqual([]);
    const member = structuredClone(s);
    stripOthersGamePlans(member, "KC");
    // KC's game against the other person is gone too: it holds that person's plan
    expect(member.games.filter((g) => g.plans && [g.homeTeam, g.awayTeam].includes(opp))).toEqual([]);
  }, 300_000);
});
