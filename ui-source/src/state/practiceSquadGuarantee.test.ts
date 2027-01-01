import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";

import { applyRelease } from "./reconciliation.ts";
import { demotionCharge, releaseCharge } from "./releaseCost.ts";
import { promoteFromPracticeSquad, toPracticeSquad } from "./practiceSquad.ts";
import { applyTrade, checkTrade } from "./rules.ts";
import { capUsedOf, createLeague, DEFAULT_CONFIG, expireContracts, fillRosterGaps, recomputeTeamRatings, trimRosters } from "./seed.ts";

/**
 * THE DEMOTION RULE. Sending a player to the practice squad replaces his deal with a fresh, unguaranteed one-year
 * squad deal. It must not erase what the old deal still owed:
 *  1. At the moment of demotion the OLD contract is charged exactly as a release of it would be (`demotionCharge` =
 *     `releaseCharge`, through `chargeRelease`: this year's share on `cap.dead`, the rest on `cap.deadLater`) when it
 *     carries a guarantee or unamortized bonus. An unguaranteed, no-bonus deal still leaves for nothing, as before.
 *  2. The squad deal is unguaranteed and costs its own salary; promotion re-signs a fresh minimum deal and does NOT
 *     resurrect the old guarantee; a later release charges only the player's current deal. So the old obligation is
 *     charged once, at demotion, and rolls off through `expireContracts` like any release's dead money.
 */
function league(): LeagueState {
  const s = createLeague(5, { ...DEFAULT_CONFIG, humanGmCount: 1, fantasyDraft: false });
  fillRosterGaps(s);
  s.gms[0]!.isHuman = true;
  s.gms[0]!.teamCode = "GB";
  for (const g of s.gms.slice(1)) g.isHuman = false;
  recomputeTeamRatings(s);
  return s;
}
const sum = (n: number[]): number => n.reduce((a, b) => a + b, 0);
const twins = (s: LeagueState, team: string, n: number): Player[] =>
  Object.values(s.players)
    .filter((x) => x.nfl_team === team && !x.retired && x.years_pro <= 2 && (x.contract?.cap_hit_by_year[0] ?? 99) < 1.5)
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, n);
const deal = (p: Player, h: number[], guaranteed: number): void => {
  const c = p.contract!;
  c.years_remaining = h.length;
  c.cap_hit_by_year = [...h];
  c.total_value = sum(h);
  c.guaranteed = guaranteed;
  c.signing_bonus = 0;
  delete c.prorated_per_year;
  delete c.structure;
  delete c.salary_by_year;
  delete c.guaranteed_by_year;
  delete c.restructured_season;
};
const owed = (s: LeagueState, t: string): number => s.teams[t]!.cap.dead + sum(s.teams[t]!.cap.deadLater ?? []);

