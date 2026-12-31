import { bookReplays } from "../src/betting/config.js";
import { describe, expect, it } from "vitest";

import { MAX_PAYOUT, PRICING } from "../src/betting/config.js";
import { futuresBook, futureOddsX100, gameBasis, moneyline, oddsX100, phi, spread, teamStrengths, total, type PricingInput } from "../src/betting/pricing.js";
import {
  Refusal,
  assertLegAllowed,
  assertParlayAllowed,
  combinedOddsX100,
  priced,
  settleFromLegs,
  settleGameLeg,
  type Leg,
  type TeamMap,
} from "../src/betting/rules.js";
import { windowOf } from "../src/betting/windows.js";
import type { LeagueState } from "@/domain";

const teams: TeamMap = {
  AAA: { conference: "AFC", division: "East" }, AAB: { conference: "AFC", division: "East" },
  BBA: { conference: "AFC", division: "West" }, BBB: { conference: "AFC", division: "West" },
  CCA: { conference: "NFC", division: "East" }, CCB: { conference: "NFC", division: "East" },
  DDA: { conference: "NFC", division: "West" }, DDB: { conference: "NFC", division: "West" },
};
const game = (home: string, away: string, week = 1) => ({ week, home, away });
const ml = (home: string, away: string, side: "home" | "away", odds = 190): Leg => ({ kind: "moneyline", game: game(home, away), side, oddsX100: odds, affects: [home, away], text: "" });
const sp = (home: string, away: string, side: "home" | "away", line = -3.5): Leg => ({ kind: "spread", game: game(home, away), side, line, oddsX100: 191, affects: [home, away], text: "" });
const tot = (home: string, away: string, side: "over" | "under", line = 41.5): Leg => ({ kind: "total", game: game(home, away), side, line, oddsX100: 191, affects: [home, away], text: "" });
const fut = (kind: "division" | "champion", team: string): Leg => ({ kind: kind, team, oddsX100: 500, affects: Object.keys(teams).filter((c) => teams[c]!.conference === teams[team]!.conference && teams[c]!.division === teams[team]!.division), text: "" });
const ctx = (ownTeam: string | null, excluded: [string, string][] = []) => ({ ownTeam, excluded: new Map(excluded), teams });
const refused = (f: () => void, code: string) => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(Refusal);
    expect((e as Refusal).code).toBe(code);
    return;
  }
  throw new Error(`expected a refusal (${code})`);
};

describe("own team: back it to win, never bet against it", () => {
  it("allows its moneyline on its own side, from either venue", () => {
    assertLegAllowed(ml("AAA", "BBA", "home"), ctx("AAA"));
    assertLegAllowed(ml("BBA", "AAA", "away"), ctx("AAA"));
  });
  it("allows its division title and its league title", () => {
    assertLegAllowed(fut("division", "AAA"), ctx("AAA"));
    assertLegAllowed(fut("champion", "AAA"), ctx("AAA"));
  });
  it("refuses the opponent's moneyline, every spread and total on its games, and the loss side", () => {
    refused(() => assertLegAllowed(ml("AAA", "BBA", "away"), ctx("AAA")), "own_team");
    refused(() => assertLegAllowed(sp("AAA", "BBA", "home"), ctx("AAA")), "own_team");
    refused(() => assertLegAllowed(sp("AAA", "BBA", "away"), ctx("AAA")), "own_team");
    refused(() => assertLegAllowed(tot("AAA", "BBA", "over"), ctx("AAA")), "own_team");
    refused(() => assertLegAllowed(tot("BBA", "AAA", "under"), ctx("AAA")), "own_team");
  });
  it("refuses indirect bets against it: a rival's division title, anyone else's league title", () => {
    refused(() => assertLegAllowed(fut("division", "AAB"), ctx("AAA")), "own_team");
    refused(() => assertLegAllowed(fut("champion", "BBA"), ctx("AAA")), "own_team");
  });
  it("leaves unrelated games and other divisions' titles alone", () => {
    assertLegAllowed(ml("BBA", "BBB", "home"), ctx("AAA"));
    assertLegAllowed(tot("CCA", "CCB", "over"), ctx("AAA"));
    assertLegAllowed(fut("division", "BBA"), ctx("AAA"));
  });
  it("validates every leg of a parlay independently", () => {
    const legs = [ml("BBA", "BBB", "home"), tot("AAA", "BBA", "over")];
    assertParlayAllowed(legs);
    expect(() => legs.forEach((l) => assertLegAllowed(l, ctx("AAA")))).toThrow(Refusal);
  });
});

describe("event-purchase exclusion", () => {
  it("blocks every leg shape that depends on the team", () => {
    const ex = ctx(null, [["BBA", "bought an event for"]]);
    refused(() => assertLegAllowed(ml("BBA", "BBB", "home"), ex), "event_purchase");
    refused(() => assertLegAllowed(sp("CCA", "BBA", "away"), ex), "event_purchase");
    refused(() => assertLegAllowed(tot("BBA", "CCB", "under"), ex), "event_purchase");
    refused(() => assertLegAllowed(fut("division", "BBB"), ex), "event_purchase"); // BBA is in BBB's division
    refused(() => assertLegAllowed(fut("champion", "BBA"), ex), "event_purchase");
    assertLegAllowed(ml("CCA", "CCB", "home"), ex);
  });
});

