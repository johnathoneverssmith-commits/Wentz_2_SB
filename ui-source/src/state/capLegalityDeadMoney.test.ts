import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";

import { commitmentsBySeason, extendContract, extensionAsk } from "./contracts.ts";
import { capBooked, capUsed, planStaffTrim, reconcileCpuTeam, reconciliationIssues, rosterOf } from "./reconciliation.ts";
import { capUsedOf, createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";

/**
 * DEAD MONEY IS CAP. A team whose contracts fit but whose contracts plus dead money do not is over the cap: the
 * reconciliation gate flags it, the staff and CPU trims count it when deciding how much to cut, and a multi-year signing
 * or extension check sees the obligations a release booked for the later years. One figure, `capBooked` (= `capUsedOf`).
 * (The deliberately illegal windows -- trade deadline, rookie draft, both free-agency periods -- are not hard stops here:
 * this is the figure reconciliation checks at their end.)
 */
function league(): LeagueState {
  const s = createLeague(61, { ...DEFAULT_CONFIG, humanGmCount: 1, fantasyDraft: false });
  fillRosterGaps(s);
  s.gms[0]!.isHuman = true;
  s.gms[0]!.teamCode = "GB";
  recomputeTeamRatings(s);
  return s;
}
/** GB's contracts fit with `slack` $M to spare, then `dead` $M of dead money tips it over */
function burden(s: LeagueState, slack: number, dead: number): void {
  const t = s.teams.GB!;
  t.cap.dead = 0;
  t.cap.deadLater = [];
  t.cap.total = capUsedOf(s, "GB") + slack;
  t.cap.dead = dead;
  recomputeTeamRatings(s);
}

describe("reconciliation counts dead money", () => {
  it("a team whose contracts fit but whose contracts and dead money do not is flagged over the cap", () => {
    const s = league();
    burden(s, 2, 6);
    const t = s.teams.GB!;
    expect(capUsed(s, "GB")).toBeLessThan(t.cap.total); // the contracts alone fit
    expect(capBooked(s, "GB")).toBeCloseTo(t.cap.total + 4, 1);
    const issue = reconciliationIssues(s, "GB").find((i) => i.kind === "cap");
    expect(issue?.message).toMatch(/\$4\.0M over the salary cap/);
    expect(issue?.message).toMatch(/dead money/);
  });

  it("a team with dead money but room to spare is still legal", () => {
    const s = league();
    burden(s, 20, 6);
    expect(reconciliationIssues(s, "GB").some((i) => i.kind === "cap")).toBe(false);
  });

  it("the staff's plan and the CPU's own trim cut the same players, to the same legal figure, for the same team", () => {
    const a = league();
    burden(a, 1, 9);
    const b = league();
    burden(b, 1, 9);
    const planned = planStaffTrim(a, "GB");
    expect(planned.length).toBeGreaterThan(0);
    expect(a.teams.GB!.cap.dead).toBe(9); // the plan is side-effect free
    reconcileCpuTeam(b, "GB");
    const cpuCut = rosterOf(a, "GB").length - rosterOf(b, "GB").length;
    expect(cpuCut).toBeGreaterThanOrEqual(planned.length);
    // the same cuts, in the same order, then the CPU's loop stops where the plan's did
    for (const p of planned) expect(b.players[p.id]!.free_agent).toBe(true);
    recomputeTeamRatings(b);
    expect(reconciliationIssues(b, "GB").some((i) => i.kind === "cap")).toBe(false);
    expect(capBooked(b, "GB")).toBeLessThanOrEqual(b.teams.GB!.cap.total + 1e-6);
  });

  it("a trim that ignores dead money would stop too early: the plan cuts more with the burden than without", () => {
    const light = league();
    burden(light, -3, 0);
    const heavy = league();
    burden(heavy, -3, 8);
    expect(planStaffTrim(heavy, "GB").length).toBeGreaterThan(planStaffTrim(light, "GB").length);
  });
});

describe("later-year obligations bind multi-year decisions", () => {
  it("commitmentsBySeason carries each deadLater slot into its year", () => {
    const s = league();
    const base = commitmentsBySeason(s, "GB");
    s.teams.GB!.cap.deadLater = [3, 5];
    const now = commitmentsBySeason(s, "GB");
    expect(now[1]! - (base[1] ?? 0)).toBeCloseTo(3, 1);
    expect(now[2]! - (base[2] ?? 0)).toBeCloseTo(5, 1);
    expect(now[0]).toBe(base[0]); // this year's dead money is in the cap figure, not this row
  });

  it("an extension that fits next year but not the year a release's dead money lands in is refused", () => {
    const s = league();
    const p = Object.values(s.players).find((x) => x.nfl_team === "GB" && !x.retired && (x.contract?.cap_hit_by_year[0] ?? 0) > 8)! as Player;
    s.teams.GB!.cap.total = 400;
    const ask = extensionAsk(p);
    if (ask.years < 3) ask.years = 3;
    const ok = extendContract(structuredClone(s), structuredClone(p), ask);
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    s.teams.GB!.cap.deadLater = [0, 399]; // the year after next is already spoken for
    const refused = extendContract(s, p, ask);
    expect(refused.ok).toBe(false);
  });
});
