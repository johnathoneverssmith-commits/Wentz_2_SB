import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { HOW_BY_ROUTE, HOW_IT_WORKS, topicsFor } from "./howItWorks.ts";
import { DRAFT_ROUNDS } from "./draftPicks.ts";
import { CONTRACT_MOVE_LIMIT, FA_ROUNDS_MAX, RESIGN_ROUNDS } from "./rules.ts";
import { MODELED } from "./teamProduction.ts";
import { FIRE_BELOW, seasonDelta } from "./hotSeat.ts";
import { DEFAULT_PLAN, rookieDevelopment } from "./gamePlan.ts";
import { twoPointProb } from "../../../src/engine/gameplan.js";
import { awardSeason } from "./seasonAwards.ts";
import { createLeague } from "./seed.ts";
import { playoffFieldSize } from "./leagueFormat.ts";
import type { SeasonOutcome } from "@/domain";

/**
 * "How it works" is documentation that has to stay true. These pin what can be
 * pinned: every topic the app promises exists with text, every screen's topics
 * resolve, and the figures that are constants are the ones the text states.
 */
const ALL = ["fortuneShop", "journey","drafts", "freeAgency", "contracts", "trades", "tradeValue", "development", "regression", "injuries", "recovery", "gameSim", "strategyEffects", "awards", "unitGrades", "playoffOdds", "gmFiring", "randomEvents", "coachingEffects", "betting", "fantasyFootball"];

describe("how it works", () => {
  it("covers every system the app explains", () => {
    expect(HOW_IT_WORKS.map((t) => t.id).sort()).toEqual([...ALL].sort());
    for (const t of HOW_IT_WORKS) {
      expect(t.title.length, t.id).toBeGreaterThan(2);
      expect(t.sections.length, t.id).toBeGreaterThan(0);
      for (const sec of t.sections) expect(sec.body.join(" ").length, `${t.id}/${sec.heading}`).toBeGreaterThan(40);
    }
  });

  it("every screen's topics exist, and every topic is shown somewhere", () => {
    const shown = new Set<string>();
    for (const [route, ids] of Object.entries(HOW_BY_ROUTE)) {
      expect(topicsFor(route).length, route).toBe(ids.length);
      ids.forEach((i) => shown.add(i));
    }
    for (const id of ALL) expect(shown.has(id), `${id} is never shown`).toBe(true);
  });

  it("states the figures the game actually uses", () => {
    const text = (id: string) => JSON.stringify(HOW_IT_WORKS.find((t) => t.id === id));
    expect(text("drafts")).toContain(`${DRAFT_ROUNDS} rounds`);
    expect(text("freeAgency")).toContain(`${FA_ROUNDS_MAX} rounds`);
    expect(text("contracts")).toContain(`up to ${CONTRACT_MOVE_LIMIT} moves`);
    expect(text("contracts")).toContain(`Up to ${RESIGN_ROUNDS} rounds`);
    expect(text("gmFiring")).toContain(`below ${FIRE_BELOW} is fired`);
  });
  it("labels the modelled matchup figures, and the text matches the tags", () => {
    const gs = HOW_IT_WORKS.find((t) => t.id === "gameSim")!;
    const sec = gs.sections.find((x) => x.heading.startsWith("Estimated figures"))!;
    const text = sec.body.join(" ");
    expect(text).toMatch(/separation is an estimate/);
    expect(text).toMatch(/no player movement/);
    expect(MODELED.separation?.tag).toBe("est.");
    expect(MODELED.separation?.note).toMatch(/not measured/);
    expect(MODELED.pressure?.note).toMatch(/does not depend on the line/);
  });
});

it('opens rules on the real parameterized recap, results and broadcast routes',()=>{
 for(const route of ['/box/saved-game','/results/REG/1/9/2','/results/round/WC','/watch/saved-game'])expect(topicsFor(route).map(t=>t.id),route).toContain('gameSim');
});

