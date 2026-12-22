import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { signSession } from "../src/auth.js";
import { MARKET_KINDS, enabledMarkets, exposureLimits } from "../src/betting/config.js";
import { checkActivation, setPrerequisitesForTest } from "../src/betting/prerequisites.js";
import { board, quoteBet } from "../src/betting/service.js";
import { placeTurn } from "./helpers/betting-turn.js";
import { pool } from "../src/db.js";
import { server } from "../src/index.js";
import { allPrerequisites, makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

/**
 * Per-market gates, activation prerequisites and the separate futures limit. Native PostgreSQL, synthetic accounts.
 */
let f: Fixture;
let baseUrl = "";
const game = (s: LeagueState, week: number, avoid: string[]) => s.schedule.find((g) => g.phase === "REG" && g.week === week && !avoid.includes(g.homeTeam) && !avoid.includes(g.awayTeam))!;
const key = (g: { week: number; homeTeam: string; awayTeam: string }) => `${g.week}:${g.homeTeam}:${g.awayTeam}`;
const MARKETS_ENV = process.env.BETTING_MARKETS;

beforeAll(async () => {
  f = await makeFixture("gate", (db) => prepareDatabase(db));
  if (f.reachable) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
});
beforeEach(async () => {
  if (f.reachable) await f.restore();
  setPrerequisitesForTest(allPrerequisites);
});
afterEach(() => {
  if (MARKETS_ENV === undefined) delete process.env.BETTING_MARKETS;
  else process.env.BETTING_MARKETS = MARKETS_ENV;
  delete process.env.BETTING_MAX_FUTURES_EXPOSURE;
  delete process.env.BETTING_MAX_OPEN_EXPOSURE;
});
afterAll(async () => {
  if (f.reachable) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.teardown();
  }
  await pool.end().catch(() => {});
});
const maybe = (name: string, fn: () => Promise<void>, ms = 60_000) =>
  it(process.env.DATABASE_URL ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!f.reachable) return;
    await fn();
  }, ms);
const refusal = async (p: Promise<unknown>) => ((await p.then(() => null, (e: Error) => e)) as Error | null)?.message ?? null;

describe("each market kind has its own gate", () => {
  it("every gate is closed unless named; naming one opens only that one", () => {
    expect([...enabledMarkets({})]).toEqual([]);
    for (const k of MARKET_KINDS) expect([...enabledMarkets({ BETTING_MARKETS: k })]).toEqual([k]);
    expect([...enabledMarkets({ BETTING_MARKETS: "moneyline, total" })].sort()).toEqual(["moneyline", "total"]);
    expect([...enabledMarkets({ BETTING_MARKETS: "MONEYLINE;spread" })]).toEqual([]); // a malformed list opens nothing
    expect(enabledMarkets({ BETTING_MARKETS: "all" }).size).toBe(MARKET_KINDS.length);
    expect([...enabledMarkets({ NODE_ENV: "production" })]).toEqual([]);
  });

  maybe("with only moneyline open, spread, total, futures and parlays are refused by name, and the board offers only moneylines", async () => {
    process.env.BETTING_MARKETS = "moneyline";
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const g2 = game(s, 2, [f.aTeam, f.bTeam]);
    const ml = { kind: "moneyline", game: key(g), side: "home" };
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "spread", game: key(g), side: "home" }], stake: 20 }))).toMatch(/spread market isn't available/);
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 }))).toMatch(/total market isn't available/);
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "champion", team: "GB" }], stake: 20 }))).toMatch(/futures aren't available/);
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "division", team: "GB" }], stake: 20 }))).toMatch(/futures aren't available/);
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [ml, { kind: "moneyline", game: key(g2), side: "away" }], stake: 20 }))).toMatch(/Parlays aren't available/);
    expect((await f.bet(f.users.a, [ml], 20)).placed.bet.status).toBe("open");
    const view = await board(f.leagueId, f.users.a);
    expect(view.markets.enabled).toEqual(["moneyline"]);
    expect(view.games.length).toBeGreaterThan(0);
    for (const gm of view.games) expect(gm.markets.every((m) => m.req.kind === "moneyline")).toBe(true);
    expect(view.futures).toBeNull();
  });

  maybe("opening one gate never opens another; a parlay needs its own gate AND each leg's", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const g2 = game(s, 2, [f.aTeam, f.bTeam]);
    const ml = { kind: "moneyline", game: key(g), side: "home" };
    const tot = { kind: "total", game: key(g2), side: "over" };
    process.env.BETTING_MARKETS = "parlay"; // the parlay gate alone: no leg market is open
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [ml, tot], stake: 20 }))).toMatch(/moneyline market isn't available|total market isn't available/);
    process.env.BETTING_MARKETS = "parlay,moneyline"; // one leg's gate is still shut
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [ml, tot], stake: 20 }))).toMatch(/total market isn't available/);
    process.env.BETTING_MARKETS = "parlay,moneyline,total";
    expect((await f.bet(f.users.a, [ml, tot], 20)).placed.bet.type).toBe("parlay");
    process.env.BETTING_MARKETS = "moneyline,total"; // leg gates without the parlay gate
    expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [ml, tot], stake: 20 }))).toMatch(/Parlays aren't available/);
    process.env.BETTING_MARKETS = "future";
    expect((await f.bet(f.users.b, [{ kind: "champion", team: f.bTeam }], 20)).placed.bet.type).toBe("future");
    expect(await refusal(quoteBet(f.leagueId, f.users.b, { legs: [{ kind: "spread", game: key(g), side: "home" }], stake: 20 }))).toMatch(/spread market isn't available/);
  });

  maybe("a gate that closes later never strands a bet already placed: it still settles and still reads", async () => {
    process.env.BETTING_MARKETS = "all";
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    await f.bet(f.users.a, [{ kind: "moneyline", game: key(g), side: "home" }], 20);
    process.env.BETTING_MARKETS = "";
    const view = await board(f.leagueId, f.users.a);
    expect(view.bets.length).toBe(1);
    expect(view.games).toEqual([]);
    expect(view.balance.reserved).toBe(20);
  });
});

