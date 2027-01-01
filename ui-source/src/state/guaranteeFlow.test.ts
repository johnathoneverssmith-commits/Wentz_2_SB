import { describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";

import { restructureContract } from "./contracts.ts";
import { checkRelease, applyRelease, planStaffTrim } from "./reconciliation.ts";
import { releaseCharge, releaseObligation } from "./releaseCost.ts";
import { applyTrade, beginDraft, checkTrade, runAiPicks, signAiDraftPicks } from "./rules.ts";
import { ensureDraftPicks } from "./draftPicks.ts";
import { toPracticeSquad } from "./practiceSquad.ts";
import { capUsedOf, createLeague, DEFAULT_CONFIG, expireContracts, fillRosterGaps, recomputeTeamRatings } from "./seed.ts";
import { beginTradeDeadline, proposeAtDeadline, respondAtDeadline } from "./tradeDeadline.ts";

/**
 * A guaranteed contract through the REAL paths: the trade deadline's propose/respond, the GM release (`applyRelease`,
 * what the store's releasePlayer calls), the staff trim, and the year rollover (`expireContracts`).
 *
 * THE TRADE RULE (implemented in `applyTrade`): the contract object moves with the player, guarantee and all, and his
 * `team_id` follows. Obligations that earlier releases left on a team (`cap.dead`, `cap.deadLater`) stay with the team
 * that released him; they are not assets and never travel. The team that holds the player when he is released owes
 * what is unpaid on his deal at that moment.
 */
function league(): LeagueState {
  const s = createLeague(5, { ...DEFAULT_CONFIG, humanGmCount: 2, fantasyDraft: false });
  fillRosterGaps(s);
  const [a, b] = s.gms;
  a!.isHuman = true;
  a!.teamCode = "GB";
  b!.isHuman = true;
  b!.teamCode = "KC";
  for (const g of s.gms.slice(2)) g.isHuman = false;
  recomputeTeamRatings(s);
  return s;
}
const hits = (n: number[]) => n.reduce((a, b) => a + b, 0);
const setDeal = (p: Player, h: number[], guaranteed: number): void => {
  const c = p.contract!;
  c.years_remaining = h.length;
  c.cap_hit_by_year = [...h];
  c.total_value = hits(h);
  c.guaranteed = guaranteed;
  c.signing_bonus = 0;
  delete c.prorated_per_year;
  delete c.structure;
  delete c.salary_by_year;
  delete c.guaranteed_by_year;
  delete c.restructured_season;
};
/** two mid-rated, same-position players, one per team, so the league vote lets the swap through */
function pair(s: LeagueState): { x: Player; y: Player } {
  const mid = (t: string) =>
    Object.values(s.players)
      .filter((p) => p.nfl_team === t && !p.retired && p.position === "WR" && p.overall >= 60 && p.overall < 75)
      .sort((a, b) => a.overall - b.overall || a.id.localeCompare(b.id));
  return { x: mid("GB")[0]!, y: mid("KC")[0]! };
}
/** the deadline trade, through propose + respond */
function tradeAtDeadline(s: LeagueState, x: Player, y: Player): void {
  s.stage = "tradeDeadline";
  beginTradeDeadline(s);
  const d = s.tradeDeadline!;
  d.index = d.order.indexOf("GB");
  expect(proposeAtDeadline(s, "GB", "KC", [{ kind: "player", playerId: x.id }], [{ kind: "player", playerId: y.id }]).ok).toBe(true);
  const r = respondAtDeadline(s, "KC", { kind: "accept" });
  expect(r.ok && !r.blocked, r.blocked ?? r.reason).toBe(true);
}
const rel = (s: LeagueState, p: Player): void => {
  const t = p.nfl_team;
  expect(checkRelease(s, t, p.id).ok).toBe(true);
  applyRelease(s, t, p.id);
  recomputeTeamRatings(s);
};
const later = (s: LeagueState, t: string) => s.teams[t]!.cap.deadLater ?? [];

describe("guarantee through trade, release and rollover", () => {
  it("a deadline trade carries the contract and its guarantee; earlier dead money stays with the releasing team", () => {
    const s = league();
    const { x, y } = pair(s);
    setDeal(x, [10, 10, 10], 24);
    s.teams.GB!.cap.dead = 2;
    s.teams.GB!.cap.deadLater = [4];
    recomputeTeamRatings(s);
    const gbUsed = s.teams.GB!.cap.used;
    const kcUsed = s.teams.KC!.cap.used;
    const yHit = y.contract!.cap_hit_by_year[0]!;
    tradeAtDeadline(s, x, y);
    expect(x.nfl_team).toBe("KC");
    expect(x.contract!.team_id).toBe("KC");
    expect(x.contract!.guaranteed).toBe(24);
    expect(y.nfl_team).toBe("GB");
    expect(s.teams.GB!.cap.dead).toBe(2);
    expect(later(s, "GB")).toEqual([4]);
    expect(later(s, "KC")).toEqual([]);
    // cap moves with the contracts, exactly once, and the two teams together are unchanged
    expect(s.teams.GB!.cap.used).toBeCloseTo(gbUsed - 10 + yHit, 1);
    expect(s.teams.KC!.cap.used).toBeCloseTo(kcUsed + 10 - yHit, 1);
    expect(s.teams.GB!.cap.used + s.teams.KC!.cap.used).toBeCloseTo(gbUsed + kcUsed, 1);
  });

  it("trade, release by the new team, then roll the years: charged once, on the releasing team, then cleared", () => {
    const s = league();
    const { x, y } = pair(s);
    setDeal(x, [10, 10, 10], 24);
    tradeAtDeadline(s, x, y);
    const ch = releaseCharge(x);
    expect(ch.now + hits(ch.later)).toBeCloseTo(24, 1); // the whole guarantee, once
    const gbBefore = { ...s.teams.GB!.cap, deadLater: [...later(s, "GB")] };
    const kcDead = s.teams.KC!.cap.dead;
    rel(s, x);
    expect(s.teams.KC!.cap.dead).toBeCloseTo(kcDead + ch.now, 1);
    expect(later(s, "KC")).toEqual(ch.later);
    expect(s.teams.GB!.cap.dead).toBe(gbBefore.dead); // the old team owes nothing for him
    expect(later(s, "GB")).toEqual(gbBefore.deadLater);
    expect(s.teams.KC!.cap.used).toBeCloseTo(capUsedOf(s, "KC"), 1);
    const expected = [ch.now, ...ch.later, 0];
    const seen: number[] = [s.teams.KC!.cap.dead - kcDead];
    for (let yr = 1; yr <= 3; yr++) {
      expireContracts(s);
      seen.push(s.teams.KC!.cap.dead);
    }
    // this year's share is the release's own; each later share lands in its year; then it is gone
    expect(seen[1]).toBeCloseTo(expected[1]!, 1);
    expect(seen[2]).toBeCloseTo(expected[2] ?? 0, 1);
    expect(seen[3]).toBe(0);
    expect(later(s, "KC")).toEqual([]);
    expect(seen[0]! + seen[1]! + seen[2]!).toBeCloseTo(24, 1);
  });

  it("a year played before the release pays the guarantee down: trade, roll, release owes what is left", () => {
    const s = league();
    const { x, y } = pair(s);
    setDeal(x, [10, 10, 10], 24);
    tradeAtDeadline(s, x, y);
    expireContracts(s); // the year just played pays 10 of the guarantee
    expect(x.contract!.guaranteed).toBe(14);
    expect(x.contract!.team_id).toBe("KC");
    expect(releaseObligation(x)).toBeCloseTo(14, 1);
    rel(s, x);
    expect(s.teams.KC!.cap.dead + hits(later(s, "KC"))).toBeCloseTo(14, 1);
  });

  it("restructure before the trade and again (a later season) before the release neither erases nor duplicates the guarantee", () => {
    const s = league();
    const { x, y } = pair(s);
    setDeal(x, [14, 14, 14, 14], 20);
    const hitsBefore = hits(x.contract!.cap_hit_by_year);
    expect(restructureContract(x, s.season).ok).toBe(true);
    const conv1 = x.contract!.signing_bonus;
    expect(conv1).toBeGreaterThan(0);
    expect(x.contract!.guaranteed).toBeCloseTo(20 + conv1, 1);
    expect(hits(x.contract!.cap_hit_by_year)).toBeCloseTo(hitsBefore, 1);
    tradeAtDeadline(s, x, y);
    expect(x.contract!.guaranteed).toBeCloseTo(20 + conv1, 1); // the trade neither adds nor drops it
    expect(restructureContract(x, s.season).ok).toBe(false); // one a season, whoever holds him
    expireContracts(s);
    const g1 = x.contract!.guaranteed;
    expect(restructureContract(x, s.season + 1).ok).toBe(true);
    const conv2 = x.contract!.signing_bonus - conv1;
    expect(x.contract!.guaranteed).toBeCloseTo(g1 + conv2, 1);
    const left = hits(x.contract!.cap_hit_by_year.slice(0, x.contract!.years_remaining));
    // owes the guarantee, never more than he had left to be paid, and not the guarantee plus the bonus again
    const owed = releaseObligation(x);
    expect(owed).toBeLessThanOrEqual(Math.min(x.contract!.guaranteed, left) + 0.11);
    expect(owed).toBeGreaterThanOrEqual(Math.min(g1, left) - 0.11);
    const kc = s.teams.KC!;
    const before = kc.cap.dead + hits(later(s, "KC"));
    rel(s, x);
    expect(kc.cap.dead + hits(later(s, "KC")) - before).toBeCloseTo(owed, 1);
  });

  it("a drafted rookie is guaranteed through year one; a traded pick's rookie belongs to the new owner; trade, release and rollover owe that year once", () => {
    const s = league();
    for (const g of s.gms) g.isHuman = false;
    s.stage = "offseasonDraft";
    ensureDraftPicks(s, s.season); // the offseason keeps the draft year's picks tradeable until the draft
    const draftYear = s.season;
    // GB sells its first-round pick to KC through the ordinary trade path before the draft
    const key = Object.keys(s.draftPicks).find((k) => s.draftPicks[k]!.round === 1 && s.draftPicks[k]!.originalTeam === "GB" && s.draftPicks[k]!.year === draftYear)!;
    expect(key).toBeTruthy();
    const t = { fromTeam: "GB", toTeam: "KC", fromAssets: [{ kind: "pick" as const, pick: s.draftPicks[key]! }], toAssets: [] };
    expect(checkTrade(s, t).ok).toBe(true);
    applyTrade(s, { id: "t1", ...t, aiValueDelta: 0, aiAcceptLikelihood: 0, status: "accepted" });
    expect(s.draftPicks[key]!.ownedBy).toBe("KC");
    const known = new Set(Object.keys(s.players));
    beginDraft(s, "rookie");
    runAiPicks(s);
    signAiDraftPicks(s);
    const mine = s.draft!.results.filter((r) => r.selectedId && r.round === 1 && r.teamCode === "KC");
    expect(s.draft!.results.filter((r) => r.round === 1 && r.teamCode === "GB")).toHaveLength(0); // sold
    expect(mine.length).toBeGreaterThanOrEqual(2); // KC's own first and GB's
    // every first-round rookie: guaranteed through the first year (the slot), on his drafting team's books
    for (const r of mine) {
      const p = s.players[`p_rookie_${r.selectedId}`]!;
      expect(known.has(p.id)).toBe(false); // a new player from this draft
      expect(p.contract!.team_id).toBe("KC");
      expect(p.contract!.guaranteed).toBeCloseTo(p.contract!.signing_bonus, 1);
      expect(p.contract!.guaranteed).toBeLessThan(hits(p.contract!.cap_hit_by_year));
    }
    const rookie = s.players[`p_rookie_${mine[0]!.selectedId}`]!;
    recomputeTeamRatings(s);
    // traded on: the guarantee goes with him; released by the buyer, he owes year one, once
    const code = "GB";
    const kc = s.teams.KC!;
    s.stage = "regularSeason";
    const g0 = rookie.contract!.guaranteed;
    applyTrade(s, { id: "t2", fromTeam: "KC", toTeam: code, fromAssets: [{ kind: "player", playerId: rookie.id }], toAssets: [], aiValueDelta: 0, aiAcceptLikelihood: 0, status: "accepted" });
    expect(rookie.contract!.team_id).toBe(code);
    expect(rookie.contract!.guaranteed).toBe(g0);
    const deadBefore = kc.cap.dead + hits(later(s, "KC"));
    const gb = s.teams[code]!;
    const gbBefore = gb.cap.dead + hits(later(s, code));
    const owed = releaseObligation(rookie);
    expect(owed).toBeCloseTo(Math.min(g0, hits(rookie.contract!.cap_hit_by_year)), 0);
    rel(s, rookie);
    expect(gb.cap.dead + hits(later(s, code)) - gbBefore).toBeCloseTo(owed, 1);
    expect(kc.cap.dead + hits(later(s, "KC"))).toBeCloseTo(deadBefore, 1);
    for (let i = 0; i < 5; i++) expireContracts(s);
    expect(gb.cap.dead).toBe(0);
    expect(later(s, code)).toEqual([]);
  });

  it("a practice-squad release owes the squad deal's own price once, with no guarantee carried over", () => {
    const s = league();
    const p = Object.values(s.players).find((x) => x.nfl_team === "GB" && x.years_pro <= 2 && (x.contract?.cap_hit_by_year[0] ?? 99) < 1.5)!;
    expect(p).toBeTruthy();
    setDeal(p, [p.contract!.cap_hit_by_year[0]!, 1, 1], 3);
    expect(toPracticeSquad(s, p).ok).toBe(true);
    recomputeTeamRatings(s);
    expect(p.contract!.guaranteed).toBe(0);
    const before = s.teams.GB!.cap.dead;
    const ch = releaseCharge(p);
    expect(ch.later).toEqual([]);
    applyRelease(s, "GB", p.id);
    recomputeTeamRatings(s);
    expect(s.teams.GB!.cap.dead).toBeCloseTo(before + ch.now, 1);
    expect(s.teams.GB!.cap.used).toBeCloseTo(capUsedOf(s, "GB"), 1);
  });

  it("the staff trim plans on a copy: it never touches the league's own deadLater", () => {
    const s = league();
    const t = s.teams.GB!;
    t.cap.deadLater = [3, 2];
    const extras: Player[] = [];
    for (const p of Object.values(s.players).filter((x) => x.free_agent && !x.retired).slice(0, 4)) {
      p.free_agent = false;
      p.nfl_team = "GB";
      p.overall = 1;
      p.contract = { team_id: "GB", years_remaining: 3, total_value: 30, guaranteed: 24, cap_hit_by_year: [10, 10, 10], signing_bonus: 0 };
      extras.push(p);
    }
    const planned = planStaffTrim(s, "GB");
    expect(planned.length).toBeGreaterThan(0);
    expect(t.cap.deadLater).toEqual([3, 2]);
    expect(t.cap.dead).toBe(0);
  });
});
