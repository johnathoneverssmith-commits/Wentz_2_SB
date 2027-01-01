import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";
import { applyRelease, planStaffTrim, reconciliationIssues } from "./reconciliation.ts";
import { releaseCharge, releaseObligation, releaseTotals } from "./releaseCost.ts";
import { DEFAULT_CONFIG, capUsedOf, createLeague, expireContracts, fillRosterGaps, recomputeTeamRatings, trimRosters } from "./seed.ts";

/**
 * A GM's automatic roster trim (the offseason ceiling, the preseason fill) keeps what the players it lets go were
 * still owed, under the same rule as every other release: charged once, as the contract leaves, and never erased,
 * doubled or re-charged by a retry, a second pass or the league-year rollover.
 */

let base: LeagueState | null = null;
function league(): LeagueState {
  if (!base) {
    base = createLeague(46, { ...DEFAULT_CONFIG, humanGmCount: 1 });
    fillRosterGaps(base);
    recomputeTeamRatings(base);
  }
  return structuredClone(base);
}
const rosterOf = (s: LeagueState, code: string): Player[] => Object.values(s.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent);
const sum = (xs: number[]): number => xs.reduce((n, x) => n + x, 0);
const r1 = (n: number): number => Math.round(n * 10) / 10;

/** A GM's team, over the cap, whose multi-year deals all carry an unpaid guarantee (a quarter of the deal, so a cut still opens real room). */
function guaranteedGmTeam(over = 10): { s: LeagueState; code: string } {
  const s = league();
  const code = Object.keys(s.teams)[0]!;
  s.teams[code]!.controlledBy = { kind: "human", gmId: "g" } as never;
  s.gms.push({ id: "g", teamCode: code, isHuman: true } as never);
  for (const p of rosterOf(s, code)) {
    // under the 80 a person is asked about before any release, so the trim may act on its own
    p.overall = Math.min(p.overall, 79);
    const c = p.contract!;
    if (c.years_remaining >= 2) c.guaranteed = r1(c.total_value * 0.25);
  }
  recomputeTeamRatings(s);
  s.teams[code]!.cap.total = capUsedOf(s, code) - over;
  return { s, code };
}

describe("a GM's automatic trim keeps the guarantees of the players it cuts", () => {
  it("charges each cut exactly its release obligation, this year and after", () => {
    const { s, code } = guaranteedGmTeam();
    const owed = new Map(rosterOf(s, code).map((p) => [p.id, releaseCharge(p)]));
    trimRosters(s);
    const cut = [...owed.keys()].filter((id) => s.players[id]!.free_agent);
    expect(cut.length).toBeGreaterThan(0);
    const cap = s.teams[code]!.cap;
    expect(cap.dead).toBeCloseTo(sum(cut.map((id) => owed.get(id)!.now)), 0);
    const later = sum(cut.flatMap((id) => owed.get(id)!.later));
    expect(later).toBeGreaterThan(0); // the loophole this closes: this part used to vanish
    expect(sum(cap.deadLater ?? [])).toBeCloseTo(later, 0);
    expect(capUsedOf(s, code)).toBeCloseTo(s.teams[code]!.cap.used, 0);
  });

  it("charges once: a second pass, a retry and a repeated reconcile find nothing more to charge", () => {
    const { s, code } = guaranteedGmTeam();
    trimRosters(s);
    const once = structuredClone(s.teams[code]!.cap);
    trimRosters(s);
    trimRosters(s);
    fillRosterGaps(s, { spareGmRosters: true });
    expect(s.teams[code]!.cap.dead).toBe(once.dead);
    expect(s.teams[code]!.cap.deadLater ?? []).toEqual(once.deadLater ?? []);
  });

  it("rolls off through the league year: this year's dead money goes, the deferred slot lands once, then it is gone", () => {
    const { s, code } = guaranteedGmTeam();
    trimRosters(s);
    const cap = s.teams[code]!.cap;
    const slots = [...(cap.deadLater ?? [])];
    expect(slots.length).toBeGreaterThan(0);
    expireContracts(s);
    expect(s.teams[code]!.cap.dead).toBe(slots[0] ?? 0);
    expect(s.teams[code]!.cap.deadLater ?? []).toEqual(slots.slice(1));
    for (let i = 1; i < slots.length; i++) expireContracts(s);
    expireContracts(s);
    expect(s.teams[code]!.cap.dead).toBe(0);
  });

  it("a cut that frees no real room is not made for a GM either (it would only trade a player for dead money)", () => {
    const { s, code } = guaranteedGmTeam(2);
    const before = s.teams[code]!.cap.dead;
    const hits = new Map(rosterOf(s, code).map((p) => [p.id, p.contract!.cap_hit_by_year[0] ?? 0 - releaseCharge(p).now]));
    trimRosters(s);
    for (const [id] of hits) {
      const p = s.players[id]!;
      if (p.free_agent) expect((p.contract ?? null) === null).toBe(true);
    }
    expect(s.teams[code]!.cap.dead).toBeGreaterThanOrEqual(before);
  });

  it("the staff plan shown before approval does not touch the ledger, and its cost is what committing it charges", () => {
    const { s, code } = guaranteedGmTeam();
    s.teams[code]!.cap.total = capUsedOf(s, code) - 6; // over the cap, not the size, so the plan is a cap plan
    const before = JSON.stringify([s.teams[code]!.cap, s.players]);
    const plan = planStaffTrim(s, code);
    expect(JSON.stringify([s.teams[code]!.cap, s.players])).toBe(before); // a plan mutates nothing
    expect(plan.length).toBeGreaterThan(0);
    expect(reconciliationIssues(s, code).some((i) => i.kind === "cap")).toBe(true);
    const shown = releaseTotals(plan); // what the confirm dialog names
    expect(shown.now + shown.later).toBeCloseTo(sum(plan.map((p) => releaseObligation(p))), 0);
    // committing the plan charges exactly that: this year's dead money, and the later slots
    const booked = { dead: s.teams[code]!.cap.dead, later: sum(s.teams[code]!.cap.deadLater ?? []) };
    for (const p of plan) applyRelease(s, code, p.id);
    expect(r1(s.teams[code]!.cap.dead - booked.dead)).toBeCloseTo(shown.now, 0);
    expect(r1(sum(s.teams[code]!.cap.deadLater ?? []) - booked.later)).toBeCloseTo(shown.later, 0);
  });
});
