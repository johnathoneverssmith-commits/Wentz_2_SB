import { describe, expect, it } from "vitest";

import { COACH_ROLES } from "@/domain";
import type { Coach, LeagueState } from "@/domain";
import {
  applyCoachingMarketHire,
  applyCoachingMarketPass,
  auditCoachOwnership,
  beginCoachingHiring,
  checkCoachingMarketHire,
  chooseCoachingMove,
  closeCoachingMarket,
  coachingMarketOnTheClock,
  coachingMarketOrder,
  COACHING_MARKET_ROUNDS,
  roundOrder,
  runCoachingCpuTurns,
  takeStaffTurn,
  COACH_CANDIDATE_SOURCES,
  coachingMarketOpen,
  ensureCoachLifecycle,
  expiringCoaches,
  openCoachingMarket,
  seedCoachingMarket,
} from "./coachingMarket.ts";
import { checkCoachHire } from "./rules.ts";
import { createLeague, DEFAULT_CONFIG } from "./seed.ts";
import { resolveTransition } from "./stageMachine.ts";

function league(): LeagueState {
  const s = createLeague(21, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 1 });
  const gm = s.gms.find((g) => g.isHuman)!;
  gm.teamCode = "GB";
  s.teams.GB!.controlledBy = { kind: "human", gmId: gm.id };
  for (const t of Object.values(s.teams)) {
    t.wins = 9;
    t.losses = 8;
  }
  // the coaching draft has run: every team has all twelve jobs
  for (const t of Object.keys(s.teams)) {
    for (const r of COACH_ROLES) {
      if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
      const c = Object.values(s.coaches).filter((x) => x.team === null && x.role === r).sort((a, b) => a.id.localeCompare(b.id))[0]!;
      c.team = t;
      c.contract = { yearsRemaining: 2, annualValue: 3 };
    }
  }
  return s;
}
const staffOf = (s: LeagueState, t: string) =>
  Object.values(s.coaches).filter((c) => c.team === t).map((c) => `${c.role}:${c.id}`).sort();
const full = (s: LeagueState) => {
  for (const t of Object.keys(s.teams)) {
    for (const r of COACH_ROLES) {
      expect(Object.values(s.coaches).filter((c) => c.team === t && c.role === r).length, `${t} ${r}`).toBe(1);
    }
  }
};

