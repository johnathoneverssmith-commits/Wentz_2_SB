import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal, markRevealed, markRoundRevealed } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";

import { signSession } from "../src/auth.js";
import { deferBlockJobs, runOrDefer } from "../src/blockJobs.js";
import { simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { MAX_OPEN_EXPOSURE, MAX_STAKE } from "../src/betting/config.js";
import { ECONOMY_CONFIG } from "../src/economy/config.js";
const STARTING_BALANCE = ECONOMY_CONFIG.startingBalance;
import { assertNoDependentOpenBets, board, openBetsAgainst, correctSettledBet, placeBet, quoteBet, recordEventPurchaseExclusion, settleAtCheckpoint, voidGame } from "../src/betting/service.js";
import { onTurn, placeTurn } from "./helpers/betting-turn.js";
import { setPrerequisitesForTest, type Prerequisite } from "../src/betting/prerequisites.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Points betting against a real PostgreSQL: accounting, concurrency, the lock at the advancement checkpoint, exclusions,
 * settlement under the reveal rules, and privacy. Synthetic accounts and a seeded league only.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = { a: `bet_a_${stamp}`, b: `bet_b_${stamp}`, out: `bet_out_${stamp}` };
let leagueId = "";
let baseUrl = "";
let aGm = "";
let aTeam = "GB";
const bTeam = "KC";
let baseline = "";
const teamsOf = () => Object.keys(((JSON.parse(baseline) as LeagueState).teams));

const mutate = (change: (s: LeagueState) => void) => withLeague(leagueId, async ({ state }) => (change(state), { result: null, state, events: [] }));
const restore = async () => {
  for (const t of ["betting_claims", "betting_drafts", "betting_market_locks"]) await pool.query(`DELETE FROM ${t} WHERE league_id = $1`, [leagueId]);
  await pool.query(`DELETE FROM betting_team_exclusions WHERE league_id = $1`, [leagueId]);
  await pool.query(`DELETE FROM betting_game_voids WHERE league_id = $1`, [leagueId]);
  await pool.query(`DELETE FROM bets WHERE league_id = $1`, [leagueId]);
  await pool.query(`DELETE FROM points_ledger WHERE league_id = $1`, [leagueId]);
  await pool.query(`DELETE FROM points_accounts WHERE league_id = $1`, [leagueId]);
  await pool.query(`UPDATE franchises SET user_id = CASE team_code WHEN $2 THEN $3 WHEN $4 THEN $5 ELSE user_id END WHERE league_id = $1 AND team_code IN ($2, $4)`, [leagueId, aTeam, users.a, bTeam, users.b]);
  await withLeague(leagueId, async () => ({ result: null, state: JSON.parse(baseline) as LeagueState, events: [] }));
};
const maybe = (name: string, fn: () => Promise<void>) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  });

/** Every prerequisite satisfied: what a server with #152 and #155 installed answers. The real probe is exercised in betting-activation.test.ts. */
export const allPrerequisites = async (): Promise<Prerequisite[]> => [
  { id: "private_randomness_module", label: "Private per-league randomness (#152)", ok: true, detail: "test" },
  { id: "private_randomness_league", label: "This league plays under its own secret", ok: true, detail: "test" },
  { id: "precompute_interface", label: "Precompute interface (#155)", ok: true, detail: "test" },
];

