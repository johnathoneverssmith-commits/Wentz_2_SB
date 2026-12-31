import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { marketsFor, TOTALS_ONLY } from "../src/betting/config.js";
import { openDueDraft } from "../src/betting/gate.js";
import { board, placeBet, quoteBet } from "../src/betting/service.js";
import { pool } from "../src/db.js";
import { makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

/** Above Amplified only totals are offered (owner exception: the other game markets failed the accuracy bar at Extreme). */
describe("which markets a talent setting is offered", () => {
  const all = { BETTING_MARKETS: "all" } as NodeJS.ProcessEnv;
  it("is everything opened up to Amplified, and totals alone above it or for an unknown setting", () => {
    for (const scale of [1, 1.5]) expect([...marketsFor(scale, all)]).toEqual(["moneyline", "spread", "total", "future", "parlay"]);
    for (const scale of [1.6, 2, Number.NaN]) expect([...marketsFor(scale, all)]).toEqual(["total"]);
    expect(marketsFor(2, { BETTING_MARKETS: "moneyline,spread,parlay" } as NodeJS.ProcessEnv).size).toBe(0);
  });
});

describe("an Extreme league", () => {
  let f: Fixture;
  const was = process.env.BETTING_MARKETS;
  const talent = (impact: "amplified" | "extreme") => f.mutate((s) => void (s.config.talentImpact = impact));
  const game = async () => {
    const s = await f.raw();
    const g = s.schedule.find((x) => x.phase === "REG" && x.week === 1 && ![f.aTeam, f.bTeam].includes(x.homeTeam) && ![f.aTeam, f.bTeam].includes(x.awayTeam))!;
    return `${g.week}:${g.homeTeam}:${g.awayTeam}`;
  };
  beforeAll(async () => {
    f = await makeFixture("extreme", (db) => prepareDatabase(db));
    process.env.BETTING_MARKETS = "all";
    if (f.reachable) await talent("extreme");
  }, 240_000);
  afterAll(() => {
    if (was === undefined) delete process.env.BETTING_MARKETS;
    else process.env.BETTING_MARKETS = was;
  });
  const maybe = (name: string, fn: () => Promise<void>) => it(name, async (ctx) => (f.reachable ? fn() : ctx.skip()), 240_000);

  maybe("has a board of totals only, and says why", async () => {
    const b = await board(f.leagueId, f.users.a);
    expect(b.markets.enabled).toEqual(["total"]);
    expect(b.marketNote).toBe(TOTALS_ONLY);
    expect(b.offerings.length).toBeGreaterThan(0);
    for (const o of b.offerings) {
      expect(o.type).toBe("single");
      expect(o.legs[0]!.text).toMatch(/over|under/i);
    }
    expect(b.futures).toBeNull();
    for (const g of b.games) for (const m of g.markets) expect(m.req.kind).toBe("total");
  });

  maybe("refuses a moneyline, a spread and any parlay on quote, and quotes a total", async () => {
    const g = await game();
    for (const legs of [[{ kind: "moneyline", game: g, side: "home" }], [{ kind: "spread", game: g, side: "home" }], [{ kind: "total", game: g, side: "over" }, { kind: "total", game: g, side: "under" }]]) {
      await expect(quoteBet(f.leagueId, f.users.a, { legs, stake: 10 })).rejects.toThrow(TOTALS_ONLY);
    }
    expect((await quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "total", game: g, side: "over" }], stake: 10 })).type).toBe("single");
  });

  maybe("refuses at placement a moneyline quoted before the league turned Extreme, and drops it from a board already set", async () => {
    await talent("amplified");
    await pool.query(`DELETE FROM betting_drafts WHERE league_id = $1`, [f.leagueId]);
    const before = await board(f.leagueId, f.users.a);
    const other = before.offerings.find((o) => o.type === "parlay" || !/over|under/i.test(o.legs[0]!.text));
    expect(other).toBeDefined();
    const quoted = await quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "moneyline", game: await game(), side: "home" }], stake: 10 });
    await talent("extreme");
    await expect(placeBet(f.leagueId, f.users.a, { token: quoted.token, key: "extreme-placement", turn: before.draft!.turn })).rejects.toThrow(TOTALS_ONLY);
    expect((await board(f.leagueId, f.users.a)).offerings.map((o) => o.id)).not.toContain(other!.id);
  });

  maybe("is not held for betting when totals are not opened either", async () => {
    process.env.BETTING_MARKETS = "moneyline,spread,parlay";
    expect((await openDueDraft(f.leagueId, () => true)).exempt).toBe(true);
    await expect(quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "moneyline", game: await game(), side: "home" }], stake: 10 })).rejects.toThrow(TOTALS_ONLY);
    process.env.BETTING_MARKETS = "all";
  });
});
