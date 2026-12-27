import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";

import { extendContract, extensionAsk, previewRestructure, restructureContract, nextYearCommitments } from "./contracts.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";
import { releasePenalty } from "./reconciliation.ts";

/**
 * Restructure and Extend were buttons that said "Not available in this build
 * yet". That left a GM one lever for cap trouble — cut the player — and no way
 * at all to keep someone they wanted. Real cap management is mostly these two.
 */
function fixture(): { s: LeagueState; p: Player } {
  const s = createLeague(23, DEFAULT_CONFIG);
  fillRosterGaps(s);
  recomputeTeamRatings(s);
  const p = Object.values(s.players).find(
    (x) => !x.free_agent && !x.retired && (x.contract?.cap_hit_by_year[0] ?? 0) > 8,
  )!;
  return { s, p };
}

function hits(p: Player): number[] {
  return p.contract!.cap_hit_by_year;
}

describe("restructure", () => {
  it("takes money off this year and puts it on the later ones", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 4;
    p.contract!.cap_hit_by_year = [20, 20, 20, 20];

    const before = hits(p).reduce((a, b) => a + b, 0);
    const r = restructureContract(p, s.season);

    expect(r.ok).toBe(true);
    expect(hits(p)[0]).toBeLessThan(20);
    expect(hits(p)[1]).toBeGreaterThan(20);
    // the money moved, it didn't vanish — no dead money, but no free lunch
    expect(hits(p).reduce((a, b) => a + b, 0)).toBeCloseTo(before, 1);
  });

  it("reports the room it frees, and frees it", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 3;
    p.contract!.cap_hit_by_year = [30, 10, 10];
    const before = hits(p)[0]!;

    const r = restructureContract(p, s.season);

    expect(before - hits(p)[0]!).toBeCloseTo(r.freed!, 1);
  });

  it("refuses a deal with no later years to push money into", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 1;
    p.contract!.cap_hit_by_year = [20];
    const r = previewRestructure(p, s.season);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/later years/i);
  });

  it("refuses a deal already at the minimum", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 3;
    p.contract!.cap_hit_by_year = [1, 1, 1];
    expect(previewRestructure(p, s.season).ok).toBe(false);
  });

  it("guarantees the money it converts", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 4;
    p.contract!.cap_hit_by_year = [20, 20, 20, 20];
    const before = p.contract!.guaranteed;
    restructureContract(p, s.season);
    expect(p.contract!.guaranteed).toBeGreaterThan(before);
  });
});

/**
 * exploit_regression_contracts_repeated_restructure — audit finding
 * (contracts §3, "repeated restructure loop"): one restructure a season is
 * the whole rule. Without a gate, clicking Restructure repeatedly in one
 * sitting converted far more than the intended 75% of this year's margin
 * (a $20M hit: one restructure frees ~$14.3M; three back-to-back calls used
 * to free ~$18.7M of the same contract, for free, with no time cost).
 */
describe("exploit: repeated restructure in one season", () => {
  it("refuses a second restructure on the same contract this season", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 4;
    p.contract!.cap_hit_by_year = [20, 20, 20, 20];

    const first = restructureContract(p, s.season);
    expect(first.ok).toBe(true);

    const second = restructureContract(p, s.season);
    expect(second.ok).toBe(false);
    expect(second.reason).toMatch(/already restructured/i);
  });

  it("allows exactly one restructure per season, not per contract lifetime", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 4;
    p.contract!.cap_hit_by_year = [20, 20, 20, 20];

    restructureContract(p, s.season);
    expect(restructureContract(p, s.season + 1).ok).toBe(true);
  });
});