beforeAll(async () => {
  process.env.BETTING_ENABLED = "1"; // off by default, under test too
  setPrerequisitesForTest(allPrerequisites);
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of Object.values(users)) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  }
  leagueId = (await createOnlineLeague(users.a, { name: "Betting Test", humanSlots: 2 })).leagueId;
  aGm = (await claimTeam(leagueId, users.a, aTeam)).gmId;
  await claimTeam(leagueId, users.b, bTeam);
  await mutate((s) => {
    fillRosterGaps(s);
    const sim = new MockSimulationService();
    if (!s.schedule?.length) s.schedule = sim.generateSchedule(s.season, Object.keys(s.teams));
    s.stage = "preseason";
    s.reveal = emptyReveal();
    s.games = s.games.filter((g) => g.phase !== "REG");
  });
  baseline = JSON.stringify((await readLeague(leagueId))!.state);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  if (reachable) await restore();
});
afterAll(async () => {
  if (reachable) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of Object.values(users)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

/* helpers */
const game = (s: LeagueState, week: number, avoid: string[]) => s.schedule.find((g) => g.phase === "REG" && g.week === week && !avoid.includes(g.homeTeam) && !avoid.includes(g.awayTeam))!;
const key = (g: { week: number; homeTeam: string; awayTeam: string }) => `${g.week}:${g.homeTeam}:${g.awayTeam}`;
let n = 0;
const idem = () => `k-${stamp}-${++n}-${Math.random().toString(36).slice(2)}`;
const bet = async (user: string, legs: unknown[], stake = 50, k = idem()) => {
  const q = await quoteBet(leagueId, user, { legs, stake });
  return { q, placed: await placeTurn(leagueId, user, { token: q.token, key: k }) };
};
const raw = async () => (await readLeague(leagueId))!.state;
const ledgerSum = async (user: string) => {
  const r = await pool.query<{ a: string; r: string }>(`SELECT COALESCE(SUM(available_delta),0) AS a, COALESCE(SUM(reserved_delta),0) AS r FROM points_ledger WHERE league_id=$1 AND user_id=$2`, [leagueId, user]);
  return { available: Number(r.rows[0]!.a), reserved: Number(r.rows[0]!.r) };
};
const acct = async (user: string) => (await pool.query<{ available: string; reserved: string; settled_net: string }>(`SELECT * FROM points_accounts WHERE league_id=$1 AND user_id=$2`, [leagueId, user])).rows[0]!;
const rejects = async (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re);

describe("the board and the account", () => {
  maybe("everyone starts with the same balance, granted once, and the board states every limit and rule", async () => {
    const a = await board(leagueId, users.a);
    const b = await board(leagueId, users.b);
    expect(a.balance.available).toBe(STARTING_BALANCE);
    expect(b.balance.available).toBe(STARTING_BALANCE);
    expect(a.limits.provisional).toBe(true);
    await board(leagueId, users.a);
    expect((await pool.query(`SELECT 1 FROM points_ledger WHERE league_id=$1 AND user_id=$2 AND kind='grant'`, [leagueId, users.a])).rowCount).toBe(1);
    expect(a.window?.weeks).toBeTruthy();
    expect(a.window?.rule).toMatch(/checkpoint/);
    expect(a.games.length).toBeGreaterThan(0);
    expect(a.games[0]!.markets).toHaveLength(6);
    expect(a.futures).toBeTruthy();
    expect(a.settlement.join(" ")).toMatch(/Points only/);
  });
  maybe("a stranger without a seat is refused", async () => {
    await rejects(board(leagueId, users.out), /Betting is for the GMs/);
    await rejects(quoteBet(leagueId, users.out, { legs: [], stake: 50 }), /Betting is for the GMs|Add 1/);
  });
});

describe("single bets, parlays and futures", () => {
  maybe("a moneyline: quote shows odds, stake, return and profit; acceptance reserves exactly the stake", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const { q, placed } = await bet(users.a, [{ kind: "moneyline", game: key(g), side: "home" }], 100);
    expect(q.stake).toBe(100);
    expect(q.totalReturn).toBe(Math.floor((100 * Math.round(q.odds * 100)) / 100));
    expect(q.netProfit).toBe(q.totalReturn - 100);
    expect(q.window?.rule).toMatch(/checkpoint/);
    expect(placed.bet.status).toBe("open");
    const r = await acct(users.a);
    expect([Number(r.available), Number(r.reserved)]).toEqual([STARTING_BALANCE - 100, 100]);
  });
  maybe("spread and total carry a line and a push is possible on whole numbers only", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const sp = (await quoteBet(leagueId, users.a, { legs: [{ kind: "spread", game: key(g), side: "home" }], stake: 20 })).legs[0]!;
    const tt = (await quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 })).legs[0]!;
    expect(Number.isInteger(sp.line! * 2)).toBe(true);
    expect(tt.line).toBeGreaterThan(30);
  });
  maybe("a two-leg parlay multiplies, and correlated legs on one game are refused", async () => {
    const s = await raw();
    const g1 = game(s, 1, [aTeam]);
    const g2 = s.schedule.find((g) => g.phase === "REG" && g.week === 2 && ![aTeam, g1.homeTeam, g1.awayTeam].includes(g.homeTeam) && ![aTeam].includes(g.awayTeam))!;
    const l1 = { kind: "moneyline", game: key(g1), side: "home" };
    const l2 = { kind: "total", game: key(g2), side: "under" };
    const { q, placed } = await bet(users.a, [l1, l2], 40);
    expect(placed.bet.type).toBe("parlay");
    expect(q.odds).toBeCloseTo((q.legs[0]!.odds * q.legs[1]!.odds), 1);
    await rejects(quoteBet(leagueId, users.a, { legs: [l1, { kind: "spread", game: key(g1), side: "home" }], stake: 40 }), /correlated/);
  });
  maybe("futures: division winner and league champion, alone only", async () => {
    const { placed } = await bet(users.a, [{ kind: "champion", team: aTeam }], 30);
    expect(placed.bet.type).toBe("future");
    const b = await bet(users.b, [{ kind: "division", team: bTeam }], 30);
    expect(b.placed.bet.legs[0]!.text).toMatch(/AFC West/);
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    await rejects(quoteBet(leagueId, users.b, { legs: [{ kind: "champion", team: bTeam }, { kind: "moneyline", game: key(g), side: "home" }], stake: 30 }), /future is placed on its own|can't be combined/);
  });
  maybe("input is validated: stake bounds, whole numbers, unknown markets and teams", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const leg = [{ kind: "moneyline", game: key(g), side: "home" }];
    await rejects(quoteBet(leagueId, users.a, { legs: leg, stake: MAX_STAKE + 1 }), /Stakes run/);
    await rejects(quoteBet(leagueId, users.a, { legs: leg, stake: 12.5 }), /whole number/);
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "nope" }], stake: 50 }), /Unknown market/);
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "champion", team: "ZZZ" }], stake: 50 }), /Unknown team/);
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "moneyline", game: "99:AAA:BBB", side: "home" }], stake: 50 }), /isn't open|isn't on the board/);
  });
});

describe("accounting, duplicates and concurrency", () => {
  maybe("the same idempotency key is one bet and one debit", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const q = await quoteBet(leagueId, users.a, { legs: [{ kind: "moneyline", game: key(g), side: "home" }], stake: 60 });
    const k = idem();
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => placeTurn(leagueId, users.a, { token: q.token, key: k })));
    expect(new Set(results.map((r) => r.bet.id)).size).toBe(1);
    expect(Number((await acct(users.a)).reserved)).toBe(60);
    expect((await pool.query(`SELECT 1 FROM bets WHERE league_id=$1 AND user_id=$2`, [leagueId, users.a])).rowCount).toBe(1);
  });
  maybe("simultaneous wagers cannot overspend or exceed the exposure cap; every point is on the ledger", async () => {
    const s = await raw();
    const games = s.schedule.filter((g) => g.phase === "REG" && g.week <= 2 && ![aTeam].includes(g.homeTeam) && ![aTeam].includes(g.awayTeam)).slice(0, 12);
    const quotes = await Promise.all(games.map((g) => quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: MAX_STAKE })));
    const outcomes = await Promise.allSettled(quotes.map((q) => placeTurn(leagueId, users.a, { token: q.token, key: idem() })));
    const ok = outcomes.filter((o) => o.status === "fulfilled").length;
    expect(ok).toBe(Math.floor(MAX_OPEN_EXPOSURE / MAX_STAKE));
    const r = await acct(users.a);
    expect(Number(r.reserved)).toBeLessThanOrEqual(MAX_OPEN_EXPOSURE);
    expect(Number(r.available) + Number(r.reserved)).toBe(STARTING_BALANCE);
    expect(await ledgerSum(users.a)).toEqual({ available: Number(r.available), reserved: Number(r.reserved) });
  });
  maybe("insufficient funds debit nothing", async () => {
    await board(leagueId, users.a);
    await pool.query(`UPDATE points_accounts SET available = 5 WHERE league_id=$1 AND user_id=$2`, [leagueId, users.a]);
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const q = await quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 50 });
    await rejects(placeTurn(leagueId, users.a, { token: q.token, key: idem() }), /enough available points|% of your available points/);
    expect(Number((await acct(users.a)).available)).toBe(5);
    expect((await pool.query(`SELECT 1 FROM bets WHERE league_id=$1`, [leagueId])).rowCount).toBe(0);
  });
  maybe("a stale quote is refused when the price moves; a forged or someone else's token is refused", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    const q = await quoteBet(leagueId, users.b, { legs: [{ kind: "moneyline", game: key(g), side: "home" }], stake: 50 });
    await rejects(placeTurn(leagueId, users.a, { token: q.token, key: idem() }), /isn't yours/);
    await rejects(placeTurn(leagueId, users.b, { token: q.token.slice(0, -3) + "AAA", key: idem() }), /isn't valid/);
    // a roster move changes the public strength, so the held price no longer stands
    await mutate((st) => {
      for (const p of Object.values(st.players)) if (p.nfl_team === g.homeTeam && p.position === "QB") p.overall = Math.max(30, p.overall - 25);
    });
    await rejects(placeTurn(leagueId, users.b, { token: q.token, key: idem() }), /price moved/);
    expect((await acct(users.b))?.reserved ?? "0").toEqual("0");
  });
  maybe("a token cannot be reused under a new key once the price has moved, and an expired quote is refused", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const q = await quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 50 });
    const real = Date.now;
    Date.now = () => real() + 10 * 60_000;
    try {
      await rejects(placeTurn(leagueId, users.a, { token: q.token, key: idem() }), /expired/);
    } finally {
      Date.now = real;
    }
  });
});

