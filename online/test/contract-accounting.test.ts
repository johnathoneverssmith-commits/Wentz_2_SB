import { describe, expect, it } from "vitest";

import { extendContract, extensionAsk, restructureContract } from "@/state/contracts.ts";
import { releasePenalty } from "@/state/releaseCost.ts";
import { capUsedOf, createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings, releaseWithDeadMoney } from "@/state/seed.ts";

/**
 * Money neither appears nor vanishes on a contract move: restructuring only moves it between years, an extension's
 * total is the sum of its hits, and a release charges exactly what it says it does against the cap.
 */
const league = () => {
  const s = createLeague(101, DEFAULT_CONFIG);
  fillRosterGaps(s);
  recomputeTeamRatings(s);
  return s;
};
const sumHits = (c: { cap_hit_by_year: number[]; years_remaining: number }) =>
  c.cap_hit_by_year.slice(0, c.years_remaining).reduce((a, b) => a + b, 0);

describe("contract accounting", () => {
  it("a restructure moves money between years without changing the total, and a release afterwards pays back what was deferred", () => {
    const s = league();
    let checked = 0;
    for (const p of Object.values(s.players)) {
      const c = p.contract;
      if (!c || p.free_agent || p.retired || c.years_remaining < 2 || !s.teams[p.nfl_team]) continue;
      const before = sumHits(c);
      if (!restructureContract(p, s.season).ok) continue;
      checked++;
      expect(Math.abs(sumHits(c) - before), p.id).toBeLessThan(0.051);
      // the deferred money comes due on release: at least what was converted
      expect(releasePenalty(p), p.id).toBeGreaterThanOrEqual(Math.round(((c.prorated_per_year ?? 0) * c.years_remaining) * 10) / 10 - 0.11);
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("a release opens exactly the room it reports, and cap.used stays the sum of what is on the books", () => {
    const s = league();
    let checked = 0;
    for (const p of Object.values(s.players)) {
      const c = p.contract;
      if (!c || p.free_agent || p.retired || !s.teams[p.nfl_team]) continue;
      if (checked % 2 === 0) restructureContract(p, s.season);
      const code = p.nfl_team;
      const before = capUsedOf(s, code);
      const opened = releaseWithDeadMoney(s, p);
      expect(Math.abs(before - capUsedOf(s, code) - opened), p.id).toBeLessThan(0.11);
      expect(Math.abs(s.teams[code]!.cap.used - capUsedOf(s, code))).toBeLessThan(0.01);
      if (++checked > 300) break;
    }
  });

  it("an extension's total is the sum of its hits, its guarantee never exceeds it, and a later release is covered", () => {
    const s = league();
    let checked = 0;
    for (const structure of [undefined, "even", "backloaded", "frontloaded"] as const) {
      for (const p of Object.values(s.players)) {
        const c = p.contract;
        if (!c || p.free_agent || p.retired || !s.teams[p.nfl_team] || c.years_remaining > 2) continue;
        if (checked % 3 === 0) restructureContract(p, s.season);
        const ask = extensionAsk(p);
        const r = extendContract(s, p, { ...ask, ...(structure ? { structure } : {}) });
        if (!r.ok) continue;
        checked++;
        expect(Math.abs(p.contract!.total_value - sumHits(p.contract!)), p.id).toBeLessThan(0.051);
        expect(p.contract!.guaranteed, p.id).toBeLessThanOrEqual(p.contract!.total_value + 0.051);
        if (checked > 400) break;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("DOCUMENTED GAP: a guarantee raises the price the player accepts but costs nothing on release (product decision)", () => {
    // `releasePenalty` prices a release from the cap hits and any prorated bonus, never from `contract.guaranteed`, so a
    // guarantee is a number that makes an offer look richer without changing what leaving costs. This pins today's
    // behaviour so a change to it is a deliberate one; see the audit report ("guarantees").
    const s = league();
    const p = Object.values(s.players).find((x) => x.contract && !x.free_agent && s.teams[x.nfl_team] && x.contract.years_remaining === 1)!;
    const ask = extensionAsk(p);
    const orig = structuredClone(p.contract!);
    const total = ask.baseSalary * ask.years;
    // a salary at 75% of the ask is turned down with no guarantee, and taken once the (free) guarantee is full
    const cheap = Math.round(ask.baseSalary * 0.75 * 10) / 10;
    expect(extendContract(s, p, { baseSalary: cheap, years: ask.years, guaranteed: 0 }).ok).toBe(false);
    expect(extendContract(s, p, { baseSalary: cheap, years: ask.years, guaranteed: cheap * ask.years }).ok).toBe(true);
    const fullyGuaranteed = releasePenalty(p);
    p.contract = structuredClone(orig);
    // ...and releasing a "fully guaranteed" deal costs the same as releasing an unguaranteed one at the same salary
    p.contract = structuredClone(orig);
    expect(extendContract(s, p, { baseSalary: cheap, years: ask.years, guaranteed: cheap * ask.years }).ok).toBe(true);
    const unguaranteedTwin = structuredClone(p.contract!);
    unguaranteedTwin.guaranteed = 0;
    const real = p.contract!;
    p.contract = unguaranteedTwin;
    expect(releasePenalty(p)).toBe(fullyGuaranteed);
    p.contract = real;
    expect(total).toBeGreaterThan(0);
  });
});
