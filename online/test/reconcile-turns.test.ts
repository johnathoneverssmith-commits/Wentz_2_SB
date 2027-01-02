import { describe, expect, it } from "vitest";

import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { reconciliationIssues, rosterOf } from "@/state/reconciliation.ts";
import { reconciliationOnTheClock } from "@/state/reconciliationTurns.ts";

import { decideRelease, decideStaffFix } from "../src/decide.js";
import { autopilotAbsent, isTurnStage } from "../src/phases.js";

/** Rosters are squared after free agency one GM at a time. */
const league = () => {
  const s = createLeague(3, { ...DEFAULT_CONFIG, fantasyDraft: false });
  fillRosterGaps(s);
  const [a, b] = s.gms;
  Object.assign(a!, { isHuman: true, teamCode: "GB" });
  Object.assign(b!, { isHuman: true, teamCode: "KC" });
  for (const g of s.gms) s.readiness[g.id] = false;
  s.stage = "freeAgencySummary";
  const first = reconciliationOnTheClock(s)!;
  const [on, off] = first === "GB" ? [a!, b!] : [b!, a!];
  const actor = (g: typeof on) => ({ userId: "u", leagueId: "l", teamCode: g.teamCode, gmId: g.id });
  return { s, on, off, actor };
};

describe("roster turns after free agency", () => {
  it("lets only the GM on the clock change their roster", () => {
    const { s, on, off, actor } = league();
    const someone = (team: string) => rosterOf(s, team).filter((p) => p.overall < 70)[0]!.id;
    expect(() => decideRelease(s, actor(off), someone(off.teamCode))).toThrow(/turn/);
    expect(() => decideStaffFix(s, actor(off))).toThrow(/turn/);
    expect(() => decideRelease(s, actor(on), someone(on.teamCode))).not.toThrow();
  });

  it("passes the turn on a check-in, and ends after the last one", () => {
    const { s, on, off } = league();
    s.readiness[on.id] = true;
    expect(reconciliationOnTheClock(s)).toBe(off.teamCode);
    s.readiness[off.id] = true;
    expect(reconciliationOnTheClock(s)).toBeNull();
  });

  it("is on a turn clock, and the staff squares an absent GM's roster", () => {
    const { s, on, off } = league();
    expect(isTurnStage(s.stage)).toBe(true);
    for (const p of rosterOf(s, on.teamCode).filter((x) => x.position === "OG")) {
      p.nfl_team = "FA";
      p.free_agent = true;
      p.contract = null;
    }
    expect(autopilotAbsent(s)).toEqual([on.teamCode]);
    expect(reconciliationIssues(s, on.teamCode)).toEqual([]);
    expect(s.readiness[on.id]).toBe(true);
    expect(reconciliationOnTheClock(s)).toBe(off.teamCode);
  });
});
