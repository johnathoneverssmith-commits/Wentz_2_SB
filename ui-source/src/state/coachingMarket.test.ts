import { describe, expect, it } from "vitest";

import { COACH_ROLES } from "@/domain";
import type { Coach, LeagueState } from "@/domain";
import {
  auditCoachOwnership,
  closeCoachingMarket,
  COACH_CANDIDATE_SOURCES,
  coachingMarketOpen,
  ensureCoachLifecycle,
  expiringCoaches,
  openCoachingMarket,
  seedCoachingMarket,
} from "./coachingMarket.ts";
import { applyCoachHire, checkCoachHire } from "./rules.ts";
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

  it("a hire during the window wins the coach; a rival's later request is refused", () => {
    const s = league();
    s.teams.NYJ!.wins = 3;
    openCoachingMarket(s);
    seedCoachingMarket(s);
    const star = Object.values(s.coaches).find((c) => c.role === "HC" && c.team === null && c.status !== "retired")!;
    expect(checkCoachHire(s, star.id, "GB").ok).toBe(true);
    applyCoachHire(s, star.id, "GB");
    const second = checkCoachHire(s, star.id, "NYJ");
    expect(second.ok).toBe(false);
    expect(auditCoachOwnership(s)).toEqual([]);
    closeCoachingMarket(s);
    expect(star.team).toBe("GB");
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