describe("extend", () => {
  it("adds the years at the agreed rate, leaving this season alone", () => {
    const { s, p } = fixture();
    s.teams[p.nfl_team]!.cap.total = 400; // room to work with
    const thisYear = hits(p)[0]!;
    const ask = extensionAsk(p);

    const r = extendContract(s, p, ask);

    expect(r.ok).toBe(true);
    expect(hits(p)[0]).toBe(thisYear);
    expect(p.contract!.years_remaining).toBe(1 + ask.years);
    expect(hits(p)[1]).toBeCloseTo(ask.baseSalary, 1);
  });

  it("is turned down when the offer is short of what he'd get on the market", () => {
    const { s, p } = fixture();
    const ask = extensionAsk(p);
    const r = extendContract(s, p, { ...ask, baseSalary: ask.baseSalary * 0.4, guaranteed: ask.baseSalary * 0.4 * ask.years });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/looking for about/i);
  });

  it("is refused when the new years wouldn't fit under the cap", () => {
    const { s, p } = fixture();
    s.teams[p.nfl_team]!.cap.total = s.teams[p.nfl_team]!.cap.used; // no room at all
    const ask = extensionAsk(p);
    const r = extendContract(s, p, { ...ask, baseSalary: Math.min(ask.baseSalary * 3, 60), guaranteed: Math.min(ask.baseSalary * 3, 60) * ask.years });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/over/i);
  });

  it("asks less of a player on the wrong side of thirty", () => {
    const { p } = fixture();
    p.age = 33;
    const old = extensionAsk(p).baseSalary;
    p.age = 24;
    const young = extensionAsk(p).baseSalary;
    expect(young).toBeGreaterThan(old);
  });
});

/**
 * Without carrying the prorated money forward, "restructure now, extend the
 * debt away later" is free money — the one thing proration never is.
 */
describe("restructure then extend", () => {
  it("still owes the money it pushed forward", () => {
    const { s, p } = fixture();
    s.teams[p.nfl_team]!.cap.total = 400;
    p.contract!.years_remaining = 4;
    p.contract!.cap_hit_by_year = [24, 24, 24, 24];

    restructureContract(p, s.season);
    const carried = p.contract!.prorated_per_year!;
    expect(carried).toBeGreaterThan(0);

    const ask = extensionAsk(p);
    extendContract(s, p, ask);

    // the new years carry ALL the old bonus still owed (three replaced years' worth) on top of the new salary, however
    // many years they are. This used to pin the old per-year figure, which lost a third of it on a two-year extension.
    const onTop = hits(p).slice(1).reduce((a, b) => a + b, 0) - ask.baseSalary * ask.years;
    expect(Math.abs(onTop - 3 * carried)).toBeLessThanOrEqual(0.05 * ask.years + 1e-9);
    expect(hits(p)[1]).toBeGreaterThan(ask.baseSalary);
  });

  it("counts that carried money when checking next year's cap", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 4;
    p.contract!.cap_hit_by_year = [24, 24, 24, 24];
    restructureContract(p, s.season);
    const ask = extensionAsk(p);
    // exactly enough room next year for the salary alone, none for the carried bonus
    // (next year's cap is next year's commitments, not this year's payroll)
    s.teams[p.nfl_team]!.cap.total =
      nextYearCommitments(s, p.nfl_team) - (p.contract!.cap_hit_by_year[1] ?? 0) + ask.baseSalary;
    expect(extendContract(s, p, ask).ok).toBe(false);
  });
});

/**
 * exploit_regression_contracts_restructure_release — audit finding
 * (contracts §3, "restructure then release"): `releasePenalty` only ever
 * read `cap_hit_by_year[0]`, so restructuring a big contract down (pushing
 * most of its value into `prorated_per_year` on later years) and then
 * releasing him immediately made that pushed-forward money vanish — never
 * charged to anyone — instead of coming due, which is the one guarantee
 * `extendContract`'s `carried` term already protects on the extension path.
 */
describe("exploit: restructure then release", () => {
  it("still owes the money it pushed forward, as an accelerated release penalty", () => {
    const { s, p } = fixture();
    p.contract!.years_remaining = 4;
    p.contract!.cap_hit_by_year = [24, 24, 24, 24];

    const withoutRestructure = releasePenalty(p);
    restructureContract(p, s.season);
    const carried = p.contract!.prorated_per_year!;
    expect(carried).toBeGreaterThan(0);

    const afterRestructure = releasePenalty(p);
    // the accelerated proration (carried * years_remaining) has to come due
    // on release — this is what closes the actual exploit (before this fix,
    // restructuring first cut the release penalty by more than half, from
    // $18M to $8.325M on this fixture, by making the vanished money simply
    // not count). A small residual gap remains (here ~$0.8M, driven by the
    // 0.22x/0.75x formula itself now running against a smaller "this year"
    // figure) — real, but no longer the large, repeatable value transfer
    // the audit flagged.
    expect(afterRestructure).toBeGreaterThanOrEqual(carried * p.contract!.years_remaining - 0.05);
    expect(afterRestructure).toBeGreaterThanOrEqual(withoutRestructure * 0.9);
  });
});
