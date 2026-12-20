import { describe, expect, it } from "vitest";

import { COACH_ROLES } from "@/domain";
import type { LeagueState } from "@/domain";
import { auditCoachOwnership, coachingMarketOnTheClock, coachingTurnToken, marketSummaryFor, openCoachingMarket } from "@/state/coachingMarket.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";
import { decideCoachingMarketTurn, decideDelegateMarket, decideResumeMarket, type Actor } from "../src/decide.js";
import { advanceStage, autopilotAbsent } from "../src/phases.js";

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


const other = (c: string) => (c === "KC" ? "BUF" : "KC");

describe("coaching market: let staff handle the market", () => {
  it("takes only the delegating GM's turns; the other human stays on their own clock", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    const me = act[other(clock)]!;
    // delegate while it is NOT my turn: nothing is spent, I am marked
    const ev = decideDelegateMarket(s, me);
    expect(ev.events[0]!.kind).toBe("coach.market.delegated");
    expect(s.coachingMarket!.delegated).toEqual([me.teamCode]);
    expect(coachingMarketOnTheClock(s)).toBe(clock);
    // the other GM plays a pass; the CPU teams and my staff play on to the other GM's next turn
    decideCoachingMarketTurn(s, act[clock]!, { pass: true, turn: coachingTurnToken(s) });
    const h = s.coachingMarket!.hiring!;
    expect(h.moves.some((m) => m.team === me.teamCode && m.by === "staff")).toBe(true);
    expect(h.moves.filter((m) => m.team === me.teamCode).every((m) => m.by === "staff")).toBe(true);
    if (!h.complete) expect(coachingMarketOnTheClock(s)).toBe(clock);
  });

  it("delegating on my own turn plays it now, in the same action, exactly once", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    const token = coachingTurnToken(s);
    const before = s.coachingMarket!.hiring!.moves.filter((m) => m.team === clock).length;
    decideDelegateMarket(s, act[clock]!);
    const mine = s.coachingMarket!.hiring!.moves.filter((m) => m.team === clock);
    expect(mine.length).toBe(before + 1); // my turn, once; the other human is next, so the staff stops there
    expect(coachingMarketOnTheClock(s)).toBe(other(clock));
    expect(mine[mine.length - 1]!.by).toBe("staff");
    // a repeated click changes nothing; the stale manual click for the turn already played is refused
    const n = s.coachingMarket!.hiring!.moves.length;
    expect(decideDelegateMarket(s, act[clock]!).unchanged).toBe(true);
    expect(s.coachingMarket!.hiring!.moves.length).toBe(n);
    expect(() => decideCoachingMarketTurn(s, act[clock]!, { pass: true, turn: token })).toThrow(/turn|earlier|running/i);
    expect(s.coachingMarket!.hiring!.moves.length).toBe(n);
  });

  it("both GMs delegating finishes the market with full, legal staffs and moves on", () => {
    const { s, act } = marketLeague();
    decideDelegateMarket(s, act.KC!);
    expect(s.stage).toBe("coachingHiring");
    decideDelegateMarket(s, act.BUF!);
    expect(s.coachingMarket!.hiring!.complete).toBe(true);
    expect(s.stage).not.toBe("coachingHiring");
    expect(auditCoachOwnership(s)).toEqual([]);
    for (const t of ["KC", "BUF"]) for (const r of COACH_ROLES) expect(Object.values(s.coaches).some((c) => c.team === t && c.role === r)).toBe(true);
    // a staff turn never spends a team twice in a round
    const h = s.coachingMarket!.hiring!;
    for (let r = 1; r <= h.round; r++) {
      const per: Record<string, number> = {};
      // moves are logged in order; count per (round) via the log's round field
      for (const m of h.moves.filter((x) => x.round === r)) per[m.team] = (per[m.team] ?? 0) + 1;
      for (const n of Object.values(per)) expect(n).toBe(1);
    }
  });

  it("can be taken back: the next turn is the GM's own", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    const me = act[other(clock)]!;
    decideDelegateMarket(s, me);
    expect(decideResumeMarket(s, me).events[0]!.kind).toBe("coach.market.resumed");
    expect(s.coachingMarket!.delegated).toEqual([]);
    expect(decideResumeMarket(s, me).unchanged).toBe(true);
    decideCoachingMarketTurn(s, act[clock]!, { pass: true, turn: coachingTurnToken(s) });
    expect(coachingMarketOnTheClock(s)).toBe(me.teamCode);
    expect(s.coachingMarket!.hiring!.moves.filter((m) => m.team === me.teamCode && m.by === "staff").length).toBe(0);
  });

  it("survives a save and reload, and the sweep does not double-spend a delegated team", () => {
    const { s, act } = marketLeague();
    const clock = coachingMarketOnTheClock(s)!;
    decideDelegateMarket(s, act[other(clock)]!);
    const reloaded = JSON.parse(JSON.stringify(s)) as LeagueState;
    expect(reloaded.coachingMarket!.delegated).toEqual([other(clock)]);
    const n = reloaded.coachingMarket!.hiring!.moves.length;
    autopilotAbsent(reloaded);
    const moves = reloaded.coachingMarket!.hiring!.moves;
    // the sweep took the quiet GM's turn only; every move after n is the clock team's or the delegated team's, once per round
    const seen = new Set<string>();
    for (const m of moves.slice(n)) {
      const key = `${m.round}.${m.team}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it("is refused outside a running market", () => {
    const { s, act } = marketLeague();
    s.stage = "trainingCamp";
    expect(() => decideDelegateMarket(s, act.KC!)).toThrow(/isn't running/);
    expect(() => decideResumeMarket(s, act.KC!)).toThrow(/isn't running/);
  });

  it("the closing summary reports the viewer's hires, departures and fallback fills", () => {
    const { s, act } = marketLeague();
    decideDelegateMarket(s, act.KC!);
    decideDelegateMarket(s, act.BUF!);
    const sum = marketSummaryFor(s, "KC")!;
    expect(sum).toBeDefined();
    expect(sum.staff.every((x) => x.name !== null)).toBe(true);
    expect(sum.hires.length + sum.passes).toBe(s.coachingMarket!.hiring!.moves.filter((m) => m.team === "KC").length);
    expect(sum.staffTurns).toBe(s.coachingMarket!.hiring!.moves.filter((m) => m.team === "KC" && m.by === "staff").length);
    expect(sum.fallback.length).toBe(s.coachingMarket!.hiring!.fallback.filter((f) => f.team === "KC").length);
    // not available while the market is still open
    const open = marketLeague();
    expect(marketSummaryFor(open.s, "KC")).toBeUndefined();
  });
});
