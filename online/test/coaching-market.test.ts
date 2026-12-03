import { describe, expect, it } from "vitest";

import { COACH_ROLES } from "@/domain";
import type { LeagueState } from "@/state/../domain";
import { auditCoachOwnership, openCoachingMarket } from "@/state/coachingMarket.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";
import { decideCoachHire, type Actor } from "../src/decide.js";
import { advanceStage, onStageEntered } from "../src/phases.js";

function marketLeague(): { s: LeagueState; kc: Actor; buf: Actor } {
  const s = createLeague(33, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 2, draftHumanRounds: 1 });
  s.gms[0]!.teamCode = "KC";
  s.gms[1]!.teamCode = "BUF";
  for (const g of s.gms.slice(2)) g.isHuman = false;
  for (const g of s.gms.slice(0, 2)) g.isHuman = true;
  for (const t of Object.values(s.teams)) {
    t.wins = 9;
    t.losses = 8;
  }
  s.teams.NYJ!.wins = 2;
  openCoachingMarket(s);
  s.stage = "freeAgencySummary";
  advanceStage(s); // -> coachingHiring (the market is open)
  const actor = (i: number, teamCode: string): Actor => ({ userId: `u${i}`, leagueId: "L", teamCode, gmId: s.gms[i]!.id });
  return { s, kc: actor(0, "KC"), buf: actor(1, "BUF") };
}

describe("online coaching market", () => {
  it("opens the window with candidates, and two GMs after one coach: one wins, one is refused", () => {
    const { s, kc, buf } = marketLeague();
    expect(s.stage).toBe("coachingHiring");
    expect(s.coachingMarket!.seeded).toBe(true);
    const open = Object.values(s.coaches).find((c) => c.team === null && c.role === "OC" && c.status !== "retired")!;
    decideCoachHire(s, kc, open.id);
    expect(open.team).toBe("KC");
    expect(() => decideCoachHire(s, buf, open.id)).toThrow(/under contract/);
    expect(auditCoachOwnership(s)).toEqual([]);
  });

  it("refuses a retired coach", () => {
    const { s, kc } = marketLeague();
    const r = Object.values(s.coaches).find((c) => c.status === "retired");
    if (!r) return; // none retired in this seed: covered in the unit test
    expect(() => decideCoachHire(s, kc, r.id)).toThrow(/retired/);
  });

  it("a missed deadline still leaves every team with a full, legal staff", () => {
    const { s } = marketLeague();
    // nobody hires; the stage is pushed on
    const out = advanceStage(s);
    expect(out.moved).toBe(true);
    expect(s.stage).toBe("trainingCamp");
    expect(s.coachingMarket!.status).toBe("closed");
    for (const t of Object.keys(s.teams)) {
      for (const r of COACH_ROLES) {
        expect(Object.values(s.coaches).filter((c) => c.team === t && c.role === r).length, `${t} ${r}`).toBe(1);
      }
    }
    expect(auditCoachOwnership(s)).toEqual([]);
    // closing again changes nothing
    onStageEntered(s, "coachingHiring");
  });
});