describe("own team and event purchases", () => {
  maybe("through the real code path: own win allowed, everything against it refused", async () => {
    const s = await raw();
    const g = s.schedule.find((x) => x.phase === "REG" && x.week <= 4 && (x.homeTeam === aTeam || x.awayTeam === aTeam))!;
    const mine = g.homeTeam === aTeam ? "home" : "away";
    const theirs = mine === "home" ? "away" : "home";
    await bet(users.a, [{ kind: "moneyline", game: key(g), side: mine }], 20);
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "moneyline", game: key(g), side: theirs }], stake: 20 }), /against GB/);
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "spread", game: key(g), side: mine }], stake: 20 }), /GB's games/);
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 }), /GB's games/);
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "champion", team: bTeam }], stake: 20 }), /against GB/);
    const other = s.schedule.find((x) => x.phase === "REG" && x.week === 1 && ![aTeam, g.homeTeam, g.awayTeam].includes(x.homeTeam) && ![aTeam].includes(x.awayTeam))!;
    // an own-team leg hidden inside a parlay is still refused
    await rejects(quoteBet(leagueId, users.a, { legs: [{ kind: "moneyline", game: key(other), side: "home" }, { kind: "total", game: key(g), side: "under" }], stake: 20 }), /GB's games/);
    await bet(users.a, [{ kind: "division", team: aTeam }], 20);
    await board(leagueId, users.a);
  });
  maybe("purchase first: the team, its games and its division's futures leave that participant's board; others are unaffected", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    await pool.query("BEGIN");
    await recordEventPurchaseExclusion(pool as never, { leagueId, season: s.season, userId: users.b, teams: [{ team: g.homeTeam, relation: "against" }], sourceRef: "t1" }).catch(() => {});
    await pool.query("ROLLBACK");
    const c = await pool.connect();
    await recordEventPurchaseExclusion(c, { leagueId, season: s.season, userId: users.b, teams: [{ team: g.homeTeam, relation: "against" }], sourceRef: "t1" });
    c.release();
    await rejects(quoteBet(leagueId, users.b, { legs: [{ kind: "moneyline", game: key(g), side: "away" }], stake: 20 }), /bought an event against/);
    const parlayOther = s.schedule.find((x) => x.phase === "REG" && x.week === 2 && ![g.homeTeam, g.awayTeam, bTeam].includes(x.homeTeam) && ![g.homeTeam, g.awayTeam, bTeam].includes(x.awayTeam))!;
    await rejects(quoteBet(leagueId, users.b, { legs: [{ kind: "moneyline", game: key(parlayOther), side: "home" }, { kind: "total", game: key(g), side: "over" }], stake: 20 }), /bought an event against/);
    await rejects(quoteBet(leagueId, users.b, { legs: [{ kind: "champion", team: g.homeTeam }], stake: 20 }), /bought an event against|bet against KC/);
    const view = await board(leagueId, users.b);
    expect(view.excludedTeams.map((e) => e.team)).toContain(g.homeTeam);
    expect(JSON.stringify(await board(leagueId, users.a))).not.toMatch(/bought an event/);
    await quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 });
  });
  maybe("bet first: an accepted unsettled wager blocks the purchase, and is not canceled by the attempt", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    const { placed } = await bet(users.b, [{ kind: "total", game: key(g), side: "over" }], 50);
    const c = await pool.connect();
    try {
      await rejects(assertNoDependentOpenBets(c, leagueId, users.b, [g.awayTeam]), /open bet that depends/);
      await assertNoDependentOpenBets(c, leagueId, users.b, ["ZZZ"]);
      await assertNoDependentOpenBets(c, leagueId, users.a, [g.awayTeam]);
    } finally {
      c.release();
    }
    expect((await pool.query(`SELECT status FROM bets WHERE id=$1`, [placed.bet.id])).rows[0].status).toBe("open");
  });
  maybe("a division future depends on the whole division", async () => {
    const { placed } = await bet(users.b, [{ kind: "division", team: bTeam }], 30);
    const c = await pool.connect();
    try {
      const mate = ["DEN", "LV", "LAC"].find((t) => t !== bTeam)!;
      await rejects(assertNoDependentOpenBets(c, leagueId, users.b, [mate]), /open bet/);
    } finally {
      c.release();
    }
    expect(placed.bet.legs[0]!.affects).toContain("DEN");
  });
  maybe("the exclusion survives voiding, settling and the next season, and is scoped to its own season", async () => {
    const s = await raw();
    const c = await pool.connect();
    await recordEventPurchaseExclusion(c, { leagueId, season: s.season, userId: users.b, teams: [{ team: "DEN", relation: "for" }], sourceRef: "t2" });
    c.release();
    await pool.query(`DELETE FROM bets WHERE league_id=$1`, [leagueId]);
    expect((await pool.query(`SELECT 1 FROM betting_team_exclusions WHERE league_id=$1 AND season=$2 AND user_id=$3`, [leagueId, s.season, users.b])).rowCount).toBe(1);
    await mutate((st) => void (st.season += 1));
    expect((await board(leagueId, users.b)).excludedTeams).toHaveLength(0);
  });
  maybe("the hooded-figure purchase is wired to the same rule", async () => {
    const src = (await import("node:fs")).readFileSync(new URL("../src/actions.ts", import.meta.url), "utf8");
    expect(src).toMatch(/assertNoDependentOpenBets[\s\S]*recordEventPurchaseExclusion/);
  });
});

