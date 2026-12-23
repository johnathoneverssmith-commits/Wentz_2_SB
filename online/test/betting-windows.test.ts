import { describe, expect, it } from "vitest";

import { betDisclosed } from "../src/betting/service.js";
import { fundsTimeline, installment, windowOf, windowPlan } from "../src/betting/windows.js";
import { ECONOMY_CONFIG } from "../src/economy/config.js";
import type { LeagueState } from "@/domain";

/** The window count, the allowance installments, the funds timeline and the disclosure rule: pure functions of the league's format. */
const league = (format: "nfl" | "humansOnly", teams: number, over: Partial<LeagueState> = {}): LeagueState =>
  ({ season: 2026, stage: "preseason", config: { leagueFormat: format }, teams: Object.fromEntries(Array.from({ length: teams }, (_, i) => [`T${i}`, {}])), seasonSegments: null, tradeDeadline: false, ...over }) as unknown as LeagueState;
const nfl = (over: Partial<LeagueState> = {}) => league("nfl", 32, over);

describe("the window count follows the format's shape", () => {
  it("NFL (18 weeks, deadline at 9) has four windows; so do humans-only leagues of 4 and 10 teams (18 weeks, deadline 9)", () => {
    expect(windowPlan(nfl()).count).toBe(4);
    expect(windowPlan(league("humansOnly", 10)).count).toBe(4);
    expect(windowPlan(league("humansOnly", 4)).count).toBe(4);
  });
  it("any other humans-only shape keeps two windows", () => {
    for (const n of [6, 8, 12, 14]) expect(windowPlan(league("humansOnly", n)).count).toBe(2);
  });
  it("the open window's index follows the stage and the segment", () => {
    expect(windowPlan(nfl()).index).toBe(1);
    expect(windowPlan(nfl({ stage: "regularSeason", seasonSegments: { ends: [4, 9, 13, 18], index: 0 } })).index).toBe(2);
    expect(windowPlan(nfl({ stage: "tradeDeadline", seasonSegments: { ends: [4, 9, 13, 18], index: 1 } })).index).toBe(3);
    expect(windowPlan(nfl({ stage: "regularSeason", seasonSegments: { ends: [4, 9, 13, 18], index: 2 } })).index).toBe(4);
    expect(windowPlan(nfl({ stage: "regularSeason", seasonSegments: { ends: [4, 9, 13, 18], index: 3 } })).index).toBeNull(); // no block left to sell
    expect(windowPlan(league("humansOnly", 6)).index).toBe(1);
  });
});

describe("the seasonal allowance is exact across windows", () => {
  it("installment i = floor(S*i/n) - floor(S*(i-1)/n), and the installments sum to S", () => {
    for (const total of [240, 250, 241, 1, 7]) {
      for (const n of [2, 4]) {
        const parts = Array.from({ length: n }, (_, i) => installment(total, i + 1, n));
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
      }
    }
    expect([1, 2, 3, 4].map((i) => installment(250, i, 4))).toEqual([62, 63, 62, 63]);
    expect([1, 2].map((i) => installment(250, i, 2))).toEqual([125, 125]);
    expect([1, 2, 3, 4].map((i) => installment(241, i, 4))).toEqual([60, 60, 60, 61]);
    expect([1, 2].map((i) => installment(241, i, 2))).toEqual([120, 121]);
    expect([1, 2, 3, 4].map((i) => installment(ECONOMY_CONFIG.seasonAllowance, i, 4))).toEqual([60, 60, 60, 60]);
    expect([1, 2].map((i) => installment(ECONOMY_CONFIG.seasonAllowance, i, 2))).toEqual([120, 120]);
  });
});

describe("the funds timeline: the checkpoint leaving a block settles it, with or without a new block", () => {
  it("NFL: block 1 settles when block 2 starts and funds window 3; block 2 settles on entering the deadline stage and funds window 3's later turns", () => {
    const t = fundsTimeline(nfl());
    expect(t.map((b) => b.weeks)).toEqual([[1, 4], [5, 9], [10, 13], [14, 18]]);
    expect(t.map((b) => b.usableFromWindow)).toEqual([3, 3, null, null]);
    expect(t[0]!.settlesWhen).toMatch(/Weeks 5/);
    expect(t[1]!.settlesWhen).toMatch(/trade-deadline stage/);
    expect(t[3]!.settlesWhen).toMatch(/playoffs/);
  });
  it("two-window formats: block 1 settles on entering the deadline stage and funds window 2; block 2 funds the next season", () => {
    const t = fundsTimeline(league("humansOnly", 8));
    expect(t.map((b) => b.usableFromWindow)).toEqual([2, null]);
    expect(t[0]!.settlesWhen).toMatch(/trade-deadline stage/);
  });
});

describe("disclosure: per leg, at the checkpoint that leaves the block", () => {
  const bet = (legs: unknown[], season = 2026) => ({ season, legs: legs as never });
  const game = (week: number) => ({ kind: "moneyline", game: { week, home: "A", away: "B" } });
  it("a game leg is disclosed once its block has been left (its week is before the window open now)", () => {
    const s = nfl({ stage: "regularSeason", seasonSegments: { ends: [4, 9, 13, 18], index: 0 } }); // window = weeks 5-9
    expect(betDisclosed(bet([game(3)]), s)).toBe(true);
    expect(betDisclosed(bet([game(6)]), s)).toBe(false);
  });
  it("a division future is disclosed from the playoffs on, a championship future only after the playoffs", () => {
    const div = bet([{ kind: "division", team: "A" }]);
    const champ = bet([{ kind: "champion", team: "A" }]);
    for (const stage of ["preseason", "regularSeason", "tradeDeadline"] as const) {
      expect(betDisclosed(div, nfl({ stage }))).toBe(false);
      expect(betDisclosed(champ, nfl({ stage }))).toBe(false);
    }
    expect(betDisclosed(div, nfl({ stage: "playoffs" }))).toBe(true);
    expect(betDisclosed(champ, nfl({ stage: "playoffs" }))).toBe(false); // the regular season ending does not disclose the title future
    expect(betDisclosed(champ, nfl({ stage: "offseasonDepthChart" }))).toBe(true);
  });
  it("a past season is disclosed", () => {
    expect(betDisclosed(bet([{ kind: "champion", team: "A" }], 2025), nfl())).toBe(true);
  });
  it("windowOf is what the rule reads: the open window is the block after the one just left", () => {
    const s = nfl({ stage: "regularSeason", seasonSegments: { ends: [4, 9, 13, 18], index: 1 } });
    expect(windowOf(s)?.firstWeek).toBe(10);
  });
});
