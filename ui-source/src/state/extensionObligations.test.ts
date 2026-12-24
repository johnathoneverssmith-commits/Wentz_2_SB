import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";

import { applyExtension, commitmentsBySeason, extendContract, extensionAsk, franchiseTag, nextYearCommitments, restructureContract } from "./contracts.ts";
import { scheduleOf } from "./contractStructure.ts";
import { promoteFromPracticeSquad, toPracticeSquad } from "./practiceSquad.ts";
import { checkDemotion, positionalMinimums, rosterOf } from "./reconciliation.ts";
import { releaseObligation } from "./releaseCost.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";

/** What an extension, a tag and a practice-squad move may not do: make money a club already owes disappear. */
const TEAM = "KC";
const sum = (n: number[]): number => n.reduce((a, b) => a + b, 0);

function league(): LeagueState {
  const s = createLeague(5, { ...DEFAULT_CONFIG, humanGmCount: 1, fantasyDraft: false });
  fillRosterGaps(s);
  s.gms[0]!.isHuman = true;
  s.gms[0]!.teamCode = TEAM;
  s.teams[TEAM]!.cap.total = 1000;
  recomputeTeamRatings(s);
  return s;
}
const at = (s: LeagueState, pos: string): Player[] => rosterOf(s, TEAM).filter((p) => p.position === pos);
function deal(p: Player, hits: number[], guaranteed = 0): void {
  p.contract = { team_id: p.nfl_team, years_remaining: hits.length, cap_hit_by_year: [...hits], total_value: sum(hits), guaranteed, signing_bonus: 0 };
}