describe("the checkpoint closes the market, atomically", () => {
  maybe("a bet accepted before the advancement stands; one after it is refused and debits nothing (no state change needed)", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const q = await quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 50 });
    const first = await placeTurn(leagueId, users.a, { token: q.token, key: idem() });
    deferBlockJobs(true);
    try {
      await withLeague(leagueId, async ({ state }) => {
        state.stage = "regularSeason";
        runOrDefer(state, { kind: "block", phase: "REG", from: 1, to: 4 });
        return { result: null, state, events: [] };
      });
    } finally {
      deferBlockJobs(false);
    }
    expect((await pool.query(`SELECT lock_key FROM betting_market_locks WHERE league_id=$1 ORDER BY 1`, [leagueId])).rows.map((r) => r.lock_key)).toEqual([`${s.season}:futures`, `${s.season}:reg:w1`]);
    const q2 = await quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "under" }], stake: 50 }).catch((e: Error) => e);
    expect(q2).toBeInstanceOf(Error);
    await rejects(placeTurn(leagueId, users.a, { token: q.token, key: idem() }), /closed|isn't open|Betting is closed|isn't on the board/);
    expect(Number((await acct(users.a)).reserved)).toBe(50);
    expect(first.bet.status).toBe("open");
    const v = await board(leagueId, users.a);
    expect(v.games.filter((x) => x.week <= 9)).toHaveLength(0); // the block that was simulated is gone from the board
    expect(v.futures).toBeNull();
  });
  maybe("a simultaneous bet and advancement end one of two ways, never in between", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const quotes = await Promise.all(Array.from({ length: 6 }, () => quoteBet(leagueId, users.a, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 })));
    deferBlockJobs(true);
    const advance = withLeague(leagueId, async ({ state }) => {
      state.stage = "regularSeason";
      runOrDefer(state, { kind: "block", phase: "REG", from: 1, to: 4 });
      return { result: null, state, events: [] };
    });
    const turn = await onTurn(leagueId, users.a); // all six try the SAME turn: at most one can hold it
    const placed = await Promise.allSettled(quotes.map((q) => placeBet(leagueId, users.a, { token: q.token, key: idem(), turn })));
    await advance;
    deferBlockJobs(false);
    const accepted = placed.filter((p) => p.status === "fulfilled").length;
    expect(accepted).toBeLessThanOrEqual(1);
    const r = (await pool.query(`SELECT available, reserved FROM points_accounts WHERE league_id=$1 AND user_id=$2`, [leagueId, users.a])).rows[0] ?? { available: STARTING_BALANCE, reserved: 0 };
    expect(Number(r.reserved)).toBe(accepted * 20);
    expect(Number(r.available)).toBe(STARTING_BALANCE - accepted * 20);
    expect((await pool.query(`SELECT 1 FROM bets WHERE league_id=$1`, [leagueId])).rowCount).toBe(accepted);
    const after = await Promise.allSettled([placeTurn(leagueId, users.a, { token: quotes[0]!.token, key: idem() })]);
    expect(after[0]!.status).toBe("rejected");
  });
});

describe("pricing is blind to results and to whether anything was prepared", () => {
  maybe("odds are identical with no games stored, with a prepared block present, and with scrambled scores", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const legs = [{ kind: "spread", game: key(g), side: "home" }];
    const price = async () => JSON.stringify((await quoteBet(leagueId, users.a, { legs, stake: 50 })).legs);
    const none = await price();
    await mutate((st) => simulateBlock(st, "REG", 1, 2)); // a prepared block lands in the saved league
    const prepared = await price();
    await mutate((st) => st.games.forEach((x) => ((x.homeScore = 99), (x.awayScore = 0), (x.injuries = []))));
    const scrambled = await price();
    await mutate((st) => void (st.games = [])); // preparation failed or disabled
    const missing = await price();
    expect(new Set([none, prepared, scrambled, missing]).size).toBe(1);
  });
  maybe("no response, error or ledger row carries a score, a result or a simulation fact", async () => {
    await mutate((st) => simulateBlock(st, "REG", 1, 2));
    const s = await raw();
    const g = game(s, 1, [aTeam]);
    const played = s.games.find((x) => x.phase === "REG" && x.week === 1 && x.homeTeam === g.homeTeam)!;
    const { q, placed } = await bet(users.a, [{ kind: "total", game: key(g), side: "over" }], 50);
    const text = JSON.stringify([await board(leagueId, users.a), q, placed]);
    expect(text).not.toMatch(/homeScore|awayScore|scoringPlays|playerLines|injur|seed|broadcast|plans/i);
    expect(text).not.toContain(played.id);
    expect(placed.bet.status).toBe("open"); // a played, unrevealed game does not settle anything
    const ledger = JSON.stringify((await pool.query(`SELECT * FROM points_ledger WHERE league_id=$1`, [leagueId])).rows);
    expect(ledger).not.toMatch(/Score|injur/i);
  });
});

