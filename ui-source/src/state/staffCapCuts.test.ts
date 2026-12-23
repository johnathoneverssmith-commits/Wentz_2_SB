import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";
import { ROSTER_TEMPLATE } from "@/sim/roster-template";

import { applyRelease, capBooked, planStaffTrim, reconcileCpuTeam, rosterOf } from "./reconciliation.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";

/**
 * A team over the cap whose dear deals are guaranteed: letting such a man go costs this year as much as keeping him, so
 * cutting him buys nothing. The staff's cap cut went for the dearest hit without asking what the release opened, and a
 * soak watched one "Let my staff fix the roster" release 32 players, add $106M of dead money this year (and $134M more
 * after it) and move the cap by $0.3M.
 */
function overTheCap(): { s: LeagueState; locked: Player[] } {
  const s = createLeague(44, { ...DEFAULT_CONFIG, humanGmCount: 1, fantasyDraft: false, playerPool: "legacy" });
  fillRosterGaps(s);
  const locked = rosterOf(s, "GB")
    .filter((p) => !["QB", "K", "P", "C"].includes(p.position))
    .sort((a, b) => a.overall - b.overall || a.id.localeCompare(b.id))
    .slice(0, 8);
  for (const p of locked)
    p.contract = { team_id: "GB", years_remaining: 1, total_value: 20, guaranteed: 20, cap_hit_by_year: [20], signing_bonus: 0 } as never;
  recomputeTeamRatings(s);
  // $5M over what the contracts add up to
  s.teams.GB!.cap.total = Math.round((capBooked(s, "GB") - 5) * 10) / 10;
  return { s, locked };
}

describe("what the staff cut for the cap", () => {
  it("never lets go a man whose release opens no room", () => {
    const { s, locked } = overTheCap();
    const plan = planStaffTrim(s, "GB");
    expect(plan.map((p) => p.id).filter((id) => locked.some((x) => x.id === id))).toEqual([]);
    // and every cut it does make brings the books down
    for (const p of plan) {
      const before = capBooked(s, "GB");
      applyRelease(s, "GB", p.id);
      expect(capBooked(s, "GB")).toBeLessThan(before);
    }
    expect(capBooked(s, "GB")).toBeLessThanOrEqual(s.teams.GB!.cap.total);
  });

  it("stops, rather than empty the roster, when no cut can help", () => {
    const { s } = overTheCap();
    for (const p of rosterOf(s, "GB")) {
      const hit = p.contract!.cap_hit_by_year[0]!;
      p.contract = { team_id: "GB", years_remaining: 1, total_value: hit, guaranteed: hit, cap_hit_by_year: [hit], signing_bonus: 0 } as never;
    }
    const roster = rosterOf(s, "GB").length;
    const booked = capBooked(s, "GB");
    expect(planStaffTrim(s, "GB")).toEqual([]);
    reconcileCpuTeam(s, "GB");
    expect(rosterOf(s, "GB")).toHaveLength(roster);
    expect(capBooked(s, "GB")).toBe(booked);
    expect(s.teams.GB!.cap.dead ?? 0).toBe(0);
  });
});

describe("when only minimum deals are left to cut", () => {
  it("still finds a small shortfall in them", () => {
    const { s } = overTheCap();
    for (const p of rosterOf(s, "GB")) p.contract = { team_id: "GB", years_remaining: 1, total_value: 1, guaranteed: 0, cap_hit_by_year: [1], signing_bonus: 0 } as never;
    recomputeTeamRatings(s);
    s.teams.GB!.cap.total = Math.round((capBooked(s, "GB") - 2) * 10) / 10;
    const plan = planStaffTrim(s, "GB");
    expect(plan).toHaveLength(3); // each opens $0.8M
    reconcileCpuTeam(s, "GB");
    expect(capBooked(s, "GB")).toBeLessThanOrEqual(s.teams.GB!.cap.total);
  });
});

describe("stars and a cheap bench", () => {
  const league = () => {
    const { s } = overTheCap();
    const seen = new Map<string, number>();
    const starters = new Set<string>();
    for (const p of [...rosterOf(s, "GB")].sort((a, b) => b.overall - a.overall)) {
      const n = seen.get(p.position) ?? 0;
      seen.set(p.position, n + 1);
      const starts = n < (ROSTER_TEMPLATE.find((r) => r.pos === p.position)?.starters ?? 0);
      if (starts) starters.add(p.id);
      const hit = p.position === "QB" && starts ? 38 : starts ? 6 : 1.2;
      p.contract = { team_id: "GB", years_remaining: 1, total_value: hit, guaranteed: 0, cap_hit_by_year: [hit], signing_bonus: 0 } as never;
    }
    recomputeTeamRatings(s);
    return { s, starters };
  };

  it.each([0.5, 3])("covers a $%sM shortfall from the bench, not with the quarterback", (short) => {
    const { s, starters } = league();
    s.teams.GB!.cap.total = Math.round((capBooked(s, "GB") - short) * 10) / 10;
    const plan = planStaffTrim(s, "GB");
    expect(plan.length).toBeGreaterThan(0);
    expect(plan.filter((p) => starters.has(p.id))).toEqual([]);
    for (const p of plan) applyRelease(s, "GB", p.id);
    expect(capBooked(s, "GB")).toBeLessThanOrEqual(s.teams.GB!.cap.total);
  });

  it("does let a starter go when the bench cannot cover it", () => {
    const { s, starters } = league();
    s.teams.GB!.cap.total = Math.round((capBooked(s, "GB") - 45) * 10) / 10;
    const plan = planStaffTrim(s, "GB");
    expect(plan.some((p) => starters.has(p.id))).toBe(true);
    for (const p of plan) applyRelease(s, "GB", p.id);
    expect(capBooked(s, "GB")).toBeLessThanOrEqual(s.teams.GB!.cap.total);
  });
});