describe("activation requires the protections it depends on", () => {
  const missing = (...ids: string[]) => async () => (await allPrerequisites()).map((p) => (ids.includes(p.id) ? { ...p, ok: false, detail: "absent in this test" } : p));

  for (const id of ["private_randomness_module", "private_randomness_league", "precompute_interface"] as const) {
    maybe(`without ${id}: no quote, no placement, no markets, nothing debited, no account opened`, async () => {
      const s = await f.raw();
      const g = game(s, 1, [f.aTeam, f.bTeam]);
      const legs = [{ kind: "moneyline", game: key(g), side: "home" }];
      const good = await quoteBet(f.leagueId, f.users.a, { legs, stake: 20 }); // while everything is present
      const before = await f.snapshot(f.users.a);
      setPrerequisitesForTest(missing(id));
      expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs, stake: 20 }))).toMatch(/isn't available on this server yet/);
      expect(await refusal(placeTurn(f.leagueId, f.users.a, { token: good.token, key: f.idem() }))).toMatch(/isn't available on this server yet/);
      const view = await board(f.leagueId, f.users.a);
      expect(view.activation.ok).toBe(false);
      expect(view.games).toEqual([]);
      expect(view.futures).toBeNull();
      expect(view.window).toBeNull();
      expect(view.closedReason).toMatch(/isn't available on this server yet/);
      expect(JSON.stringify(view.activation)).not.toMatch(/hiddenDraws|prepare\.ts|\.ts\b/); // no file names to a participant
      expect(await f.snapshot(f.users.a)).toEqual(before);
      expect(before).toBeNull(); // and while inactive, not even an account (a starting grant) is opened by looking
    });
  }

  maybe("a bet placed while active still settles and reads after activation is lost", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    await f.bet(f.users.a, [{ kind: "moneyline", game: key(g), side: "home" }], 20);
    setPrerequisitesForTest(missing("private_randomness_module"));
    const view = await board(f.leagueId, f.users.a);
    expect(view.bets.length).toBe(1);
    expect(view.balance.reserved).toBe(20);
  });

  maybe("/features reports betting only while activation holds, and the routes answer 503 without it", async () => {
    const features = async () => (await (await fetch(`${baseUrl}/features`)).json()) as { betting: boolean };
    expect((await features()).betting).toBe(true);
    setPrerequisitesForTest(missing("precompute_interface"));
    expect((await features()).betting).toBe(false);
    const r = await fetch(`${baseUrl}/leagues/${f.leagueId}/betting/quote`, { method: "POST", headers: { cookie: `sid=${signSession(f.users.a)}`, "content-type": "application/json" }, body: JSON.stringify({ legs: [], stake: 20 }) });
    expect(r.status).toBe(503);
  });

  it("the REAL probe on this tree: reports exactly what is installed, by file, and never an environment switch", async () => {
    setPrerequisitesForTest(null);
    const src = (name: string) => existsSync(new URL(`../src/${name}`, import.meta.url));
    const a = await checkActivation(null);
    const ids = a.missing.map((m) => m.id);
    expect(ids.includes("private_randomness_module")).toBe(!src("hiddenDraws.ts"));
    expect(ids.includes("precompute_interface")).toBe(!src("prepare.ts"));
    expect(a.ok).toBe(a.missing.length === 0);
    process.env.BETTING_PREREQUISITES = "ok"; // nothing like this exists; setting it changes nothing
    expect((await checkActivation(null)).ok).toBe(a.ok);
    delete process.env.BETTING_PREREQUISITES;
    setPrerequisitesForTest(allPrerequisites);
  });
});

