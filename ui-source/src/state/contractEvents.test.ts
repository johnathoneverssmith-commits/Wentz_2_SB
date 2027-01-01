import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";
import {
  beginContractEvent,
  checkOutOfWindowMove,
  contractOnTheClock,
  contractOrder,
  contractTurnToken,
  expiredPlayersOf,
  finishContractEvent,
  leaveContractEvent,
  resignAsk,
  runContractCpuTurns,
  takeContractTurn,
} from "./contractEvents.ts";
import { capBooked } from "./reconciliation.ts";
import { CONTRACT_MOVE_LIMIT } from "./rules.ts";
import { createLeague, DEFAULT_CONFIG, expireContracts, fillRosterGaps } from "./seed.ts";
import { ROSTER_SIZE } from "@/sim/roster-template.ts";

/** A league whose season has just ended: every final-year deal has run out. */
function offseason(stage: LeagueState["stage"], human = "KC"): LeagueState {
  const s = createLeague(777, { ...DEFAULT_CONFIG, humanGmCount: 1 });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = human;
  s.gms[0]!.isHuman = true;
  for (const g of s.gms.slice(1)) g.isHuman = false;
  expireContracts(s);
  s.stage = stage;
  return s;
}

const humans = new Set(["KC"]);
const roster = (s: LeagueState, t: string): Player[] => Object.values(s.players).filter((p) => p.nfl_team === t && !p.retired && !p.free_agent);

/** Give a team one expiring star and the room to keep him. */
function expiringStar(s: LeagueState, team: string): Player {
  const p = roster(s, team).sort((a, b) => b.overall - a.overall)[0]!;
  p.free_agent = true;
  p.nfl_team = "FA";
  p.contract = null;
  p.expired_from = team;
  p.expired_season = s.season;
  p.overall = 92;
  p.age = 26;
  s.teams[team]!.cap.total = capBooked(s, team) + 120;
  return p;
}

function toTurn(s: LeagueState): void {
  runContractCpuTurns(s, humans);
}