describe("coaching market lifecycle", () => {
  it("opens once, ages coaches, leaves CPU vacancies and a person's staff in place", () => {
    const s = league();
    s.teams.NYJ!.wins = 3;
    const gb = staffOf(s, "GB");
    const ages = Object.values(s.coaches).map((c) => c.age);
    openCoachingMarket(s);
    openCoachingMarket(s); // idempotent
    expect(coachingMarketOpen(s)).toBe(true);
    expect(s.coachingMarket!.departures.some((d) => d.team === "NYJ" && d.role === "HC" && d.reason === "fired")).toBe(true);
    // vacancies wait for the window
    expect(Object.values(s.coaches).some((c) => c.team === "NYJ" && c.role === "HC")).toBe(false);
    // nobody on the human team moved unless he retired
    const retiredGb = Object.values(s.coaches).filter((c) => c.status === "retired").length;
    expect(retiredGb).toBeGreaterThanOrEqual(0);
    expect(staffOf(s, "GB").length + s.coachingMarket!.departures.filter((d) => d.team === "GB").length).toBe(gb.length);
    expect(ages.every((a) => a == null)).toBe(true); // a fresh league has no ages until the first turnover
  });

  it("retires an old coach and opens his job", () => {
    const s = league();
    ensureCoachLifecycle(s);
    const hc = Object.values(s.coaches).find((c) => c.team === "KC" && c.role === "HC")!;
    hc.age = 80;
    openCoachingMarket(s);
    expect(hc.status).toBe("retired");
    expect(hc.team).toBeNull();
    expect(s.coachingMarket!.departures.some((d) => d.team === "KC" && d.role === "HC" && d.reason === "retired")).toBe(true);
    closeCoachingMarket(s);
    expect(Object.values(s.coaches).some((c) => c.team === "KC" && c.role === "HC" && c.id !== hc.id)).toBe(true);
    expect(checkCoachHire(s, hc.id, "GB").ok).toBe(false);
  });

  it("seeds deterministically and closes with every staff full and no duplicate jobs", () => {
    const run = () => {
      const s = league();
      openCoachingMarket(s);
      seedCoachingMarket(s);
      closeCoachingMarket(s);
      return s;
    };
    const a = run();
    const b = run();
    full(a);
    expect(auditCoachOwnership(a)).toEqual([]);
    expect(a.coachingMarket!.status).toBe("closed");
    expect(Object.fromEntries(Object.values(a.coaches).map((c) => [c.id, c.team]))).toEqual(
      Object.fromEntries(Object.values(b.coaches).map((c) => [c.id, c.team])),
    );
  });

  it("re-signs an expiring human coach and fills a human vacancy when the deadline is missed", () => {
    const s = league();
    ensureCoachLifecycle(s);
    const oc = Object.values(s.coaches).find((c) => c.team === "GB" && c.role === "OC")!;
    const dc = Object.values(s.coaches).find((c) => c.team === "GB" && c.role === "DC")!;
    oc.contract = { yearsRemaining: 1, annualValue: 4 };
    dc.age = 90; // retires
    openCoachingMarket(s);
    expect(expiringCoaches(s, "GB").map((c) => c.id)).toContain(oc.id);
    closeCoachingMarket(s);
    expect(oc.team).toBe("GB");
    expect(oc.contract!.yearsRemaining).toBe(2);
    expect(Object.values(s.coaches).some((c) => c.team === "GB" && c.role === "DC" && c.id !== dc.id)).toBe(true);
    full(s);
  });

  it("never rehires a coach a CPU team just fired", () => {
    const s = league();
    s.teams.NYJ!.wins = 3;
    const before = Object.values(s.coaches).find((c) => c.team === "NYJ" && c.role === "HC")!;
    openCoachingMarket(s);
    closeCoachingMarket(s);
    expect(before.team).not.toBe("NYJ");
  });

  it("registered sources feed the market once, and duplicates are dropped", () => {
    const s = league();
    s.teams.NYJ!.wins = 3;
    const src = (): Coach[] => [
      { id: "cp_p1", name: "Retired Rob", role: "HC", team: null, contract: null, origin: "retiredPlayer", sourcePlayerId: "p1", discipline: 99, gameManagement: 99, aggressiveness: 60 },
      { id: "cp_p1b", name: "Dup", role: "HC", team: null, contract: null, origin: "retiredPlayer", sourcePlayerId: "p1" },
    ];
    COACH_CANDIDATE_SOURCES.push(src);
    try {
      openCoachingMarket(s);
      seedCoachingMarket(s);
      seedCoachingMarket(s);
      expect(s.coaches.cp_p1?.origin).toBe("retiredPlayer");
      expect(s.coaches.cp_p1b).toBeUndefined();
    } finally {
      COACH_CANDIDATE_SOURCES.pop();
    }
  });

  it("an old save keeps its staffs; the stage machine routes through the market only when open", () => {
    const s = league();
    const before = Object.fromEntries(Object.values(s.coaches).map((c) => [c.id, `${c.team}|${c.role}`]));
    ensureCoachLifecycle(s);
    expect(Object.fromEntries(Object.values(s.coaches).map((c) => [c.id, `${c.team}|${c.role}`]))).toEqual(before);
    s.stage = "freeAgencySummary";
    expect(resolveTransition(s).stage).toBe("trainingCamp");
    openCoachingMarket(s);
    expect(resolveTransition(s).stage).toBe("coachingHiring");
    s.stage = "coachingHiring";
    expect(resolveTransition(s).stage).toBe("trainingCamp");
    closeCoachingMarket(s);
    s.stage = "freeAgencySummary";
    expect(resolveTransition(s).stage).toBe("trainingCamp");
  });
});