describe("an extension never erases an unpaid guarantee", () => {
  it("refuses a new deal too small to hold what is already guaranteed", () => {
    const s = league();
    const p = at(s, "WR").sort((a, b) => a.overall - b.overall)[0]!; // a declined player: his ask is small
    deal(p, [30, 30, 30], 70);
    const ask = extensionAsk(p);
    expect(25).toBeGreaterThan(ask.baseSalary * ask.years + ask.guaranteed); // so he says yes
    const before = structuredClone(p.contract);
    // one year, more than he asks for in total: he said yes, and $70M of guarantees used to become none
    const r = extendContract(s, p, { baseSalary: 25, years: 1, guaranteed: 0 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/guaranteed/);
    expect(p.contract).toEqual(before);
  });

  it("carries the old guarantee when the new deal can hold it, so extend-then-release is no cheaper", () => {
    const s = league();
    const p = at(s, "WR")[0]!;
    deal(p, [30, 30, 30], 70);
    const owed = releaseObligation(p);
    const r = extendContract(s, p, { baseSalary: 25, years: 4, guaranteed: 0 });
    expect(r.ok, r.reason).toBe(true);
    expect(p.contract!.guaranteed).toBe(70);
    expect(releaseObligation(p)).toBeGreaterThanOrEqual(owed - 0.11);
  });

  it("a bigger new guarantee stands as offered", () => {
    const s = league();
    const p = at(s, "WR")[0]!;
    deal(p, [10], 4);
    expect(extendContract(s, p, { baseSalary: 25, years: 4, guaranteed: 45 }).ok).toBe(true);
    expect(p.contract!.guaranteed).toBe(45);
  });
});

describe("extending a restructured deal that has no split", () => {
  it.each([1, 2, 3, 4, 5])("owes exactly the converted money left, over %i new year(s)", (years) => {
    const s = league();
    const p = at(s, "WR")[0]!;
    deal(p, [24, 24, 24, 24]);
    expect(restructureContract(p, s.season).ok).toBe(true);
    const per = p.contract!.prorated_per_year!;
    applyExtension(p, { baseSalary: 10, years, guaranteed: 0 });
    const c = p.contract!;
    expect(Math.abs(sum(c.cap_hit_by_year.slice(1)) - 10 * years - 3 * per)).toBeLessThanOrEqual(0.05 * years + 1e-9);
    // and the split says so, so a release accelerates this year's share plus what was carried, once
    expect(scheduleOf(c)).not.toBeNull();
    expect(Math.abs(sum(c.guaranteed_by_year!) - 4 * per)).toBeLessThanOrEqual(0.05 * years + 1e-9);
  });
});

describe("the tag and an extension share next year's cap", () => {
  it("counts another player's tender, and not the tender the extension replaces", () => {
    const s = league();
    const qb = at(s, "QB")[0]!;
    deal(qb, [20]);
    expect(franchiseTag(s, qb).ok).toBe(true);
    const tender = qb.contract!.franchise_tag_price!;
    const wr = at(s, "WR")[0]!;
    deal(wr, [5]);
    const ask = extensionAsk(wr);
    const base = nextYearCommitments(s, TEAM);
    s.teams[TEAM]!.cap.total = base + tender + ask.baseSalary - 1;
    expect(extendContract(s, wr, ask).ok).toBe(false);
    s.teams[TEAM]!.cap.total = base + tender + ask.baseSalary + 1;
    expect(extendContract(s, wr, ask).ok).toBe(true);
    // extending the tagged man replaces his own tender
    const q = extensionAsk(qb);
    s.teams[TEAM]!.cap.total = nextYearCommitments(s, TEAM) + q.baseSalary + 1;
    expect(extendContract(s, qb, q).ok).toBe(true);
  });
});

describe("practice squad", () => {
  it("an extension signed on the squad counts against later years and survives a promotion", () => {
    const s = league();
    const p = at(s, "WR").at(-1)!;
    p.years_pro = 1;
    deal(p, [1]);
    expect(toPracticeSquad(s, p).ok).toBe(true);
    const next = nextYearCommitments(s, TEAM);
    const later = commitmentsBySeason(s, TEAM)[2] ?? 0;
    const ask = extensionAsk(p);
    expect(extendContract(s, p, ask).ok).toBe(true);
    expect(nextYearCommitments(s, TEAM) - next).toBeCloseTo(ask.baseSalary, 1);
    if (ask.years > 1) expect((commitmentsBySeason(s, TEAM)[2] ?? 0) - later).toBeCloseTo(ask.baseSalary, 1);
    const years = p.contract!.years_remaining;
    const guaranteed = p.contract!.guaranteed;
    const out = at(s, "WR")[0]!;
    out.nfl_team = "FA";
    out.free_agent = true;
    expect(promoteFromPracticeSquad(s, p).ok).toBe(true);
    expect(p.contract!.years_remaining).toBe(years);
    expect(p.contract!.guaranteed).toBe(guaranteed);
    expect(p.contract!.cap_hit_by_year[0]).toBeGreaterThanOrEqual(1); // active pay this year
    expect(p.contract!.total_value).toBeCloseTo(sum(p.contract!.cap_hit_by_year), 1);
  });

  it("an ordinary squad player is still promoted on the one-year minimum", () => {
    const s = league();
    const p = at(s, "WR").at(-1)!;
    p.years_pro = 1;
    deal(p, [1]);
    expect(toPracticeSquad(s, p).ok).toBe(true);
    expect(promoteFromPracticeSquad(s, p).ok).toBe(true);
    expect(p.contract).toMatchObject({ years_remaining: 1, guaranteed: 0, cap_hit_by_year: [1] });
  });

  it("a GM cannot demote below a positional minimum, the rule a release already has", () => {
    const s = league();
    const qbs = at(s, "QB");
    for (const q of qbs) {
      q.years_pro = 1;
      deal(q, [1]);
    }
    const need = positionalMinimums().QB!;
    for (const q of qbs) {
      const check = checkDemotion(s, TEAM, q);
      if (at(s, "QB").length > need) {
        expect(check.ok, check.reason).toBe(true);
        toPracticeSquad(s, q);
      } else {
        expect(check.ok).toBe(false);
        expect(check.reason).toMatch(/minimum/);
      }
    }
    expect(at(s, "QB").length).toBe(need);
  });
});