describe("parlays", () => {
  it("accept 2 to the maximum legs in different games", () => {
    assertParlayAllowed([ml("AAA", "BBA", "home"), tot("AAB", "BBB", "over")]);
  });
  it("refuse correlated legs on one game and futures, rather than multiplying", () => {
    refused(() => assertParlayAllowed([ml("AAA", "BBA", "home"), sp("AAA", "BBA", "home")]), "parlay_correlated");
    refused(() => assertParlayAllowed([ml("AAA", "BBA", "home"), tot("AAA", "BBA", "over")]), "parlay_correlated");
    refused(() => assertParlayAllowed([ml("AAA", "BBA", "home"), fut("division", "CCA")]), "parlay_futures");
    refused(() => assertParlayAllowed([ml("AAA", "BBA", "home")]), "parlay_size");
    refused(() => assertParlayAllowed(Array.from({ length: 4 }, (_, i) => ml(`H${i}`, `A${i}`, "home"))), "parlay_size");
  });
  it("multiply decimal odds in whole hundredths and cap the return", () => {
    expect(combinedOddsX100([{ oddsX100: 200 }, { oddsX100: 150 }])).toBe(300);
    const t = priced(100, [ml("A", "B", "home", 10_000), ml("C", "D", "home", 10_000)]);
    expect(t.totalReturn).toBe(MAX_PAYOUT);
    expect(t.capped).toBe(true);
    expect(t.netProfit).toBe(MAX_PAYOUT - 100);
  });
});

describe("settlement arithmetic", () => {
  it("moneyline: a tie is a push", () => {
    expect(settleGameLeg(ml("A", "B", "home"), { homeScore: 20, awayScore: 20 })).toBe("push");
    expect(settleGameLeg(ml("A", "B", "home"), { homeScore: 21, awayScore: 20 })).toBe("won");
    expect(settleGameLeg(ml("A", "B", "away"), { homeScore: 21, awayScore: 20 })).toBe("lost");
  });
  it("spread and total: exactly on the number is a push, half points never", () => {
    expect(settleGameLeg(sp("A", "B", "home", -3), { homeScore: 24, awayScore: 21 })).toBe("push");
    expect(settleGameLeg(sp("A", "B", "home", -3.5), { homeScore: 24, awayScore: 21 })).toBe("lost");
    expect(settleGameLeg(sp("A", "B", "away", -3.5), { homeScore: 24, awayScore: 21 })).toBe("won");
    expect(settleGameLeg(tot("A", "B", "over", 45), { homeScore: 24, awayScore: 21 })).toBe("push");
    expect(settleGameLeg(tot("A", "B", "under", 45.5), { homeScore: 24, awayScore: 21 })).toBe("won");
  });
  it("canceled games void their legs", () => {
    expect(settleGameLeg(ml("A", "B", "home"), { homeScore: 0, awayScore: 0, canceled: true })).toBe("void");
  });
  it("parlay: a pushed leg drops out at 1.00, a lost leg loses all, all returned refunds", () => {
    const legs = [ml("A", "B", "home", 200), ml("C", "D", "home", 150), ml("E", "F", "home", 300)];
    expect(settleFromLegs(50, legs, ["won", "won", "won"]).totalReturn).toBe(450);
    expect(settleFromLegs(50, legs, ["won", "push", "won"]).totalReturn).toBe(300);
    expect(settleFromLegs(50, legs, ["won", "lost", "push"])).toMatchObject({ status: "lost", totalReturn: 0 });
    expect(settleFromLegs(50, legs, ["push", "void", "push"])).toMatchObject({ status: "push", totalReturn: 50 });
    expect(settleFromLegs(50, legs, ["void", "void", "void"])).toMatchObject({ status: "void", totalReturn: 50 });
  });
});