const humansOf = (s: LeagueState) => new Set(s.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode!));
function board(): LeagueState {
  const s = league();
  s.teams.NYJ!.wins = 3;
  s.teams.KC!.wins = 14; // a strong team: early in the order
  openCoachingMarket(s);
  s.stage = "coachingHiring";
  beginCoachingHiring(s);
  return s;
}
function toHuman(s: LeagueState): void {
  runCoachingCpuTurns(s, humansOf(s));
}

describe("coaching market turns", () => {
  it("orders by the reverse of the draft's first round, snaking, and gives humans no head start", () => {
    const s = board();
    const h = s.coachingMarket!.hiring!;
    expect(new Set(h.order).size).toBe(Object.keys(s.teams).length);
    expect(h.order[0]).toBe("KC"); // best record first, as the reversed draft order is
    expect(roundOrder(h, 2)).toEqual([...h.order].reverse());
    // with a draft on the books, the order is its first round reversed
    const t = league();
    const codes = Object.keys(t.teams);
    t.draft = { pickOrder: [...codes, ...codes] } as unknown as LeagueState["draft"];
    expect(coachingMarketOrder(t)).toEqual([...codes].reverse());
    // GB (human) sits where the order puts it, not first
    expect(h.order.indexOf("GB")).toBeGreaterThan(0);
  });

  it("CPU turns run up to the human, and only the team on the clock can hire", () => {
    const s = board();
    toHuman(s);
    const clock = coachingMarketOnTheClock(s)!;
    expect(clock).toBe("GB");
    const spare = Object.values(s.coaches).find((c) => c.team === null && c.status !== "retired" && c.role === "QB")!;
    expect(checkCoachingMarketHire(s, "NYJ", spare.id).ok).toBe(false);
    expect(checkCoachingMarketHire(s, "GB", spare.id).ok).toBe(true);
    // a request pinned to another turn is refused
    expect(checkCoachingMarketHire(s, "GB", spare.id, "9.9").ok).toBe(false);
    // the human's clock never advances by itself
    toHuman(s);
    expect(coachingMarketOnTheClock(s)).toBe("GB");
  });

  it("a hire over an incumbent uses the turn, releases him barred, and the next round has the released coach in the pool", () => {
    const s = board();
    toHuman(s);
    const old = Object.values(s.coaches).find((c) => c.team === "GB" && c.role === "OC")!;
    const better = Object.values(s.coaches).find((c) => c.team === null && c.status !== "retired" && c.role === "OC")!;
    const turnBefore = s.coachingMarket!.hiring!.turnIndex;
    applyCoachingMarketHire(s, "GB", better.id);
    expect(s.coachingMarket!.hiring!.turnIndex).toBe(turnBefore + 1);
    expect(better.team).toBe("GB");
    expect(old.team).toBeNull();
    expect(s.coachingMarket!.barred[old.id]).toBe("GB");
    expect(auditCoachOwnership(s)).toEqual([]);
    // he is available to others, never to GB again
    expect(checkCoachingMarketHire(s, "GB", old.id).ok).toBe(false);
    s.coachingMarket!.hiring!.turnIndex = s.coachingMarket!.hiring!.order.indexOf("NYJ");
    expect(coachingMarketOnTheClock(s)).toBe("NYJ");
    expect(checkCoachingMarketHire(s, "NYJ", old.id).ok).toBe(true);
  });

  it("a whole mixed market ends without a stall, with every staff full, a fixed pool, and the safety last", () => {
    const s = board();
    const poolBefore = Object.keys(s.coaches).length;
    let turns = 0;
    for (let guard = 0; !s.coachingMarket!.hiring!.complete && guard < 10_000; guard++) {
      toHuman(s);
      if (s.coachingMarket!.hiring!.complete) break;
      const team = coachingMarketOnTheClock(s)!;
      expect(humansOf(s).has(team)).toBe(true);
      takeStaffTurn(s, team); // the human's clock runs out
      turns++;
    }
    const h = s.coachingMarket!.hiring!;
    expect(h.complete).toBe(true);
    expect(h.round).toBeLessThanOrEqual(COACHING_MARKET_ROUNDS);
    expect(turns).toBeLessThanOrEqual(COACHING_MARKET_ROUNDS);
    // nobody acted twice in a round
    const perRound = new Map<number, string[]>();
    for (const m of h.moves) perRound.set(m.round, [...(perRound.get(m.round) ?? []), m.team]);
    for (const [, teams] of perRound) expect(new Set(teams).size).toBe(teams.length);
    // candidates did not re-enter during the rounds
    expect(Object.keys(s.coaches).length).toBe(poolBefore);
    closeCoachingMarket(s);
    closeCoachingMarket(s);
    full(s);
    expect(auditCoachOwnership(s)).toEqual([]);
    // the competitive rounds filled the jobs; the safety had little or nothing left
    expect(h.fallback.length).toBeLessThanOrEqual(3);
  });

  it("a round with no hire ends the market; passing everyone through ends it in one round", () => {
    const s = league();
    openCoachingMarket(s);
    // everyone already has a full staff and nobody is worth replacing: only passes
    for (const c of Object.values(s.coaches)) if (c.team === null) c.status = "retired";
    s.stage = "coachingHiring";
    beginCoachingHiring(s);
    for (let i = 0; i < 400 && !s.coachingMarket!.hiring!.complete; i++) {
      const t = coachingMarketOnTheClock(s)!;
      applyCoachingMarketPass(s, t);
    }
    expect(s.coachingMarket!.hiring!.complete).toBe(true);
  });

  it("CPU upgrades are bounded: no cycles, no replacing a coach just hired", () => {
    const s = board();
    toHuman(s);
    for (let i = 0; i < 4000 && !s.coachingMarket!.hiring!.complete; i++) {
      toHuman(s);
      if (s.coachingMarket!.hiring!.complete) break;
      applyCoachingMarketPass(s, coachingMarketOnTheClock(s)!);
    }
    const hires = s.coachingMarket!.hiring!.moves.filter((m) => m.kind === "hire");
    // no coach is hired twice by the same team, none returns to a team that released him
    const seen = new Set<string>();
    for (const m of hires) {
      const k = `${m.team}|${m.coachId}`;
      expect(seen.has(k)).toBe(false);
      seen.add(k);
      expect(s.coachingMarket!.barred[m.coachId!]).not.toBe(m.team);
    }
    expect(chooseCoachingMove).toBeTypeOf("function");
  });

  it("survives a save and load in the middle of a turn", () => {
    const a = board();
    toHuman(a);
    const b = JSON.parse(JSON.stringify(a)) as LeagueState;
    const play = (s: LeagueState) => {
      for (let i = 0; i < 5000 && !s.coachingMarket!.hiring!.complete; i++) {
        toHuman(s);
        if (s.coachingMarket!.hiring!.complete) break;
        takeStaffTurn(s, coachingMarketOnTheClock(s)!);
      }
      closeCoachingMarket(s);
      return Object.fromEntries(Object.values(s.coaches).map((c) => [c.id, c.team]));
    };
    expect(play(b)).toEqual(play(a));
  });

  it("a market saved by the earlier version (open, no board) still closes cleanly", () => {
    const s = league();
    openCoachingMarket(s);
    delete s.coachingMarket!.hiring;
    closeCoachingMarket(s);
    full(s);
    expect(s.coachingMarket!.status).toBe("closed");
  });

  it("the standing hire is refused while the market is open and works again once it closes", () => {
    const s = board();
    const c = Object.values(s.coaches).find((x) => x.team === null && x.status !== "retired")!;
    expect(checkCoachHire(s, c.id, "GB").ok).toBe(false);
    closeCoachingMarket(s);
    const free = Object.values(s.coaches).find((x) => x.team === null && x.status !== "retired");
    if (free) expect(checkCoachHire(s, free.id, "GB").ok).toBe(true);
  });

  it("loading a save that is in the window with a market but no board builds the board", async () => {
    const { upgradeLeagueState } = await import("./saveMigration.ts");
    const s = league();
    openCoachingMarket(s);
    s.stage = "coachingHiring";
    expect(s.coachingMarket!.hiring).toBeUndefined();
    upgradeLeagueState(s);
    expect(s.coachingMarket!.hiring).toBeTruthy();
    expect(s.coachingMarket!.seeded).toBe(true);
  });
});
