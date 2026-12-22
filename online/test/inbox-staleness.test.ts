import { describe, expect, it } from "vitest";

import { COACH_ROLES, type LeagueState } from "@/domain";
import { beginCoachingHiring, coachingMarketOnTheClock, openCoachingMarket, runCoachingCpuTurns } from "@/state/coachingMarket.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";

import { factsFromState, itemsFor } from "../src/inbox.js";
import { attentionOf, nudgesFor } from "../src/push.js";

/** What a GM is told is waiting on them must follow the league's real state (inbox.ts, push.ts). */
function coachingLeague(): LeagueState {
  const s = createLeague(21, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 2 });
  s.gms[0]!.teamCode = "KC";
  s.gms[1]!.teamCode = "GB";
  for (const g of s.gms.slice(0, 2)) g.isHuman = true;
  for (const g of s.gms.slice(2)) g.isHuman = false;
  for (const t of Object.values(s.teams)) {
    t.wins = 9;
    t.losses = 8;
  }
  for (const t of Object.keys(s.teams)) {
    for (const r of COACH_ROLES) {
      if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
      const c = Object.values(s.coaches).filter((x) => x.team === null && x.role === r).sort((a, b) => a.id.localeCompare(b.id))[0]!;
      c.team = t;
      c.contract = { yearsRemaining: 2, annualValue: 3 };
    }
  }
  openCoachingMarket(s);
  s.stage = "coachingHiring";
  beginCoachingHiring(s);
  runCoachingCpuTurns(s, new Set(["KC", "GB"]));
  return s;
}

describe("push nudges follow the same turns the inbox shows", () => {
  it("nudges the GM whose turn it becomes in the coaching market", () => {
    const s = coachingLeague();
    const up = coachingMarketOnTheClock(s);
    expect(up === "KC" || up === "GB").toBe(true);
    // before: the market was not open for anybody
    const before = attentionOf({ ...structuredClone(s), stage: "trainingCamp" } as LeagueState);
    const n = nudgesFor("L", "League", before, attentionOf(s), s);
    expect([...n.keys()]).toEqual([up]);
    expect(n.get(up!)!.title).toMatch(/Your turn/);
  });
});

describe("the inbox of a league that cannot move", () => {
  it("says the league is paused instead of asking for check-ins and turns that will be refused", () => {
    const s = coachingLeague();
    s.pause = { at: new Date().toISOString(), by: "u", remainingMs: null };
    const up = coachingMarketOnTheClock(s)!;
    const gm = s.gms.find((g) => g.teamCode === up)!;
    const items = itemsFor(factsFromState(s, up, gm.id));
    expect(items.map((i) => i.title)).toEqual([expect.stringMatching(/paused/i)]);
  });

  it("tells a GM at the job review what the stage asks, not the generic check-in line", () => {
    const s = coachingLeague();
    s.stage = "offseasonHotSeat";
    const items = itemsFor(factsFromState(s, "KC", s.gms[0]!.id));
    const ready = items.find((i) => i.kind === "ready")!;
    expect(ready.title).toMatch(/job|fired|review/i);
  });
});