describe("the off-season contract windows", () => {
  it("runs worst record first, and stops at a GM's turn", () => {
    const s = offseason("offseasonResign");
    s.teams["KC"]!.wins = 17;
    expect(contractOrder(s).at(-1)).toBe("KC");
    expiringStar(s, "KC");
    beginContractEvent(s, "resign");
    toTurn(s);
    expect(contractOnTheClock(s)).toBe("KC");
    expect(s.contractEvent!.complete).toBe(false);
  });

  it("re-signs a GM's player at a fair offer and refuses a low one", () => {
    const s = offseason("offseasonResign");
    const star = expiringStar(s, "KC");
    beginContractEvent(s, "resign");
    toTurn(s);
    const ask = resignAsk(s, star);
    const low = takeContractTurn(s, "KC", { kind: "resign", playerId: star.id, salary: ask.salary * 0.9, years: ask.years });
    expect(low.ok).toBe(false);
    expect(star.free_agent).toBe(true);
    const turn = contractTurnToken(s);
    expect(takeContractTurn(s, "KC", { kind: "resign", playerId: star.id, salary: ask.salary, years: ask.years }).ok).toBe(true);
    expect(star.nfl_team).toBe("KC");
    expect(star.free_agent).toBe(false);
    expect(star.expired_from).toBeUndefined();
    expect(s.standingFreeAgents).not.toContain(star.id);
    expect(contractTurnToken(s)).not.toBe(turn);
  });

  it("keeps a re-signing within the cap and the roster limit", () => {
    const s = offseason("offseasonResign");
    const star = expiringStar(s, "KC");
    beginContractEvent(s, "resign");
    toTurn(s);
    const ask = resignAsk(s, star);
    s.teams["KC"]!.cap.total = capBooked(s, "KC") + ask.salary - 1;
    const out = takeContractTurn(s, "KC", { kind: "resign", playerId: star.id, salary: ask.salary, years: ask.years });
    expect(out.ok).toBe(false);
    expect(out.reason).toMatch(/over the cap/);
  });

  it("CPU teams keep their expiring stars, within the cap and the roster", () => {
    const s = offseason("offseasonResign");
    const star = expiringStar(s, "BUF");
    beginContractEvent(s, "resign");
    runContractCpuTurns(s, new Set());
    expect(s.contractEvent!.complete).toBe(true);
    expect(star.nfl_team).toBe("BUF");
    for (const code of Object.keys(s.teams)) {
      expect(roster(s, code).length, code).toBeLessThanOrEqual(ROSTER_SIZE);
      const signed = s.contractEvent!.log.some((m) => m.teamCode === code);
      if (signed) expect(capBooked(s, code), code).toBeLessThanOrEqual(s.teams[code]!.cap.total + 0.05);
    }
  });

  it("limits contract moves per team, and a GM may finish, delegate or be played past their rounds", () => {
    const s = offseason("offseasonContracts");
    beginContractEvent(s, "adjust");
    toTurn(s);
    s.contractEvent!.used["KC"] = CONTRACT_MOVE_LIMIT;
    const p = roster(s, "KC")[0]!;
    expect(takeContractTurn(s, "KC", { kind: "restructure", playerId: p.id }).ok).toBe(false);
    expect(leaveContractEvent(s, "KC", "finish").ok).toBe(true);
    runContractCpuTurns(s, humans);
    expect(s.contractEvent!.complete).toBe(true);

    const t = offseason("offseasonResign");
    t.config.resignHumanRounds = 1;
    expiringStar(t, "KC");
    const second = roster(t, "KC").sort((a, b) => b.overall - a.overall)[0]!;
    Object.assign(second, { free_agent: true, nfl_team: "FA", contract: null, expired_from: "KC", expired_season: t.season, overall: 88, age: 26 });
    beginContractEvent(t, "resign");
    toTurn(t);
    expect(takeContractTurn(t, "KC", { kind: "pass" }).ok).toBe(true);
    runContractCpuTurns(t, humans);
    // round 2 on, the staff takes KC's turns
    expect(t.contractEvent!.complete).toBe(true);
    expect(t.contractEvent!.log.filter((m) => m.teamCode === "KC").length).toBeGreaterThan(0);
  });

  it("plays every remaining turn when the window is left early", () => {
    const s = offseason("offseasonResign");
    const star = expiringStar(s, "KC");
    beginContractEvent(s, "resign");
    toTurn(s);
    finishContractEvent(s);
    expect(s.contractEvent!.complete).toBe(true);
    expect(star.nfl_team).toBe("KC");
    expect(expiredPlayersOf(s, "KC").some((p) => p.id === star.id)).toBe(false);
  });

  it("closes contract moves outside the window, except where the rules need them", () => {
    const s = offseason("offseasonContracts");
    s.stage = "offseasonDraft";
    const p = roster(s, "KC")[0]!;
    s.teams["KC"]!.cap.total = capBooked(s, "KC") + 10;
    expect(checkOutOfWindowMove(s, "KC", p, "extend").ok).toBe(false);
    expect(checkOutOfWindowMove(s, "KC", p, "release").ok).toBe(false);
    s.teams["KC"]!.cap.total = capBooked(s, "KC") - 5;
    expect(checkOutOfWindowMove(s, "KC", p, "release").ok).toBe(true);
    expect(checkOutOfWindowMove(s, "KC", p, "restructure").ok).toBe(true);
    s.teams["KC"]!.cap.total = capBooked(s, "KC") + 10;
    p.holdout = "KC";
    expect(checkOutOfWindowMove(s, "KC", p, "extend").ok).toBe(true);
    s.stage = "freeAgencySummary";
    expect(checkOutOfWindowMove(s, "KC", p, "release").ok).toBe(true);
  });
});