/** The shared checkpoint's settlement, as the advance transaction runs it: under the league row lock, from the saved games. */
const checkpoint = async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT 1 FROM league_state WHERE league_id=$1 FOR UPDATE`, [leagueId]);
    await settleAtCheckpoint(c, leagueId, await raw());
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
};

describe("settlement is published only as results are revealed", () => {
  maybe("settles after the owner reveals, not before; a lost bet pays nothing; exact payout; no duplicate on a second read", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    const { placed } = await bet(users.b, [{ kind: "moneyline", game: key(g), side: "home" }], 100);
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 4);
      const r = st.games.find((x) => x.phase === "REG" && x.week === 1 && x.homeTeam === g.homeTeam)!;
      r.homeScore = 27;
      r.awayScore = 20;
      st.stage = "regularSeason";
    });
    await checkpoint(); // the shared checkpoint posts it to the ledger ...
    expect(Number((await acct(users.b)).reserved)).toBe(0);
    // the checkpoint also discloses the block's bet results to every GM (option A): B has not watched the game and is still shown it,
    // and the payout is spendable
    const v = await board(leagueId, users.b);
    expect(v.bets[0]!.status).toBe("won");
    expect(v.bets[0]!.returned).toBe(placed.bet.totalReturn);
    expect(v.balance.available).toBe(STARTING_BALANCE - 100 + placed.bet.totalReturn);
    expect(v.balance.reserved).toBe(0);
    expect(v.bets[0]!.explanation).toMatch(/Won/);
    const again = await board(leagueId, users.b);
    expect(again.balance.available).toBe(v.balance.available);
    expect(await ledgerSum(users.b)).toEqual({ available: v.balance.available, reserved: 0 });
  });
  maybe("a tie is a push and returns the stake; a pushed parlay leg drops out", async () => {
    const s = await raw();
    const g1 = game(s, 1, [aTeam, bTeam]);
    const g2 = s.schedule.find((x) => x.phase === "REG" && x.week === 2 && ![aTeam, bTeam, g1.homeTeam, g1.awayTeam].includes(x.homeTeam) && ![aTeam, bTeam].includes(x.awayTeam))!;
    const single = await bet(users.b, [{ kind: "moneyline", game: key(g1), side: "home" }], 50);
    const parlay = await bet(users.b, [{ kind: "total", game: key(g2), side: "over" }, { kind: "moneyline", game: `1:${g1.homeTeam}:${g1.awayTeam}`, side: "home" }], 50);
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 4);
      const a = st.games.find((x) => x.phase === "REG" && x.week === 1 && x.homeTeam === g1.homeTeam)!;
      a.homeScore = 17;
      a.awayScore = 17;
      const b = st.games.find((x) => x.phase === "REG" && x.week === 2 && x.homeTeam === g2.homeTeam)!;
      b.homeScore = 30;
      b.awayScore = 20;
      st.stage = "regularSeason";
    });
    await checkpoint();
    const bGm = (await raw()).gms.find((x) => x.teamCode === bTeam)!.id;
    await mutate((st) => markRevealed(st, bGm, "REG", 2));
    const v = await board(leagueId, users.b);
    const sing = v.bets.find((x) => x.id === single.placed.bet.id)!;
    expect([sing.status, sing.returned]).toEqual(["push", 50]);
    const par2 = v.bets.find((x) => x.id === parlay.placed.bet.id)!;
    expect(par2.status).toBe("won");
    expect(par2.returned).toBe(Math.floor((50 * Math.round(par2.legs[0]!.odds * 100)) / 100)); // the pushed leg is 1.00
  });
  maybe("a canceled game refunds; corrections post only the difference and only once", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    const { placed } = await bet(users.b, [{ kind: "total", game: key(g), side: "over" }], 80);
    const c = await pool.connect();
    await voidGame(c, leagueId, s.season, { week: 1, home: g.homeTeam, away: g.awayTeam }, "weather");
    c.release();
    await checkpoint(); // a voided game's stake comes back at the next shared checkpoint
    const v = await board(leagueId, users.b);
    expect(v.bets[0]!.status).toBe("void");
    expect(v.balance.available).toBe(STARTING_BALANCE);
    // the result was later corrected to a win for the over
    const cc = await pool.connect();
    expect(await correctSettledBet(cc, leagueId, placed.bet.id, "fix-1", ["won"])).toBe(true);
    expect(await correctSettledBet(cc, leagueId, placed.bet.id, "fix-1", ["won"])).toBe(false);
    cc.release();
    await mutate((st) => {
      st.stage = "regularSeason"; // week 1's block has been left, so its results are disclosed
      st.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
    });
    const after = await board(leagueId, users.b);
    expect(after.balance.available).toBe(STARTING_BALANCE - 80 + placed.bet.totalReturn);
    expect(after.bets[0]!.status).toBe("won");
    expect(after.balance.settledNet).toBe(placed.bet.totalReturn - 80);
  });
  maybe("a participant who left still has open bets settled, and keeps the balance", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    await bet(users.b, [{ kind: "total", game: key(g), side: "over" }], 50);
    await pool.query(`UPDATE franchises SET user_id = NULL WHERE league_id=$1 AND team_code=$2`, [leagueId, bTeam]);
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 4);
      st.stage = "regularSeason";
      markRevealed(st, aGm, "REG", 1);
    });
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT 1 FROM league_state WHERE league_id=$1 FOR UPDATE`, [leagueId]);
      const { settleOpenBets } = await import("../src/betting/service.js");
      expect(await settleOpenBets(c, leagueId, await raw())).toBe(0); // it already posted at the stage change above (the checkpoint); a retry posts nothing
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const r = await acct(users.b);
    expect(Number(r.reserved)).toBe(0);
    expect(Number(r.available) + Number(r.reserved)).toBeGreaterThanOrEqual(STARTING_BALANCE - 50);
  });
  maybe("division and title futures settle from the revealed season and bracket", async () => {
    const s = await raw();
    const sim = new MockSimulationService();
    await bet(users.a, [{ kind: "champion", team: aTeam }], 40);
    await bet(users.a, [{ kind: "division", team: aTeam }], 40);
    await bet(users.b, [{ kind: "champion", team: bTeam }], 40);
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 18);
      st.stage = "playoffs";
      st.bracket = sim.seedBracket(st);
      simulatePlayoffBlock(st);
    });
    await checkpoint();
    const early = await board(leagueId, users.a);
    // the regular season is complete: division futures are disclosed (no one had to watch); the championship future is NOT shown merely because it ended
    expect(early.bets.find((b) => b.legs[0]!.text.includes("division"))!.status).toMatch(/won|lost/);
    expect(early.bets.find((b) => b.legs[0]!.text.includes("league title"))!.status).toBe("open");
    expect((await board(leagueId, users.b)).bets[0]!.status).toBe("open");
    await mutate((st) => {
      st.stage = "offseasonDepthChart"; // the playoffs are over
    });
    const late = await board(leagueId, users.a);
    expect(late.bets.every((b) => b.status === "won" || b.status === "lost")).toBe(true);
    const gms = (await raw()).gms.filter((x) => x.isHuman).map((x) => x.id);
    await mutate((st) => {
      for (const gm of gms) {
        markRevealed(st, gm, "REG", 18);
        for (const r of ["WC", "DIV", "CONF", "SB"]) markRoundRevealed(st, gm, r);
      }
    });
    const a = await board(leagueId, users.a);
    const b = await board(leagueId, users.b);
    const champ = (await raw()).bracket!.champion;
    const aChamp = a.bets.find((x) => x.legs[0]!.text.includes("league title"))!;
    expect(aChamp.status).toBe(champ === aTeam ? "won" : "lost");
    expect(["won", "lost"]).toContain(a.bets.find((x) => x.legs[0]!.text.includes("division"))!.status);
    expect(b.bets[0]!.status).toBe(champ === bTeam ? "won" : "lost");
    for (const v of [a, b]) expect(v.balance.reserved).toBe(0);
    void s;
  });
});

