import { describe, expect, it } from "vitest";

import type { Player } from "@/domain";
import { restructureContract } from "@/state/contracts.ts";
import { releaseCharge, releaseObligation } from "@/state/releaseCost.ts";
import { capUsedOf, createLeague, DEFAULT_CONFIG, expireContracts, fillRosterGaps, recomputeTeamRatings, releaseWithDeadMoney } from "@/state/seed.ts";
import { applyRelease } from "@/state/reconciliation.ts";
import { applyTrade } from "@/state/rules.ts";

/**
 * Releasing a player keeps his unpaid guarantee on the books (state/releaseCost.ts): this year's share on `cap.dead`,
 * the rest on `cap.deadLater`, rolled in once by `expireContracts`.
 */
const league = () => {
  const s = createLeague(101, DEFAULT_CONFIG);
  fillRosterGaps(s);
  recomputeTeamRatings(s);
  return s;
};
const deal = (s: ReturnType<typeof league>, hits: number[], guaranteed: number): Player => {
  const p = Object.values(s.players).find((x) => x.contract && !x.free_agent && !x.retired && s.teams[x.nfl_team])!;
  const c = p.contract!;
  c.years_remaining = hits.length;
  c.cap_hit_by_year = [...hits];
  c.total_value = hits.reduce((a, b) => a + b, 0);
  c.guaranteed = guaranteed;
  c.signing_bonus = 0;
  delete c.prorated_per_year;
  delete c.structure;
  delete c.salary_by_year;
  delete c.guaranteed_by_year;
  return p;
};
const later = (s: ReturnType<typeof league>, t: string) => s.teams[t]!.cap.deadLater ?? [];

describe("guaranteed release", () => {
  it("the unguaranteed twin pays the old price; the guaranteed one owes the unpaid guarantee, split over the years", () => {
    const s = league();
    const p = deal(s, [10, 10, 10], 24);
    const code = p.nfl_team;
    const free = structuredClone(p.contract!);
    free.guaranteed = 0;
    const g = p.contract!;
    p.contract = free;
    const oldPrice = releaseCharge(p).now;
    expect(releaseCharge(p).later).toEqual([]);
    p.contract = g;
    const ch = releaseCharge(p);
    expect(releaseObligation(p)).toBe(24); // owes the guarantee, not guarantee + old price
    expect(ch.now + ch.later[0]! + ch.later[1]!).toBeCloseTo(24, 0);
    expect(ch.now).toBeGreaterThan(oldPrice);
    const used0 = capUsedOf(s, code);
    const hit = 10;
    const opened = releaseWithDeadMoney(s, p);
    expect(opened).toBeCloseTo(hit - ch.now, 1);
    expect(s.teams[code]!.cap.dead).toBeGreaterThanOrEqual(ch.now);
    expect(later(s, code)).toEqual(ch.later);
    expect(Math.abs(s.teams[code]!.cap.used - capUsedOf(s, code))).toBeLessThan(0.01);
    expect(capUsedOf(s, code)).toBeCloseTo(used0 - opened, 1);
  });

  it("an applyRelease charges the same as releaseWithDeadMoney (one rule for every path)", () => {
    const a = league();
    const b = league();
    const pa = deal(a, [8, 8, 8, 8], 20);
    const pb = deal(b, [8, 8, 8, 8], 20);
    expect(pb.id).toBe(pa.id);
    const code = pa.nfl_team;
    releaseWithDeadMoney(a, pa);
    applyRelease(b, code, pb.id);
    expect(b.teams[code]!.cap.dead).toBe(a.teams[code]!.cap.dead);
    expect(later(b, code)).toEqual(later(a, code));
  });

  it("a guarantee that is already bonus is not charged twice", () => {
    const s = league();
    const p = deal(s, [10, 10, 10], 9);
    const c = p.contract!;
    c.salary_by_year = [7, 7, 7];
    c.guaranteed_by_year = [3, 3, 3];
    c.signing_bonus = 9;
    const ch = releaseCharge(p);
    expect(ch.later).toEqual([]);
    expect(ch.now).toBe(9); // the accelerated bonus (above the old 22% price), and the guarantee is that bonus
  });

  it("restructure then release: the converted money is guaranteed once", () => {
    const s = league();
    const p = deal(s, [12, 12, 12], 0);
    const before = releaseObligation(p);
    expect(restructureContract(p, s.season).ok).toBe(true);
    const c = p.contract!;
    const converted = c.signing_bonus;
    expect(converted).toBeGreaterThan(0);
    const ch = releaseCharge(p);
    expect(releaseObligation(p)).toBeGreaterThanOrEqual(before);
    expect(releaseObligation(p)).toBeCloseTo(Math.max(before, converted), 0);
    expect(ch.later).toEqual([]);
  });

  it("a trade carries the obligation: the new team owes it on release, the old team nothing", () => {
    const s = league();
    const p = deal(s, [10, 10, 10], 24);
    const from = p.nfl_team;
    const to = Object.keys(s.teams).find((t) => t !== from)!;
    applyTrade(s, { id: "t", fromTeam: from, toTeam: to, fromAssets: [{ kind: "player", playerId: p.id }], toAssets: [], aiValueDelta: 0, aiAcceptLikelihood: 0, status: "accepted" }); // the real transfer (the deadline path is in ui-source guaranteeFlow.test.ts)
    expect(p.contract!.guaranteed).toBe(24);
    const used = from;
    releaseWithDeadMoney(s, p);
    expect(later(s, to).length).toBeGreaterThan(0);
    expect(later(s, used)).toEqual([]); // the old team owes nothing for him
    expect(s.teams[to]!.cap.dead).toBeGreaterThan(0);
  });

  it("pays the guarantee down by the years played, and the rollover lands each slot exactly once", () => {
    const s = league();
    const p = deal(s, [10, 10, 10], 24);
    const code = p.nfl_team;
    const other = Object.values(s.players).find((x) => x.nfl_team === code && x.id !== p.id && x.contract && !x.free_agent)!;
    releaseWithDeadMoney(s, p);
    const l = [...later(s, code)];
    expect(l.length).toBe(2);
    const deadNow = s.teams[code]!.cap.dead;
    void other;
    expireContracts(s);
    expect(s.teams[code]!.cap.dead).toBeCloseTo(l[0]!, 1);
    expect(later(s, code)).toEqual([l[1]]);
    expireContracts(s);
    expect(s.teams[code]!.cap.dead).toBeCloseTo(l[1]!, 1);
    expireContracts(s);
    expect(s.teams[code]!.cap.dead).toBe(0);
    expect(deadNow).toBeGreaterThan(0);
  });

  it("years already played pay the guarantee down: a half-way deal owes only what is left", () => {
    const s = league();
    const p = deal(s, [10, 10, 10, 10], 25);
    expect(releaseObligation(p)).toBe(25);
    expireContracts(s);
    // 25 - 10 = 15 guaranteed, 30 left to pay
    expect(p.contract!.guaranteed).toBe(15);
    expect(releaseObligation(p)).toBe(15);
    expireContracts(s);
    expect(p.contract!.guaranteed).toBe(5);
    expireContracts(s);
    expect(p.contract!.guaranteed).toBe(0);
  });
});