describe("the real probe where #152 and #155 are installed (skipped where they are not)", () => {
  const installed = existsSync(new URL("../src/hiddenDraws.ts", import.meta.url)) && existsSync(new URL("../src/prepare.ts", import.meta.url));
  it.skipIf(!installed || !process.env.DATABASE_URL)("is satisfied for a league that plays under its secret, and refuses one that has none", async () => {
    if (!f.reachable) return;
    setPrerequisitesForTest(null);
    try {
      await f.mutate(() => undefined); // any league action makes the league's secret
      const ok = await checkActivation(f.leagueId);
      expect(ok.missing.map((m) => m.id)).toEqual([]);
      expect(ok.ok).toBe(true);
      const salt = (await pool.query(`SELECT scout_salt FROM league_secrets WHERE league_id = $1`, [f.leagueId])).rows[0]?.scout_salt as Buffer;
      expect(salt).toBeTruthy();
      await pool.query(`DELETE FROM league_secrets WHERE league_id = $1`, [f.leagueId]);
      try {
        const no = await checkActivation(f.leagueId);
        expect(no.ok).toBe(false);
        expect(no.missing.map((m) => m.id)).toEqual(["private_randomness_league"]);
        // and the participant-facing refusal is the same plain sentence, with nothing written
        const s = await f.raw();
        const g = game(s, 1, [f.aTeam, f.bTeam]);
        expect(await refusal(quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "moneyline", game: key(g), side: "home" }], stake: 20 }))).toMatch(/isn't available on this server yet/);
      } finally {
        await pool.query(`INSERT INTO league_secrets (league_id, scout_salt) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [f.leagueId, salt]);
      }
    } finally {
      setPrerequisitesForTest(allPrerequisites);
    }
  });
});

describe("season futures have their own limit", () => {
  maybe("a future counts toward BOTH the seasonal futures budget and the overall room; singles use only the overall room", async () => {
    const s = await f.raw();
    const lim = exposureLimits();
    expect(lim).toEqual({ singles: 250, futures: 200 });
    await f.bet(f.users.a, [{ kind: "champion", team: f.aTeam }], 100);
    await f.bet(f.users.a, [{ kind: "division", team: f.aTeam }], 100); // 200 on futures: the seasonal budget
    const full = await board(f.leagueId, f.users.a);
    expect(full.balance).toMatchObject({ futuresExposure: 200, futuresExposureLeft: 0, exposureLeft: 50 }); // and 200 of the overall 250
    const before = await f.snapshot(f.users.a);
    expect(await refusal(f.bet(f.users.a, [{ kind: "division", team: "NE" }], 20))).toMatch(/season futures this season/);
    expect(await f.snapshot(f.users.a)).toEqual(before);
    // only what the futures left of the overall room remains for singles
    await f.bet(f.users.a, [{ kind: "total", game: key(game(s, 1, [f.aTeam, f.bTeam])), side: "over" }], 50);
    expect(await refusal(f.bet(f.users.a, [{ kind: "total", game: key(game(s, 2, [f.aTeam, f.bTeam])), side: "over" }], 10))).toMatch(/at risk at once/);
    const after = await board(f.leagueId, f.users.a);
    expect(after.balance).toMatchObject({ exposureLeft: 0, futuresExposureLeft: 0 });
  });

  maybe("the futures limit and a futures share of available points are configurable and apply at acceptance", async () => {
    process.env.BETTING_MAX_FUTURES_EXPOSURE = "60";
    expect(exposureLimits().futures).toBe(60);
    expect(await refusal(f.bet(f.users.a, [{ kind: "champion", team: f.aTeam }], 100))).toMatch(/more than 60 points/);
    await f.bet(f.users.a, [{ kind: "champion", team: f.aTeam }], 50);
    expect(await refusal(f.bet(f.users.a, [{ kind: "division", team: f.aTeam }], 20))).toMatch(/more than 60 points/);
    process.env.BETTING_MAX_FUTURES_EXPOSURE = "garbage";
    expect(exposureLimits().futures).toBe(200); // a bad value is ignored, never trusted
    process.env.BETTING_MAX_FUTURES_EXPOSURE = "-5";
    expect(exposureLimits().futures).toBe(200);
  });

  maybe("a future is also held to the share-of-available limit (25%)", async () => {
    await f.bet(f.users.a, [{ kind: "champion", team: f.aTeam }], 100); // 600 available -> 150 allowed
    await f.bet(f.users.a, [{ kind: "division", team: f.aTeam }], 100); // 500 available -> 125 allowed
    process.env.BETTING_MAX_FUTURES_EXPOSURE = "1000";
    process.env.BETTING_MAX_OPEN_EXPOSURE = "1000";
    const err = await refusal(f.bet(f.users.a, [{ kind: "division", team: "NE" }], 100)); // 400 available -> 100 allowed: ok
    expect(err).toBeNull();
    expect(await refusal(f.bet(f.users.a, [{ kind: "division", team: "DAL" }], 100))).toMatch(/at most 25%/); // 300 available -> 75
  });
});