describe("funds: disclosure without watching, spending the proceeds, and the futures budget", () => {
  const segment = (st: LeagueState, index: number) => {
    st.seasonSegments = { ends: [4, 9, 13, 18], index };
  };
  maybe("a payout is spendable at the checkpoint without anyone watching, and only from then", async () => {
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    const { placed } = await bet(users.b, [{ kind: "moneyline", game: key(g), side: "home" }], 100);
    // leave B with 20 available: another 100 stake is impossible until the proceeds arrive
    const c0 = await pool.connect();
    await c0.query("BEGIN");
    await (await import("../src/economy/ledger.js")).spend(c0, { leagueId, userId: users.b }, { amount: STARTING_BALANCE - 100 - 20, key: `drain-${stamp}` });
    await c0.query("COMMIT");
    c0.release();
    const g2 = game(s, 6, [aTeam, bTeam]);
    const gEarly = game(s, 2, [aTeam, bTeam, g.homeTeam, g.awayTeam]);
    // before the checkpoint the stake is still at risk and 20 points cannot fund another bet
    await rejects(bet(users.b, [{ kind: "moneyline", game: key(gEarly), side: "home" }], 30), /enough available|at most|stake/i);
    await mutate((st) => {
      // this stage change IS the shared checkpoint: it settles the block's bets and discloses its results to every GM
      simulateBlock(st, "REG", 1, 4);
      st.stage = "regularSeason";
      segment(st, 0); // the next window (weeks 5-9) is open
      const r = st.games.find((x) => x.phase === "REG" && x.week === 1 && x.homeTeam === g.homeTeam)!;
      r.homeScore = 27;
      r.awayScore = 20;
    });
    await checkpoint(); // settles, and (in db.ts) discloses the block to every GM; here the same disclosure is the window rule
    expect(await acct(users.b)).toMatchObject({ reserved: "0" });
    const v = await board(leagueId, users.b); // B has revealed nothing at all
    expect(v.bets[0]!.status).toBe("won");
    expect(v.balance.available).toBe(20 + placed.bet.totalReturn);
    const again = await bet(users.b, [{ kind: "moneyline", game: key(g2), side: "home" }], 30); // funded by the proceeds
    expect(again.placed.bet.stake).toBe(30);
  });

  maybe("a future counts toward BOTH the seasonal futures budget and the overall exposure limit; the budget does not fall at settlement", async () => {
    const lim = (await board(leagueId, users.a)).balance;
    expect(lim.maxFuturesExposure).toBe(200);
    expect(lim.maxExposure).toBe(MAX_OPEN_EXPOSURE);
    await bet(users.a, [{ kind: "champion", team: aTeam }], 100);
    await bet(users.a, [{ kind: "division", team: aTeam }], 90); // 190 on futures: inside the 200 budget
    const b1 = (await board(leagueId, users.a)).balance;
    expect(b1.futuresExposure).toBe(190);
    expect(b1.exposureLeft).toBe(MAX_OPEN_EXPOSURE - 190); // the same stakes also use the overall room
    const s = await raw();
    const g = game(s, 1, [aTeam, bTeam]);
    await rejects(bet(users.a, [{ kind: "total", game: key(g), side: "over" }], MAX_OPEN_EXPOSURE - 190 + 1), /at risk at once/);
    await bet(users.a, [{ kind: "total", game: key(g), side: "over" }], MAX_OPEN_EXPOSURE - 190); // exactly the room left
    // the season's futures settle; what is reserved falls, what was staked on futures does not
    const sim = new MockSimulationService();
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 18);
      st.stage = "playoffs";
      st.bracket = sim.seedBracket(st);
      simulatePlayoffBlock(st);
    });
    await checkpoint();
    const b2 = (await board(leagueId, users.a)).balance;
    // the division future and the single are decided and disclosed; the championship future is still pending (shown as reserved)
    expect(b2.reserved).toBe(100);
    expect(b2.futuresExposure).toBe(190); // cumulative stake: it did not fall when the division future settled
    expect(b2.futuresExposureLeft).toBe(10);
    expect(b2.exposureLeft).toBe(MAX_OPEN_EXPOSURE - 100); // while the reserved room is back, except the pending title future
  });
});

