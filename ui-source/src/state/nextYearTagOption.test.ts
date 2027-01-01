import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";
import { franchiseTag, nextYearCommitments, previewFifthYearOption, previewFranchiseTag } from "./contracts.ts";
import { DEFAULT_CONFIG, createLeague, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";

/**
 * The franchise tag and the fifth-year option are checked against NEXT year's cap: the deals that run past this
 * one, the dead money already deferred into next year, any other tender, and the new price. Each obligation once.
 * (The check used to start from this year's payroll, which counts the expiring deals, his own old deal beside his
 * tender, and this year's dead money, and misses the deferred dead money that does land next year.)
 */
let base: LeagueState | null = null;
const league = (): LeagueState => {
  if (!base) {
    base = createLeague(47, { ...DEFAULT_CONFIG, humanGmCount: 1 });
    fillRosterGaps(base);
    recomputeTeamRatings(base);
  }
  return structuredClone(base);
};
const r1 = (n: number): number => Math.round(n * 10) / 10;

function setup(): { s: LeagueState; code: string; star: Player; price: number } {
  const s = league();
  const code = Object.keys(s.teams)[0]!;
  const star = Object.values(s.players)
    .filter((p) => p.nfl_team === code && !p.retired && !p.free_agent && p.contract)
    .sort((a, b) => b.overall - a.overall)[0]!;
  // a last-year deal, so the tag applies; nothing else tagged
  star.contract!.years_remaining = 1;
  star.contract!.cap_hit_by_year = [star.contract!.cap_hit_by_year[0] ?? 10];
  star.contract!.franchise_tag_season = undefined;
  s.teams[code]!.cap.dead = 0;
  s.teams[code]!.cap.deadLater = [];
  recomputeTeamRatings(s);
  const probe = previewFranchiseTag(s, star);
  return { s, code, star, price: probe.price! };
}

describe("tag and option are checked against next year's cap", () => {
  it("accepts a tag the expiring payroll used to refuse: next year's cap is what counts, not this year's", () => {
    const { s, code, star, price } = setup();
    const team = s.teams[code]!;
    const nextYear = nextYearCommitments(s, code);
    const thisYear = team.cap.used;
    expect(thisYear).toBeGreaterThan(nextYear); // expiring deals (his own included) drop off
    team.cap.total = r1(nextYear + price + 1); // $1M of room next year
    expect(thisYear + price).toBeGreaterThan(team.cap.total); // the old check: refused
    expect(previewFranchiseTag(s, star).ok).toBe(true);
    expect(franchiseTag(s, star).ok).toBe(true);
  });

  it("refuses a tag the old check accepted when released guarantees land next year (the deferred dead money)", () => {
    const { s, code, star, price } = setup();
    const team = s.teams[code]!;
    const nextYear = nextYearCommitments(s, code);
    const deferred = 30;
    team.cap.deadLater = [deferred];
    team.cap.total = r1(nextYear + price + deferred - 2); // $2M short next year once the deferred money counts
    expect(team.cap.used + price).toBeLessThanOrEqual(team.cap.total); // the old check: accepted
    const r = previewFranchiseTag(s, star);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/next year's cap \$2\.0M over/);
  });

  it("counts this year's dead money only this year, and the deferred slot once", () => {
    const { s, code, star, price } = setup();
    const team = s.teams[code]!;
    const nextYear = nextYearCommitments(s, code);
    team.cap.total = r1(nextYear + price);
    team.cap.dead = 25; // this year's: it does not recur
    recomputeTeamRatings(s);
    expect(previewFranchiseTag(s, star).ok).toBe(true);
    team.cap.deadLater = [1.5];
    expect(previewFranchiseTag(s, star).ok).toBe(false);
    expect(nextYearCommitments(s, code)).toBeCloseTo(nextYear + 1.5, 1);
  });

  it("counts another player's tender against the fifth-year option, and his own old deal not at all", () => {
    const { s, code, star, price: tagPrice } = setup();
    const team = s.teams[code]!;
    const rookie = Object.values(s.players).find((p) => p.nfl_team === code && p.id !== star.id && !p.retired && !p.free_agent && p.contract)!;
    rookie.draft_info = { ...(rookie.draft_info ?? ({} as never)), round: 1 } as never;
    rookie.contract!.rookie_deal = true;
    rookie.contract!.years_remaining = 1;
    rookie.contract!.cap_hit_by_year = [rookie.contract!.cap_hit_by_year[0] ?? 2];
    rookie.contract!.option_exercised = false;
    recomputeTeamRatings(s);
    const opt = previewFifthYearOption(s, rookie);
    expect(opt.price).toBeGreaterThan(0);
    const nextYear = nextYearCommitments(s, code);
    team.cap.total = r1(nextYear + opt.price! + 0.5);
    expect(previewFifthYearOption(s, rookie).ok).toBe(true);
    star.contract!.franchise_tag_season = s.season;
    star.contract!.franchise_tag_price = tagPrice;
    expect(previewFifthYearOption(s, rookie).ok).toBe(false); // the tender is next year's money too
  });
});