describe("the text matches the rule it describes", () => {
  const section = (id: string, heading: string) => HOW_IT_WORKS.find((t) => t.id === id)!.sections.find((x) => x.heading === heading)!.body.join(" ");

  it("rookies: playing time only changes growth when the Game Plan dial is moved", () => {
    const p = { overall: 70, potential: 85 };
    for (const role of ["promoted", "merit", "benched"] as const) expect(rookieDevelopment(0, p, role), role).toBe(0);
    expect(rookieDevelopment(100, p, "promoted")).toBeGreaterThan(rookieDevelopment(100, p, "merit"));
    expect(rookieDevelopment(100, p, "merit")).toBeGreaterThan(0);
    expect(rookieDevelopment(-100, p, "benched")).toBeLessThan(0);
    const text = section("development", "Rookies");
    expect(text).toMatch(/On the standard setting playing time changes nothing/);
    expect(text).not.toMatch(/one a veteran keeps on the bench grows more slowly/);
  });

  it("job security: a champion is paid for three rounds and the title, not four rounds", () => {
    const base: SeasonOutcome = {
      season: 2030, gmId: "g", teamCode: "GB", madePlayoffs: true, seed: 2, furthestRound: "SB", wonSuperBowl: true,
      regularSeasonRecord: { wins: 8, losses: 8, ties: 0 }, eliminationMargin: null, pointDifferential: 0, rivalsEliminated: [],
    };
    expect(seasonDelta(base).delta).toBe(10 + 3 * 5 + 15);
    expect(seasonDelta({ ...base, wonSuperBowl: false, furthestRound: "WC" }).delta).toBe(10);
    expect(section("gmFiring", "The score")).toContain("+5 for each round the team gets past before the final and +15 for the title");
  });

  it("playoff odds: the base share is stated for both league formats", () => {
    expect(playoffFieldSize(4) / 4).toBe(0.5);
    expect(playoffFieldSize(8) / 8).toBe(0.5);
    expect(section("playoffOdds", "A projection")).toMatch(/14 of 32, or half in a league of just the GMs' teams/);
  });

  it("awards: a losing record does not rule a player out, and one man does not take both MVP and OPOY", () => {
    const s = createLeague(4242);
    const [best, next] = Object.values(s.players).filter((p) => p.position === "RB");
    for (const p of [best!, next!]) Object.assign(p, { nfl_team: "GB", free_agent: false });
    const line = (rushYds: number) => ({ gamesPlayed: 17, rushYds, rushTd: 20 }) as never;
    best!.season_stats = line(5000);
    next!.season_stats = line(1000);
    for (const t of Object.values(s.teams)) Object.assign(t, { wins: 5, losses: 12, ties: 0 });
    const won = Object.fromEntries(awardSeason(s).map((a) => [a.award, a.playerId]));
    expect(won.MVP).toBe(best!.id);
    expect(won.OPOY).toBe(next!.id);
    const text = section("awards", "Production, not volume");
    expect(text).not.toMatch(/season on a winning team/);
    expect(text).toMatch(/MVP cannot also be Offensive Player of the Year/);
  });
});

describe("the last two minutes", () => {
  const text = (id: string, heading: string) => HOW_IT_WORKS.find((t) => t.id === id)!.sections.find((x) => x.heading === heading)!.body.join(" ");
  const engine = readFileSync(new URL("../../../src/engine/sim.ts", import.meta.url), "utf8");
  /** one private method of the simulator, from its signature to the next one */
  const method = (name: string): string => {
    const from = engine.indexOf(`  private ${name}(`);
    expect(from, name).toBeGreaterThan(0);
    return engine.slice(from, engine.indexOf("\n  private ", from + 10));
  };

  it("says which dials stop and which carry on, as the engine has it", () => {
    // off: the lean (with the personnel's own pull on it), fourth downs, kicks and returns, quarterback runs, the ball-control clock
    expect(method("qbRunShift")).toContain("finalTwoMinutes()");
    for (const line of [/lean\.passRate < 0 .*finalTwoMinutes\(\)/, /const live = .*finalTwoMinutes\(\)/, /const planGo = .*finalTwoMinutes\(\)/, /const rp = .*finalTwoMinutes\(\)/, /const m02Shift = .*finalTwoMinutes\(\).*passLogit/]) {
      expect(engine).toMatch(line);
    }
    // on: the blitz, what personnel and the lean do to a play, the backs' split
    for (const name of ["planShift", "planRushShift"]) expect(method(name), name).not.toContain("finalTwoMinutes");
    expect(method("planShift")).toContain("blitzEffect");
    // the two-point dial hands over to the chart
    for (const twoPoint of [-100, 100]) {
      expect(twoPointProb({ ...DEFAULT_PLAN, twoPoint }, { diff: -5, qtr: 4, gsr: 60 })).toBe(1);
      expect(twoPointProb({ ...DEFAULT_PLAN, twoPoint }, { diff: -6, qtr: 4, gsr: 60 })).toBe(0);
    }

    const limits = text("strategyEffects", "Limits");
    expect(limits).toMatch(/last two minutes of the game switch off the pass-rate, fourth-down, quarterback-run, kickoff and return dials/);
    expect(limits).toMatch(/blitz, the personnel on the field and the split between your backs still apply/);
    for (const t of [limits, text("gameSim", "What moves the odds")]) expect(t).not.toMatch(/ignore the plan|game plans never apply/);
  });
});