describe("pricing model", () => {
  const mk = (n: number): PricingInput => {
    const codes = Object.keys(teams);
    const players = codes.flatMap((c, i) => ["QB", "RB", "WR", "TE", "OT", "OG", "C", "EDGE", "DT", "ILB", "CB", "S"].flatMap((pos) => Array.from({ length: 5 }, (_, k) => ({ position: pos, overall: 60 + ((i * 3 + k * 2 + n) % 25), nfl_team: c }))));
    return { leagueId: "L", season: 2026, players, schedule: codes.flatMap((h, i) => [{ week: 1, homeTeam: h, awayTeam: codes[(i + 1) % codes.length]! }]), teams, talentScale: 1 };
  };
  it("phi is a CDF", () => {
    expect(phi(0)).toBeCloseTo(0.5, 5);
    expect(phi(1.96)).toBeCloseTo(0.975, 3);
  });
  it("outcomes sum to 1 and sides mirror", () => {
    const b = { margin: 4, total: 44 };
    for (const o of [moneyline(b, "home"), spread(b, -3, "home"), total(b, 44, "over")]) expect(o.win + o.lose + o.push).toBeCloseTo(1, 6);
    expect(moneyline(b, "home").win).toBeCloseTo(moneyline(b, "away").lose, 9);
    expect(spread(b, -3.5, "home").push).toBe(0);
    expect(spread(b, -3, "home").push).toBeGreaterThan(0);
  });
  it("a favourite is shorter than an underdog and the book keeps a margin", () => {
    const b = { margin: 7, total: 41 };
    const fav = oddsX100(moneyline(b, "home"), "game");
    const dog = oddsX100(moneyline(b, "away"), "game");
    expect(fav).toBeLessThan(dog);
    const pf = moneyline(b, "home");
    const pd = moneyline(b, "away");
    expect(1 / (fav / 100) + 1 / (dog / 100)).toBeGreaterThan(1 + 0.02);
    expect(pf.win + pd.win + pf.push).toBeCloseTo(1, 5);
  });
  it("a better roster is favoured, and talent impact widens the gap", () => {
    const inp = mk(0);
    const lift = (team: string, by: number) => ({ ...inp, players: inp.players.map((p) => (p.nfl_team === team ? { ...p, overall: Math.min(99, p.overall + by) } : p)) });
    const margin = (i: PricingInput) => gameBasis(teamStrengths(i, Object.keys(teams)), "AAA", "BBA").margin;
    expect(margin(lift("AAA", 12))).toBeGreaterThan(margin(inp));
    expect(margin({ ...lift("AAA", 12), talentScale: 1.5 }) - margin({ ...inp, talentScale: 1.5 })).toBeGreaterThan(margin(lift("AAA", 12)) - margin(inp));
  });
  it("futures: deterministic for the same inputs (no rerolls), probabilities sum to one per division and for the title", () => {
    const inp = mk(1);
    const a = futuresBook(inp);
    const b = futuresBook({ ...inp });
    expect(b).toBe(a);
    const champ = Object.values(a.champion).reduce((s, x) => s + x, 0);
    expect(champ).toBeGreaterThan(0.99);
    expect(champ).toBeLessThan(1.1);
    expect(futureOddsX100(a.champion["AAA"]!)).toBeGreaterThan(100);
  });
  it("game basis is the same for the same public rosters", () => {
    const one = gameBasis(teamStrengths(mk(2), Object.keys(teams)), "AAA", "BBA");
    const two = gameBasis(teamStrengths(mk(2), Object.keys(teams)), "AAA", "BBA");
    expect(two).toEqual(one);
    expect(one.total).toBeGreaterThan(0);
  });
});

describe("windows are a function of the stage and the schedule only", () => {
  const shape = (extra: Partial<LeagueState>): LeagueState => ({ season: 2026, stage: "preseason", config: {}, teams: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`T${i}`, {}])), ...extra }) as unknown as LeagueState;
  it("preseason opens the first block and futures", () => {
    const w = windowOf(shape({ seasonSegments: { ends: [4, 9, 13, 18], index: 0 } }));
    expect(w).toMatchObject({ firstWeek: 1, lastWeek: 4, futures: true, lockKey: "2026:reg:w1" });
  });
  it("each regular-season checkpoint opens exactly the next segment, never futures", () => {
    expect(windowOf(shape({ stage: "regularSeason", seasonSegments: { ends: [4, 9, 13, 18], index: 0 } }))).toMatchObject({ firstWeek: 5, lastWeek: 9, futures: false });
    expect(windowOf(shape({ stage: "tradeDeadline", seasonSegments: { ends: [4, 9, 13, 18], index: 1 } }))).toMatchObject({ firstWeek: 10, lastWeek: 13 });
    expect(windowOf(shape({ stage: "regularSeason", seasonSegments: { ends: [4, 9, 13, 18], index: 3 } }))).toBeNull();
  });
  it("is closed outside the season", () => {
    expect(windowOf(shape({ stage: "freeAgency" }))).toBeNull();
    expect(windowOf(shape({ stage: "playoffs" }))).toBeNull();
  });
});

describe("the feature flag", () => {
  it("is off in production unless a server turns it on, and on under test", async () => {
    const { bettingEnabled } = await import("../src/betting/config.js");
    expect(bettingEnabled({ NODE_ENV: "production" })).toBe(false);
    expect(bettingEnabled({})).toBe(false);
    expect(bettingEnabled({ BETTING_ENABLED: "1" })).toBe(true);
    expect(bettingEnabled({ BETTING_ENABLED: "true" })).toBe(false);
  });
});

describe("how often the book plays each game", () => {
  it("plays twice as often at Extreme, and as before at Realistic and Amplified", () => {
    expect([1, 1.5, 2].map(bookReplays)).toEqual([400, 400, 800]);
  });
});
