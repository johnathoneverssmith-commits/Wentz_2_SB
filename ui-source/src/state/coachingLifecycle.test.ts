import { describe, expect, it } from "vitest";

import { COACH_ROLES } from "@/domain";
import { Rng } from "@/sim/rng";
import {
  auditCoachOwnership,
  beginCoachingHiring,
  closeCoachingMarket,
  coachingMarketOnTheClock,
  openCoachingMarket,
  runCoachingCpuTurns,
  takeStaffTurn,
} from "./coachingMarket.ts";
import { createLeague, DEFAULT_CONFIG } from "./seed.ts";

/**
 * A bounded multi-season run of the lifecycle: what it does to the league's
 * coaches over a decade. Prints the table with COACHING_SIM_REPORT=1.
 */
describe("coaching lifecycle over ten seasons", () => {
  it("keeps every staff full and legal and the market a sane size", () => {
    const s = createLeague(77, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 2 });
    s.gms[0]!.teamCode = "KC";
    s.gms[1]!.teamCode = "GB";
    for (const g of s.gms.slice(0, 2)) g.isHuman = true;
    for (const g of s.gms.slice(2)) g.isHuman = false;
    const humans = new Set(["KC", "GB"]);
    for (const t of Object.keys(s.teams)) {
      for (const r of COACH_ROLES) {
        if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
        const c = Object.values(s.coaches).filter((x) => x.team === null && x.role === r).sort((a, b) => a.id.localeCompare(b.id))[0]!;
        c.team = t;
        c.contract = { yearsRemaining: 3, annualValue: 3 };
      }
    }
    const rows: Record<string, number | string>[] = [];
    for (let year = 0; year < 10; year++) {
      const rng = new Rng(1000 + year);
      for (const t of Object.values(s.teams)) {
        t.wins = rng.int(2, 15);
        t.losses = 17 - t.wins;
      }
      openCoachingMarket(s);
      const m = s.coachingMarket!;
      const retired = Object.values(s.coaches).filter((c) => c.status === "retired" && c.retiredSeason === s.season).length;
      let vacancies = 0;
      for (const t of Object.keys(s.teams)) for (const r of COACH_ROLES) if (!Object.values(s.coaches).some((c) => c.team === t && c.role === r)) vacancies++;
      s.stage = "coachingHiring";
      beginCoachingHiring(s);
      const pool = Object.values(s.coaches).filter((c) => c.team === null && c.status !== "retired").length;
      for (let g = 0; !m.hiring!.complete && g < 5000; g++) {
        runCoachingCpuTurns(s, humans);
        if (m.hiring!.complete) break;
        takeStaffTurn(s, coachingMarketOnTheClock(s)!);
      }
      const hires = m.hiring!.moves.filter((x) => x.kind === "hire").length;
      const replaced = m.hiring!.moves.filter((x) => x.replaced).length;
      closeCoachingMarket(s);
      for (const t of Object.keys(s.teams)) {
        for (const r of COACH_ROLES) {
          expect(Object.values(s.coaches).filter((c) => c.team === t && c.role === r).length, `${year} ${t} ${r}`).toBe(1);
        }
      }
      expect(auditCoachOwnership(s)).toEqual([]);
      rows.push({
        season: s.season,
        departures: m.departures.length,
        retired,
        vacancies,
        poolAtOpen: pool,
        entrants: m.entrants.length,
        rounds: m.hiring!.round,
        hires,
        replaced,
        fallback: m.hiring!.fallback.length,
        endedBy: m.hiring!.endedBy ?? "",
        unsignedAfter: Object.values(s.coaches).filter((c) => c.team === null && c.status !== "retired").length,
        totalCoaches: Object.keys(s.coaches).length,
      });
      s.season += 1;
    }
    if (process.env.COACHING_SIM_REPORT) console.table(rows);
    const sum = (k: string) => rows.reduce((n, r) => n + (r[k] as number), 0);
    // the whole decade: a few fallbacks at most, and the pool does not run away
    expect(sum("fallback")).toBeLessThanOrEqual(10);
    expect(rows[rows.length - 1]!["totalCoaches"] as number).toBeLessThan(900);
  }, 300_000);
});
