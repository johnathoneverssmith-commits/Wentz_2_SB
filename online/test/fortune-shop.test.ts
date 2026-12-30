import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { formHumansOnlyLeague } from "@/state/leagueFormat.ts";
import { emptyReveal } from "@/state/reveal.ts";
import { checkpointRolled, redactRandomEventsFor } from "@/state/randomEvents.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { pool, readLeague, withLeague } from "../src/db.js";
import { board } from "../src/betting/service.js";
import { buy, shopView } from "../src/fortune/service.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { forceAdvance } from "../src/phases.js";
import { setSideGames, sideGamesView } from "../src/sideGamesService.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/** The fortune shop against a real database: off by default, one charge per purchase, sealed until revealed, rolled by the advance. */
const stamp = Date.now();
const users = [0, 1, 2].map((i) => `fortune_${i}_${stamp}`);
const teams = ["GB", "KC", "PIT"];
let leagueId = "";
let reachable = false;
const SHOP = process.env.FORTUNE_SHOP_ENABLED;

beforeAll(async () => {
  delete process.env.FORTUNE_SHOP_ENABLED;
  if (!process.env.DATABASE_URL) return requireDatabaseInCi("DATABASE_URL is not set");
  const a = await prepareDatabase(pool);
  reachable = a.reachable;
  if (!a.reachable) return requireDatabaseInCi(`database: ${a.failure}`);
  for (const u of users) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  leagueId = (await createOnlineLeague(users[0]!, { name: "Fortune", humanSlots: 3, sideGames: { betting: false, fantasy: false } })).leagueId;
  for (let i = 0; i < 3; i++) await claimTeam(leagueId, users[i]!, teams[i]!);
  await withLeague(leagueId, async ({ state }) => {
    state.config = { ...state.config, leagueFormat: "humansOnly", humanGmCount: 3, eventFrequency: "medium" };
    formHumansOnlyLeague(state);
    fillRosterGaps(state);
    state.stage = "preseason";
    state.reveal = emptyReveal();
    state.games = [];
    return { result: null, state, events: [] };
  });
}, 120_000);
afterAll(async () => {
  if (SHOP === undefined) delete process.env.FORTUNE_SHOP_ENABLED;
  else process.env.FORTUNE_SHOP_ENABLED = SHOP;
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const req = (kind: string, price: number, target: string, key: string) => ({ kind, price, target, key });
const balance = async (u: string) => Number((await pool.query(`SELECT available FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, u])).rows[0]?.available ?? 0);

describe("the fortune shop", () => {
  it("is off until both the server and the commissioner switch it on", async () => {
    if (!reachable) return;
    expect((await sideGamesView(leagueId, users[0]!)).fortune).toMatchObject({ on: false, available: false, page: false });
    await expect(buy(leagueId, users[0]!, req("boost", 100, "GB", "a"))).rejects.toThrow(/not open/);
    process.env.FORTUNE_SHOP_ENABLED = "1";
    await expect(buy(leagueId, users[0]!, req("boost", 100, "GB", "a"))).rejects.toThrow(/not open/);
    await expect(setSideGames(leagueId, users[1]!, { fortune: true })).rejects.toThrow(/commissioner/);
    expect((await setSideGames(leagueId, users[0]!, { fortune: true })).fortune).toMatchObject({ on: true, page: true });
  });

  it("holds the league switch and the shop still while games are being played", async () => {
    if (!reachable) return;
    await pool.query(`INSERT INTO block_runs (league_id, fingerprint, total, sealed_until) VALUES ($1, 'x', 1, now() + interval '1 minute')`, [leagueId]);
    try {
      expect((await sideGamesView(leagueId, users[0]!)).fortune.fixed).toContain("being played");
      await expect(setSideGames(leagueId, users[0]!, { fortune: false })).rejects.toThrow(/being played/);
      await expect(buy(leagueId, users[0]!, req("boost", 100, "GB", "mid-block"))).rejects.toThrow(/being played/);
      // a press left waiting by a stopped server holds it too
      await pool.query(`UPDATE block_runs SET sealed_until = NULL, press = '{}', press_at = now() WHERE league_id = $1`, [leagueId]);
      await expect(setSideGames(leagueId, users[0]!, { fortune: false })).rejects.toThrow(/being played/);
      expect((await sideGamesView(leagueId, users[0]!)).fortune.on).toBe(true);
    } finally {
      await pool.query(`DELETE FROM block_runs WHERE league_id = $1`, [leagueId]);
    }
    expect((await sideGamesView(leagueId, users[0]!)).fortune.fixed).toBeNull();
  });

  it("charges once however often the same purchase is sent, moves no league version and says nothing about the outcome", async () => {
    if (!reachable) return;
    const before = (await readLeague(leagueId))!.version;
    const sent = await Promise.all([0, 1, 2, 3].map(() => buy(leagueId, users[0]!, req("boost", 250, "GB", "boost-1"))));
    expect(new Set(sent.map((r) => r.purchase.id)).size).toBe(1);
    expect(await balance(users[0]!)).toBe(350);
    expect((await readLeague(leagueId))!.version).toBe(before);
    await expect(buy(leagueId, users[0]!, req("boost", 100, "GB", "boost-2"))).rejects.toThrow(/already bought/);
    await expect(buy(leagueId, users[0]!, req("boost", 100, "KC", "x"))).rejects.toThrow(/own team/);
    await expect(buy(leagueId, users[0]!, req("jinx", 2000, "KC", "x"))).rejects.toThrow(/sells/);
    await expect(buy(leagueId, users[0]!, req("jinx", 500, "KC", "x"))).rejects.toThrow(/enough/);
    const view = await shopView(leagueId, users[0]!);
    expect(view.purchases).toMatchObject([{ kind: "boost", price: 250, status: "sealed" }]);
    expect((await shopView(leagueId, users[1]!)).purchases).toEqual([]);
  });

  it("a jinx bars the buyer from betting on the target, and a second buyer of the same target is not told", async () => {
    if (!reachable) return;
    await buy(leagueId, users[1]!, req("jinx", 100, "GB", "j1"));
    await buy(leagueId, users[2]!, req("jinx", 250, "GB", "j2"));
    const ex = await pool.query(`SELECT user_id, relation FROM betting_team_exclusions WHERE league_id = $1 AND team_code = 'GB' ORDER BY user_id`, [leagueId]);
    expect(ex.rows).toEqual([{ user_id: users[1], relation: "against" }, { user_id: users[2], relation: "against" }]);
  });

  it("the advance rolls with what was bought, hides it until revealed and refunds the unused jinx only then", async () => {
    if (!reachable) return;
    await forceAdvance(leagueId, users[0]!, "preseason", checkpointToken((await readLeague(leagueId))!.state)!);
    const loaded = (await readLeague(leagueId))!;
    const s = loaded.state;
    expect(s.stage).toBe("regularSeason");
    const gb = s.randomEvents!.fortune![`${s.season}|preseason`]!["GB"]!;
    expect(gb.applied.map((a) => [a.kind, a.buyer, a.price]).sort()).toEqual([["boost", "GB", 250], ["jinx", "PIT", 250]]);
    const rows = await pool.query(`SELECT kind, price, status FROM fortune_purchases WHERE league_id = $1 ORDER BY seq`, [leagueId]);
    expect(rows.rows).toEqual([{ kind: "boost", price: 250, status: "applied" }, { kind: "jinx", price: 100, status: "superseded" }, { kind: "jinx", price: 250, status: "applied" }]);
    // nobody has watched the preseason: nothing is told and nothing is refunded
    const copy = structuredClone(s);
    redactRandomEventsFor(copy, "nobody", "KC", () => 0);
    expect(copy.randomEvents!.fortune).toEqual({});
    expect((await shopView(leagueId, users[1]!)).purchases).toMatchObject([{ status: "sealed" }]);
    expect(await balance(users[1]!)).toBe(500);
    await expect(buy(leagueId, users[0]!, req("protect", 100, "GB", "late-preseason"))).resolves.toMatchObject({ purchase: { window: "deadline" } });
    // once watched
    await withLeague(leagueId, async ({ state }) => {
      for (const g of state.gms) if (g.isHuman) state.reveal!.preseasonWeek[g.id] = 99;
      return { result: null, state, events: [] };
    });
    expect((await shopView(leagueId, users[1]!)).purchases).toMatchObject([{ status: "refunded" }]);
    await shopView(leagueId, users[1]!);
    expect(await balance(users[1]!)).toBe(600);
    expect((await shopView(leagueId, users[2]!)).purchases).toMatchObject([{ status: "revealed" }]);
  }, 120_000);

  it("gives the points back when the server switch is off and the roll goes by without the purchase", async () => {
    if (!reachable) return;
    // the protect bought for the deadline in the test above is still open
    const had = await balance(users[0]!);
    delete process.env.FORTUNE_SHOP_ENABLED;
    try {
      for (let i = 0; i < 4 && !checkpointRolled((await readLeague(leagueId))!.state, (await readLeague(leagueId))!.state.season, "deadline"); i++) {
        const now = (await readLeague(leagueId))!.state;
        await forceAdvance(leagueId, users[0]!, now.stage, checkpointToken(now)!);
      }
    } finally {
      process.env.FORTUNE_SHOP_ENABLED = "1";
    }
    const row = await pool.query(`SELECT status FROM fortune_purchases WHERE league_id = $1 AND client_key = 'late-preseason'`, [leagueId]);
    expect(row.rows).toEqual([{ status: "refunded" }]);
    expect(await balance(users[0]!)).toBe(had + 100);
  }, 120_000);

  it("sells the two-roll boost as two halves, sells nothing with events Off, and refunds what is open when the shop is switched off", async () => {
    if (!reachable) return;
    await withLeague(leagueId, async ({ state }) => {
      state.season += 1;
      state.stage = "preseason";
      return { result: null, state, events: [] };
    });
    await pool.query(`UPDATE points_accounts SET available = available + 2000 WHERE league_id = $1 AND user_id = $2`, [leagueId, users[2]]);
    const had = await balance(users[2]!);
    const first = await buy(leagueId, users[2]!, req("boost", 1100, "PIT", "b1100"));
    expect(await buy(leagueId, users[2]!, req("boost", 1100, "PIT", "b1100"))).toMatchObject({ replay: true, purchase: { id: first.purchase.id, price: 1100 } });
    expect(await balance(users[2]!)).toBe(had - 1100);
    expect((await pool.query(`SELECT win, price FROM fortune_purchases WHERE league_id = $1 AND user_id = $2 AND price = 550 ORDER BY seq`, [leagueId, users[2]])).rows).toEqual([{ win: "preseason", price: 550 }, { win: "deadline", price: 550 }]);
    await expect(buy(leagueId, users[2]!, req("boost", 100, "PIT", "again"))).rejects.toThrow(/already bought/);
    await buy(leagueId, users[2]!, req("jinx", 750, "KC", "j3"));
    const setFrequency = (eventFrequency: "off" | "medium") =>
      withLeague(leagueId, async ({ state }) => {
        state.config = { ...state.config, eventFrequency };
        return { result: null, state, events: [] };
      });
    // turning events off refunds what had not been drawn, with that very save, and nothing more can be bought
    await setFrequency("off");
    expect(await balance(users[2]!)).toBe(had);
    await expect(buy(leagueId, users[2]!, req("protect", 100, "PIT", "p-off"))).rejects.toThrow(/random events Off/);
    expect(await shopView(leagueId, users[2]!)).toMatchObject({ on: false });
    await setFrequency("medium");
    await buy(leagueId, users[2]!, req("protect", 300, "PIT", "p1"));
    await setSideGames(leagueId, users[0]!, { fortune: false });
    expect(await balance(users[2]!)).toBe(had);
    expect((await pool.query(`SELECT 1 FROM fortune_purchases WHERE league_id = $1 AND status = 'open'`, [leagueId])).rowCount).toBe(0);
  }, 120_000);

  it("bars a Boost or Protect buyer from their own team for the block it lands in, and refuses the purchase over an open bet there", async () => {
    if (!reachable) return;
    await setSideGames(leagueId, users[0]!, { fortune: true });
    const at = (stage: "preseason" | "regularSeason", index: number) =>
      withLeague(leagueId, async ({ state }) => {
        state.stage = stage;
        state.seasonSegments = stage === "preseason" ? null : { ends: [4, 9, 13, 18], index };
        return { result: null, state, events: [] };
      });
    await withLeague(leagueId, async ({ state }) => {
      state.season += 1;
      return { result: null, state, events: [] };
    });
    await at("preseason", 0);
    const season = (await readLeague(leagueId))!.state.season;
    await pool.query(`UPDATE points_accounts SET available = available + 2000 WHERE league_id = $1 AND user_id = $2`, [leagueId, users[2]]);
    const openBet = (id: string, week: number) =>
      pool.query(
        `INSERT INTO bets (id, league_id, season, user_id, bettor_team, type, legs, affects, stake, odds_x100, total_return, capped, placement_key)
         VALUES ($1,$2,$3,$4,'PIT','single',$5,'{PIT,KC}',10,190,19,false,$1)`,
        [`${id}-${stamp}`, leagueId, season, users[2], JSON.stringify([{ kind: "moneyline", game: { week, home: "PIT", away: "KC" }, side: "home", affects: ["PIT", "KC"] }])],
      );
    const barred = async () => (await board(leagueId, users[2]!)).excludedTeams.map((e) => e.team);

    await openBet("early", 2);
    await expect(buy(leagueId, users[2]!, req("protect", 100, "PIT", "own-1"))).rejects.toThrow(/open bet on your own team/);
    await pool.query(`UPDATE bets SET status = 'void' WHERE league_id = $1 AND status = 'open'`, [leagueId]);
    expect(await barred()).toEqual([]);
    await buy(leagueId, users[2]!, req("boost", 1100, "PIT", "own-2"));
    expect(await barred()).toEqual(["PIT"]); // weeks 1-4
    await at("regularSeason", 0);
    expect(await barred()).toEqual([]); // weeks 5-9 take neither roll
    await at("regularSeason", 1);
    expect(await barred()).toEqual(["PIT"]); // weeks 10-13
    // the deadline roll's block is already open for betting while its shop window is
    await openBet("late", 10);
    await expect(buy(leagueId, users[2]!, req("protect", 100, "PIT", "own-3"))).rejects.toThrow(/open bet on your own team/);
    await withLeague(leagueId, async ({ state }) => {
      state.config = { ...state.config, eventFrequency: "off" }; // refunds: nothing was bought that can land, so no bar
      return { result: null, state, events: [] };
    });
    expect(await barred()).toEqual([]);
  }, 120_000);
});
