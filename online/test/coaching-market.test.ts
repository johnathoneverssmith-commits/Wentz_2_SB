import { describe, expect, it } from "vitest";

import { COACH_ROLES } from "@/domain";
import type { LeagueState } from "@/domain";
import { auditCoachOwnership, coachingMarketOnTheClock, coachingTurnToken, openCoachingMarket } from "@/state/coachingMarket.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";
import { decideCoachHire, decideCoachingMarketTurn, runPendingCpuTurns, type Actor } from "../src/decide.js";
import { advanceStage, autopilotAbsent, isTurnStage, turnKey } from "../src/phases.js";

function marketLeague(): { s: LeagueState; act: Record<string, Actor> } {
  const s = createLeague(33, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 2, draftHumanRounds: 1 });
  s.gms[0]!.teamCode = "KC";
  s.gms[1]!.teamCode = "BUF";
  for (const g of s.gms.slice(2)) g.isHuman = false;
  for (const g of s.gms.slice(0, 2)) g.isHuman = true;
  for (const t of Object.values(s.teams)) {
    t.wins = 9;
    t.losses = 8;
  }
  // the coaching draft has run: all twelve jobs filled
  for (const t of Object.keys(s.teams)) {
    for (const r of COACH_ROLES) {
      if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
      const c = Object.values(s.coaches).filter((x) => x.team === null && x.role === r).sort((a, b) => a.id.localeCompare(b.id))[0]!;
      c.team = t;
      c.contract = { yearsRemaining: 2, annualValue: 3 };
    }
  }
  s.teams.NYJ!.wins = 2;
  openCoachingMarket(s);
  s.stage = "freeAgencySummary";
  advanceStage(s); // -> coachingHiring: the board opens and CPU teams ahead of the first human act
  const actor = (i: number, teamCode: string): Actor => ({ userId: `u${i}`, leagueId: "L", teamCode, gmId: s.gms[i]!.id });
  return { s, act: { KC: actor(0, "KC"), BUF: actor(1, "BUF") } };
}
const spare = (s: LeagueState, role: string) => Object.values(s.coaches).find((c) => c.team === null && c.status !== "retired" && c.role === role)!;

describe("online coaching market", () => {
  it("is a turn stage: the board opens with the CPU teams ahead of the first human already played", () => {
    const { s } = marketLeague();
    expect(s.stage).toBe("coachingHiring");
    expect(isTurnStage(s.stage)).toBe(true);
    const clock = coachingMarketOnTheClock(s)!;
    expect(["KC", "BUF"]).toContain(clock);
    expect(s.coachingMarket!.hiring!.moves.length).toBeGreaterThan(0);
  });

  it("only the team on the clock may act; a wrong turn changes nothing", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    const other = clock === "KC" ? "BUF" : "KC";
    const coach = spare(s, "OC");
    expect(() => decideCoachingMarketTurn(s, act[other]!, { coachId: coach.id })).toThrow(/turn/);
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { coachId: coach.id, turn: "0.0" })).toThrow(/earlier turn/);
    expect(coach.team).toBeNull();
    // the standing hire is closed while the market is open
    expect(() => decideCoachHire(s, act[clock]!, coach.id)).toThrow(/market is open/);
  });

  it("a request that names neither a coach nor a pass is refused and does not spend the turn", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    const token = coachingTurnToken(s);
    const movesBefore = s.coachingMarket!.hiring!.moves.length;
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { turn: token })).toThrow(/which coach|pass/i);
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { pass: false, turn: token })).toThrow(/which coach|pass/i);
    expect(s.coachingMarket!.hiring!.moves.length).toBe(movesBefore);
    expect(coachingTurnToken(s)).toBe(token);
  });

  it("a turn token is scoped to its market: a request from an earlier offseason is refused even when team, coach, round and turn match", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    const coach = spare(s, "OC");
    const lastYears = coachingTurnToken(s);
    expect(lastYears).toMatch(/^m\d+\.\d+\.\d+$/);
    // the next offseason's market, in the identical position (same round, turn index, team on the clock)
    s.coachingMarket!.season += 1;
    const h = s.coachingMarket!.hiring!;
    expect(`${h.round}.${h.turnIndex}`).toBe(lastYears.split(".").slice(1).join("."));
    expect(coachingMarketOnTheClock(s)).toBe(clock);
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { coachId: coach.id, turn: lastYears })).toThrow(/earlier turn/);
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { pass: true, turn: lastYears })).toThrow(/earlier turn/);
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { coachId: coach.id })).toThrow(/earlier turn/); // no token at all
    expect(coach.team).toBeNull();
    decideCoachingMarketTurn(s, act[clock]!, { coachId: coach.id, turn: coachingTurnToken(s) });
    expect(coach.team).toBe(clock);
  });

  it("a hire uses the turn, the CPU plays on to the next person, and a repeat of the same click is refused", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    const coach = spare(s, "OC");
    const token = coachingTurnToken(s);
    decideCoachingMarketTurn(s, act[clock]!, { coachId: coach.id, turn: token });
    expect(coach.team).toBe(clock);
    expect(coachingTurnToken(s)).not.toBe(token);
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { coachId: coach.id, turn: token })).toThrow();
    expect(auditCoachOwnership(s)).toEqual([]);
  });

  it("a timed-out GM's staff takes the turn (AI takeover), and the market always finishes with full staffs", () => {
    const { s } = marketLeague();
    const k0 = turnKey(s);
    let guard = 0;
    while (s.stage === "coachingHiring" && guard++ < 200) {
      const played = autopilotAbsent(s);
      expect(played.length).toBeGreaterThan(0); // never a stall: someone's turn was taken
      expect(turnKey(s)).not.toBe(k0);
    }
    expect(s.stage).toBe("trainingCamp");
    expect(s.coachingMarket!.status).toBe("closed");
    for (const t of Object.keys(s.teams)) {
      for (const r of COACH_ROLES) {
        expect(Object.values(s.coaches).filter((c) => c.team === t && c.role === r).length, `${t} ${r}`).toBe(1);
      }
    }
    expect(auditCoachOwnership(s)).toEqual([]);
  });

  it("a commissioner pushing the stage on plays out the rest, then the safety fills any gap", () => {
    const { s } = marketLeague();
    const out = advanceStage(s);
    expect(out.moved).toBe(true);
    expect(s.stage).toBe("trainingCamp");
    expect(s.coachingMarket!.status).toBe("closed");
    expect(auditCoachOwnership(s)).toEqual([]);
    expect(runPendingCpuTurns(s)).toBe(false);
  });

  it("a seat reopened on the clock is a CPU turn nothing else would prompt", () => {
    const { s } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    s.gms.find((g) => g.teamCode === clock)!.isHuman = false;
    runPendingCpuTurns(s);
    expect(coachingMarketOnTheClock(s)).not.toBe(clock);
  });
});