describe("practice-squad demotion keeps an unpaid guarantee", () => {
  it("the loophole: a guaranteed player demoted owes what his release would (was: nothing)", () => {
    const s = league();
    const [demoted, released] = twins(s, "GB", 2) as [Player, Player];
    for (const p of [demoted, released]) deal(p, [1.2, 1.2, 1.2], 3.6);
    const expected = releaseCharge(demoted);
    expect(expected.now + sum(expected.later)).toBeGreaterThan(3); // a real obligation
    const before = owed(s, "GB");
    expect(toPracticeSquad(s, demoted).ok).toBe(true);
    recomputeTeamRatings(s);
    expect(owed(s, "GB") - before).toBeCloseTo(expected.now + sum(expected.later), 1);
    expect(s.teams.GB!.cap.dead).toBeGreaterThanOrEqual(expected.now - 0.05);
    applyRelease(s, "GB", released.id);
    expect(owed(s, "GB") - before).toBeCloseTo(2 * (expected.now + sum(expected.later)), 1);
  });

  it("demote -> promote -> release -> rollover: the old guarantee is charged exactly once", () => {
    const s = league();
    const [p] = twins(s, "GB", 1) as [Player];
    deal(p, [1.2, 1.2], 2.4); // a rookie deal guaranteed in full
    const ch = releaseCharge(p);
    const t = s.teams.GB!;
    const d0 = t.cap.dead;
    expect(toPracticeSquad(s, p).ok).toBe(true);
    recomputeTeamRatings(s);
    expect(p.contract!.guaranteed).toBe(0);
    const afterDemote = owed(s, "GB");
    expect(afterDemote - d0).toBeCloseTo(ch.now + sum(ch.later), 1);
    expect(t.cap.used).toBeCloseTo(capUsedOf(s, "GB"), 1);
    expect(promoteFromPracticeSquad(s, p).ok).toBe(true);
    recomputeTeamRatings(s);
    expect(p.contract!.guaranteed).toBe(0);
    expect(owed(s, "GB")).toBeCloseTo(afterDemote, 1); // promotion adds nothing, resurrects nothing
    const minDeal = releaseCharge(p);
    applyRelease(s, "GB", p.id);
    recomputeTeamRatings(s);
    expect(owed(s, "GB") - afterDemote).toBeCloseTo(minDeal.now + sum(minDeal.later), 1); // only the current deal
    expect(minDeal.later).toEqual([]);
    for (let i = 0; i < 4; i++) expireContracts(s);
    expect(t.cap.dead).toBe(0);
    expect(t.cap.deadLater ?? []).toEqual([]);
  });

  it("the obligation rolls through the league years from the demotion's own schedule", () => {
    const s = league();
    const [p] = twins(s, "GB", 1) as [Player];
    deal(p, [1.0, 1.0, 1.0], 3.0);
    const ch = demotionCharge(p);
    toPracticeSquad(s, p);
    const seen = [s.teams.GB!.cap.dead];
    for (let i = 0; i < 3; i++) {
      expireContracts(s);
      seen.push(s.teams.GB!.cap.dead);
    }
    expect(seen[0]).toBeCloseTo(ch.now, 1);
    expect(seen[1]).toBeCloseTo(ch.later[0] ?? 0, 1);
    expect(seen[2]).toBeCloseTo(ch.later[1] ?? 0, 1);
    expect(seen[3]).toBe(0);
  });

  it("an unguaranteed, bonus-free deal still goes to the squad for free", () => {
    const s = league();
    const [p] = twins(s, "GB", 1) as [Player];
    deal(p, [1.0, 1.0], 0);
    const before = owed(s, "GB");
    expect(toPracticeSquad(s, p).ok).toBe(true);
    expect(owed(s, "GB")).toBe(before);
    expect(demotionCharge(p)).toEqual({ now: 0, later: [] });
  });

  it("a demoted player cannot be traded (squad players are outside every trade), so no obligation escapes through one", () => {
    const s = league();
    const [p] = twins(s, "GB", 1) as [Player];
    deal(p, [1.0, 1.0], 2.0);
    toPracticeSquad(s, p);
    const t = { fromTeam: "GB", toTeam: "KC", fromAssets: [{ kind: "player" as const, playerId: p.id }], toAssets: [] };
    expect(checkTrade(s, t).ok).toBe(false);
  });

  it("trade first, demote after: the BUYER owes the guarantee the contract carried, the seller nothing", () => {
    const s = league();
    const [p] = twins(s, "GB", 1) as [Player];
    deal(p, [1.0, 1.0], 2.0);
    s.stage = "regularSeason";
    const kcOne = Object.values(s.players).find((x) => x.nfl_team === "KC" && x.position === p.position && !x.retired)!;
    const t = { fromTeam: "GB", toTeam: "KC", fromAssets: [{ kind: "player" as const, playerId: p.id }], toAssets: [{ kind: "player" as const, playerId: kcOne.id }] };
    const ck = checkTrade(s, t);
    expect(ck.ok, JSON.stringify(ck)).toBe(true);
    applyTrade(s, { id: "t1", ...t, aiValueDelta: 0, aiAcceptLikelihood: 0, status: "accepted" });
    expect(p.nfl_team).toBe("KC");
    const gb = owed(s, "GB");
    const kc = owed(s, "KC");
    const ch = releaseCharge(p);
    expect(toPracticeSquad(s, p).ok).toBe(true);
    expect(owed(s, "GB")).toBeCloseTo(gb, 1);
    expect(owed(s, "KC") - kc).toBeCloseTo(ch.now + sum(ch.later), 1);
  });

  it("the CPU's cut-down (trimRosters) sends guaranteed youngsters to the squad WITH their obligation", () => {
    const s = league();
    s.gms[0]!.isHuman = false;
    for (const t of Object.values(s.teams)) t.controlledBy = { kind: "ai" } as never;
    const spares = Object.values(s.players)
      .filter((x) => x.free_agent && !x.retired)
      .slice(0, 16);
    let expected = 0;
    for (const p of spares) {
      p.free_agent = false;
      p.nfl_team = "GB";
      p.years_pro = 1;
      p.overall = 1;
      p.contract = { team_id: "GB", years_remaining: 2, total_value: 2.4, guaranteed: 2.4, cap_hit_by_year: [1.2, 1.2], signing_bonus: 0 };
      expected += releaseCharge(p).now + sum(releaseCharge(p).later);
    }
    const before = owed(s, "GB");
    trimRosters(s);
    const squad = Object.values(s.players).filter((x) => x.nfl_team === "PS:GB");
    expect(squad.length).toBeGreaterThan(0);
    for (const p of squad) expect(p.contract!.guaranteed).toBe(0);
    const gone = spares.filter((p) => p.nfl_team !== "GB");
    expect(gone.length).toBeGreaterThan(0);
    // every spare that left (to the squad or the market) left his whole obligation behind, once
    const per = releaseCharge(spares[0]!).now + sum(releaseCharge(spares[0]!).later);
    expect(owed(s, "GB") - before).toBeGreaterThanOrEqual(gone.length * per - 0.2);
    expect(expected).toBeGreaterThan(0);
    recomputeTeamRatings(s);
    expect(s.teams.GB!.cap.used).toBeCloseTo(capUsedOf(s, "GB"), 1);
  });
});