describe("http", () => {
  const call = (user: string | null, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(user ? { cookie: `sid=${signSession(user)}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  maybe("signed out is 401; a non-member is 403; a member can quote and place; replays return the same bet", async () => {
    expect((await call(null, `/leagues/${leagueId}/betting`)).status).toBe(401);
    expect((await call(users.out, `/leagues/${leagueId}/betting`)).status).toBe(403);
    expect((await call(users.out, `/leagues/${leagueId}/betting/place`, { token: "x.y", key: "k-123456789" })).status).toBe(403);
    const view = (await (await call(users.a, `/leagues/${leagueId}/betting`)).json()) as Awaited<ReturnType<typeof board>>;
    const m = view.games[0]!.markets.find((x) => !x.blocked)!;
    const q = (await (await call(users.a, `/leagues/${leagueId}/betting/quote`, { legs: [m.req], stake: 30 })).json()) as { token: string };
    const k = idem();
    // the draft: only the GM on the clock may select; the other passes (over the real route) if it is not A's turn
    let turn = (view as unknown as { draft: { turn: number; yourTurn: boolean } }).draft;
    const notYet = await call(users.a, `/leagues/${leagueId}/betting/place`, { token: q.token, key: idem(), turn: turn.turn + 1 });
    expect(notYet.status).toBe(409); // a turn number nobody was shown
    if (!turn.yourTurn) {
      const passed = await call(users.b, `/leagues/${leagueId}/betting/pass`, { turn: turn.turn });
      expect(passed.status).toBe(200);
      turn = (await (await call(users.a, `/leagues/${leagueId}/betting`)).json() as { draft: { turn: number; yourTurn: boolean } }).draft;
      expect(turn.yourTurn).toBe(true);
    }
    const p1 = (await (await call(users.a, `/leagues/${leagueId}/betting/place`, { token: q.token, key: k, turn: turn.turn })).json()) as { bet: { id: string } };
    const p2 = (await (await call(users.a, `/leagues/${leagueId}/betting/place`, { token: q.token, key: k, turn: turn.turn })).json()) as { bet: { id: string }; replay: boolean };
    expect(p1.bet.id).toBe(p2.bet.id);
    expect(p2.replay).toBe(true);
    const bad = await call(users.a, `/leagues/${leagueId}/betting/place`, { token: q.token });
    expect(bad.status).toBe(400);
    const errText = await bad.text();
    expect(errText).not.toMatch(/stack|homeScore|SELECT/);
    // another participant never sees this bet
    const other = JSON.stringify(await (await call(users.b, `/leagues/${leagueId}/betting`)).json());
    expect(other).not.toContain(p1.bet.id);
  });
  maybe("cross-site form posts are refused like every other write", async () => {
    const r = await fetch(`${baseUrl}/leagues/${leagueId}/betting/quote`, { method: "POST", headers: { cookie: `sid=${signSession(users.a)}`, "content-type": "text/plain" }, body: "{}" });
    expect(r.status).toBeGreaterThanOrEqual(400);
  });
});

describe("seasons, seats and logs", () => {
  maybe("futures and exclusions are season-scoped: last season's purchase doesn't bar this season, and a team change surfaces open bets on the new team without canceling them", async () => {
    const s = await raw();
    const c = await pool.connect();
    await recordEventPurchaseExclusion(c, { leagueId, season: s.season - 1, userId: users.b, teams: [{ team: "DEN", relation: "against" }], sourceRef: "old" });
    c.release();
    expect((await board(leagueId, users.b)).excludedTeams).toHaveLength(0);
    const g = game(s, 1, [aTeam, bTeam]);
    const { placed } = await bet(users.b, [{ kind: "total", game: key(g), side: "over" }], 40);
    const c2 = await pool.connect();
    try {
      // the participant is reassigned to one of that game's teams: the open bet is reported, never canceled
      expect(await openBetsAgainst(c2, leagueId, users.b, g.homeTeam)).toEqual([placed.bet.id]);
      expect(await openBetsAgainst(c2, leagueId, users.b, "ZZZ")).toEqual([]);
    } finally {
      c2.release();
    }
    expect((await pool.query(`SELECT status FROM bets WHERE id=$1`, [placed.bet.id])).rows[0].status).toBe("open");
  });
  maybe("rollover: everything posts from the authoritative season, nothing is refunded for waiting, and an owner who has watched nothing is shown nothing until the rollover", async () => {
    const sim = new MockSimulationService();
    const { placed: aFut } = await bet(users.a, [{ kind: "champion", team: aTeam }], 40);
    const { placed: aDiv } = await bet(users.a, [{ kind: "division", team: aTeam }], 40);
    const { placed: bFut } = await bet(users.b, [{ kind: "champion", team: bTeam }], 40);
    const { placed: bDiv } = await bet(users.b, [{ kind: "division", team: bTeam }], 30);
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 18);
      st.stage = "playoffs";
      st.bracket = sim.seedBracket(st);
      simulatePlayoffBlock(st);
    });
    const pre = await raw();
    const champion = pre.bracket!.champion!;
    // A watched the whole season; B watched none of it
    await mutate((st) => {
      markRevealed(st, aGm, "REG", 18);
      for (const r of ["WC", "DIV", "CONF", "SB"]) markRoundRevealed(st, aGm, r);
      st.stage = "offseasonDepthChart";
    });
    // the advance out of the playoffs is a shared checkpoint: it posts to the ledger from the saved games and bracket
    await checkpoint();
    const ledgerB = await ledgerSum(users.b);
    expect(ledgerB.reserved).toBe(0); // posted: nothing is stranded in reserve
    // B watched nothing and is shown the decided bets all the same (the disclosure checkpoint), with the ledger's balance
    const seenB = await board(leagueId, users.b);
    expect(seenB.bets.every((x) => x.status === "won" || x.status === "lost")).toBe(true);
    expect(seenB.balance.reserved).toBe(0);
    expect(seenB.balance.available).toBe(ledgerB.available);
    // A, who watched, sees exactly what happened
    const seenA = await board(leagueId, users.a);
    expect(seenA.bets.every((x) => x.status === "won" || x.status === "lost")).toBe(true);
    expect(seenA.bets.find((x) => x.id === aFut.bet.id)!.status).toBe(champion === aTeam ? "won" : "lost");
    expect(seenA.balance.reserved).toBe(0);
    // the real rollover, through withLeague: nothing is left to refund and nothing posts twice
    const { advanceStage } = await import("../src/phases.js");
    const out = await withLeague(leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] }));
    expect(out.result.moved).toBe(true);
    const after = await raw();
    expect(after.season).toBe(pre.season + 1);
    expect(await ledgerSum(users.b)).toEqual(ledgerB);
    const rows = (await pool.query<{ id: string; status: string }>(`SELECT id, status FROM bets WHERE league_id=$1 AND user_id=$2`, [leagueId, users.b])).rows;
    expect(rows.every((r) => r.status === "won" || r.status === "lost")).toBe(true);
    expect(rows.find((r) => r.id === bFut.bet.id)!.status).toBe(champion === bTeam ? "won" : "lost");
    expect((await pool.query(`SELECT 1 FROM points_ledger WHERE league_id=$1 AND kind = 'release'`, [leagueId])).rowCount).toBe(0); // no refund of anything
    void aDiv;
    void bDiv;
  });
  maybe("no log line written while betting carries a score, a seed or a token", async () => {
    const lines: string[] = [];
    const orig = [console.log, console.error, console.warn];
    const sink = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    console.log = console.error = console.warn = sink;
    try {
      await mutate((st) => simulateBlock(st, "REG", 1, 1));
      const s = await raw();
      const g = game(s, 1, [aTeam]);
      const { q } = await bet(users.a, [{ kind: "total", game: key(g), side: "over" }], 30);
      await board(leagueId, users.a);
      await placeTurn(leagueId, users.a, { token: "bad.token", key: idem() }).catch(() => undefined);
      expect(lines.join("\n")).not.toContain(q.token);
      expect(lines.join("\n")).not.toMatch(/homeScore|awayScore|seed/i);
    } finally {
      console.log = orig[0]!;
      console.error = orig[1]!;
      console.warn = orig[2]!;
    }
  });
});

describe("finalization at rollover: correct outcomes, no leak, no refund by default", () => {
  /** Plays a whole season and its playoffs, puts the league at the stage the rollover leaves from, and rolls it. */
  const season = async (opts: { revealA?: boolean; beforeRoll?: () => Promise<void> } = {}) => {
    const sim = new MockSimulationService();
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 18);
      st.stage = "playoffs";
      st.bracket = sim.seedBracket(st);
      simulatePlayoffBlock(st);
    });
    const pre = await raw();
    await mutate((st) => {
      if (opts.revealA) {
        markRevealed(st, aGm, "REG", 18);
        for (const r of ["WC", "DIV", "CONF", "SB"]) markRoundRevealed(st, aGm, r);
      }
      st.stage = "offseasonDepthChart";
    });
    await opts.beforeRoll?.();
    const { advanceStage } = await import("../src/phases.js");
    await withLeague(leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] }));
    return pre;
  };
  const status = async (user: string) => (await pool.query<{ id: string; status: string; sealed_status: string | null; returned: string | null }>(`SELECT id, status, sealed_status, returned FROM bets WHERE league_id=$1 AND user_id=$2 ORDER BY placed_at`, [leagueId, user])).rows;

  maybe("posted division and title outcomes equal the season's real standings and bracket, for every team backed", async () => {
    const { authoritativeStandings } = await import("@/state/standings.ts");
    const teams = ["GB", "KC"];
    // the two participants back different teams; B (KC) never watches
    await bet(users.b, [{ kind: "division", team: bTeam }], 30);
    await bet(users.b, [{ kind: "champion", team: bTeam }], 30);
    await bet(users.b, [{ kind: "division", team: "NE" }], 30);
    await bet(users.b, [{ kind: "division", team: "DAL" }], 30);
    const pre = await season();
    const st = authoritativeStandings({ teams: pre.teams, config: pre.config, games: pre.games })!;
    const winners = [...st.AFC.divisionWinners, ...st.NFC.divisionWinners];
    const rows = await status(users.b);
    expect(rows.every((r) => r.status === "won" || r.status === "lost")).toBe(true);
    const bets = (await pool.query<{ id: string; legs: { kind: string; team: string }[] }>(`SELECT id, legs FROM bets WHERE league_id=$1 AND user_id=$2 ORDER BY placed_at`, [leagueId, users.b])).rows;
    for (const b of bets) {
      const leg = b.legs[0]!;
      const want = leg.kind === "champion" ? (pre.bracket!.champion === leg.team ? "won" : "lost") : winners.includes(leg.team) ? "won" : "lost";
      expect(rows.find((r) => r.id === b.id)!.status, `${leg.kind} ${leg.team}`).toBe(want);
    }
    void teams;
  });

  maybe("a bet whose game was never played is void and refunded, not lost", async () => {
    const s0 = await raw();
    const g = game(s0, 1, [aTeam, bTeam]);
    await bet(users.b, [{ kind: "total", game: key(g), side: "over" }], 40);
    // the block ran, but that one game has no result (canceled / restored): the checkpoint finds it undecided-and-past, so void
    await mutate((st) => {
      simulateBlock(st, "REG", 1, 4);
      st.games = st.games.filter((x) => !(x.phase === "REG" && x.week === g.week && x.homeTeam === g.homeTeam));
      st.stage = "regularSeason";
    });
    const rows = await status(users.b);
    expect(rows[0]!.status).toBe("void");
    expect(Number(rows[0]!.returned)).toBe(40);
  });

  maybe("posting twice posts once: a retried finalization or checkpoint changes nothing", async () => {
    await bet(users.b, [{ kind: "champion", team: bTeam }], 40);
    const pre = await season();
    const before = await ledgerSum(users.b);
    const c = await pool.connect();
    try {
      const st = await raw();
      st.season -= 1;
      expect(await settleAtCheckpoint(c, leagueId, st)).toBe(0);
    } finally {
      c.release();
    }
    expect(await ledgerSum(users.b)).toEqual(before);
    void pre;
  });

  maybe("a participant who no longer holds a seat has their bets posted directly from the authoritative outcome (no one to keep it from)", async () => {
    await bet(users.b, [{ kind: "champion", team: bTeam }], 40);
    const pre = await season({ beforeRoll: async () => void (await pool.query(`UPDATE franchises SET user_id = NULL WHERE league_id=$1 AND user_id=$2`, [leagueId, users.b])) });
    const rows = await status(users.b);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(pre.bracket!.champion === bTeam ? "won" : "lost");
    expect((await acct(users.b)).reserved).toBe("0");
  });

  maybe("a parlay is posted with every leg's real result: a canceled game drops out, a loss loses the parlay", async () => {
    const s0 = await raw();
    const g1 = game(s0, 1, [aTeam, bTeam]);
    const g2 = game(s0, 2, [aTeam, bTeam, g1.homeTeam, g1.awayTeam]);
    await bet(users.b, [{ kind: "moneyline", game: key(g1), side: "home" }, { kind: "total", game: key(g2), side: "over" }], 40);
    await bet(users.b, [{ kind: "moneyline", game: key(g1), side: "away" }], 30);
    await mutate((st) => void st); // (no-op: the voids below are betting's own rows)
    await pool.query(`INSERT INTO betting_game_voids (league_id, season, game_key, reason) VALUES ($1,$2,$3,'test')`, [leagueId, s0.season, key(g2)]);
    const pre = await season();
    const played = (g: typeof g1) => pre.games.find((x) => x.phase === "REG" && x.week === g.week && x.homeTeam === g.homeTeam && x.awayTeam === g.awayTeam)!;
    const res1 = played(g1);
    const rows = await status(users.b);
    const parlay = rows[0]!;
    const single = rows[1]!;
    expect([parlay.status, single.status].every((x) => ["won", "lost", "push"].includes(x))).toBe(true);
    // leg 2 was voided, so the parlay is decided by leg 1 alone, at leg 1's own odds
    const homeWon = res1.homeScore > res1.awayScore;
    const tie = res1.homeScore === res1.awayScore;
    expect(parlay.status).toBe(tie ? "push" : homeWon ? "won" : "lost");
    expect(single.status).toBe(tie ? "push" : homeWon ? "lost" : "won");
  });

  maybe("a bet from a past season that was never finalized is held as unresolved, not refunded, and takes no part in this season's limits", async () => {
    await bet(users.b, [{ kind: "champion", team: bTeam }], 40);
    await mutate((st) => void (st.season += 1)); // a rollover that bypassed finalization
    const v = await board(leagueId, users.b);
    const row = v.bets[0]!;
    expect(row.status).toBe("open");
    expect(row.explanation).toMatch(/Unresolved/);
    expect(row.returned).toBeNull();
    expect(v.balance).toMatchObject({ reserved: 40, futuresExposure: 0, futuresExposureLeft: v.balance.maxFuturesExposure });
    expect((await pool.query(`SELECT 1 FROM points_ledger WHERE league_id=$1 AND user_id=$2 AND kind IN ('release','payout','forfeit')`, [leagueId, users.b])).rowCount).toBe(0);
  });
});
void teamsOf;
