import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { closeWindow } from "../src/betting/close.js";
import { setExclusivityForTest } from "../src/betting/draft.js";
import { board, passDraftTurn, placeBet, quoteBet } from "../src/betting/service.js";
import { pool, readLeague } from "../src/db.js";
import { readyUp } from "../src/phases.js";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

/**
 * The betting DRAFT, on a real PostgreSQL: turns, passes, exclusive offerings, stale turns, duplicates, absence, and the
 * advancement closing the window. Exclusivity is ON here (the other betting suites switch it off to reuse one offering).
 * Order, rounds, completion and absence are PROVISIONAL; these tests pin the behaviour as proposed, not as approved.
 */
let f: Fixture;
const game = (s: LeagueState, week: number, avoid: string[]) => s.schedule.find((g) => g.phase === "REG" && g.week === week && !avoid.includes(g.homeTeam) && !avoid.includes(g.awayTeam))!;
const key = (g: { week: number; homeTeam: string; awayTeam: string }) => `${g.week}:${g.homeTeam}:${g.awayTeam}`;

beforeAll(async () => {
  f = await makeFixture("draft", (db) => prepareDatabase(db));
  setExclusivityForTest(true);
});
beforeEach(async () => {
  if (f.reachable) await f.restore();
});
afterAll(async () => {
  if (f.reachable) await f.teardown();
  await pool.end().catch(() => {});
});
const maybe = (name: string, fn: () => Promise<void>, ms = 60_000) =>
  it(process.env.DATABASE_URL ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!f.reachable) return;
    await fn();
  }, ms);

type Draft = { status: string; turn: number; yourTurn: boolean; onTheClock: { user: string } | null; order: { user: string; picks: number; passed: boolean }[] };
const draftOf = async (user: string): Promise<Draft> => ((await board(f.leagueId, user)) as unknown as { draft: Draft }).draft;
/** Who holds the turn, and the other one. */
async function seats() {
  const d = await draftOf(f.users.a);
  const first = d.onTheClock!.user;
  return { first, second: first === f.users.a ? f.users.b : f.users.a, turn: d.turn, d };
}
const claims = async () => (await pool.query(`SELECT offering_key, user_id FROM betting_claims WHERE league_id = $1 ORDER BY offering_key`, [f.leagueId])).rows;
async function select(user: string, legs: unknown[], stake: number, turn: number, key = f.idem()) {
  const q = await quoteBet(f.leagueId, user, { legs, stake });
  return placeBet(f.leagueId, user, { token: q.token, key, turn });
}
const ledgerRows = async () => Number((await pool.query(`SELECT count(*)::int AS n FROM points_ledger WHERE league_id = $1`, [f.leagueId])).rows[0].n);
const accounts = async () => (await pool.query(`SELECT user_id, available, reserved FROM points_accounts WHERE league_id = $1 ORDER BY user_id`, [f.leagueId])).rows;

describe("the draft opens with an order and one GM on the clock", () => {
  maybe("both GMs see the same order; exactly one has the turn; nothing is claimed", async () => {
    const a = await draftOf(f.users.a);
    const b = await draftOf(f.users.b);
    expect(a.order.map((o) => o.user)).toEqual(b.order.map((o) => o.user));
    expect(new Set(a.order.map((o) => o.user))).toEqual(new Set([f.users.a, f.users.b]));
    expect(a.status).toBe("open");
    expect([a.yourTurn, b.yourTurn].filter(Boolean)).toHaveLength(1);
    expect(a.turn).toBe(b.turn);
    expect(await claims()).toEqual([]);
  });
});

describe("a selection is one atomic act: turn, availability, eligibility, quote and balance", () => {
  maybe("the one on the clock selects; the offering disappears for the other; the turn moves", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "total", game: key(g), side: "over" }];
    const placed = await select(first, legs, 40, turn);
    expect(placed.draft!.turn).toBe(turn + 1);
    const view = (await board(f.leagueId, second)) as unknown as { games: { game: string; markets: { req: { kind: string; side: string } }[] }[] };
    const row = view.games.find((x) => x.game === key(g))!;
    expect(row.markets.some((m) => m.req.kind === "total" && m.req.side === "over")).toBe(false); // gone for everyone else
    expect(row.markets.some((m) => m.req.kind === "total" && m.req.side === "under")).toBe(true); // only that selection, not the market
    expect((await draftOf(second)).yourTurn).toBe(true);
    await expect(quoteBet(f.leagueId, second, { legs, stake: 20 })).rejects.toThrow(/already took/);
  });

  maybe("not your turn, a stale turn and a turn nobody was shown are all refused, and nothing changes", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "total", game: key(g), side: "over" }];
    await select(first, [{ kind: "total", game: key(g), side: "under" }], 20, turn); // makes the accounts
    const q = await quoteBet(f.leagueId, first, { legs, stake: 30 });
    const qs = await quoteBet(f.leagueId, second, { legs, stake: 30 });
    const before = { accounts: await accounts(), ledger: await ledgerRows(), claims: await claims() };
    const refused = async (run: () => Promise<unknown>, re: RegExp, status = 409) => {
      const err = (await run().then(() => null, (e) => e)) as { message: string; status?: number } | null;
      expect(err, "should have been refused").not.toBeNull();
      expect(err!.message).toMatch(re);
      expect(err!.status).toBe(status);
    };
    await refused(() => placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn }), /turn has moved on/); // stale
    await refused(() => placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn: turn + 1 }), /isn't your turn/); // it is the other's
    await refused(() => placeBet(f.leagueId, second, { token: qs.token, key: f.idem(), turn: turn + 7 }), /turn has moved on/);
    await refused(() => placeBet(f.leagueId, second, { token: qs.token, key: f.idem(), turn }), /turn has moved on/);
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
    expect(await claims()).toEqual(before.claims);
    expect((await draftOf(second)).turn).toBe(turn + 1); // the turn did not move
    void second;
  });

  maybe("a rejection leaves the offering available and the balance unchanged", async () => {
    const { first, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "total", game: key(g), side: "over" }];
    const q = await quoteBet(f.leagueId, first, { legs, stake: 40 });
    // someone drains the wallet between quote and acceptance
    await pool.query(`INSERT INTO points_accounts (league_id, user_id, available, reserved) VALUES ($1,$2,5,0) ON CONFLICT (league_id, user_id) DO UPDATE SET available = 5`, [f.leagueId, first]);
    const before = { accounts: await accounts(), ledger: await ledgerRows() };
    await expect(placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn })).rejects.toThrow(/25% of your available|enough available points/);
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
    expect(await claims()).toEqual([]); // still available
    expect((await draftOf(first)).turn).toBe(turn); // and still their turn
  });

  maybe("the same request sent twice is one selection and one pick", async () => {
    const { first, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const q = await quoteBet(f.leagueId, first, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 40 });
    const k = f.idem();
    const results = await Promise.all([1, 2, 3, 4].map(() => placeBet(f.leagueId, first, { token: q.token, key: k, turn })));
    expect(new Set(results.map((r) => r.bet.id)).size).toBe(1);
    expect(await claims()).toHaveLength(1);
    expect((await draftOf(first)).order.find((o) => o.user === first)!.picks).toBe(1);
    expect(Number((await accounts()).find((a) => a.user_id === first)!.reserved)).toBe(40);
  });
});

describe("exactly one valid selection claims an exclusive offering", () => {
  maybe("both GMs select the same offering at the same moment: one wins, the other is refused and debited nothing", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "total", game: key(g), side: "over" }];
    const qa = await quoteBet(f.leagueId, first, { legs, stake: 30 });
    const qb = await quoteBet(f.leagueId, second, { legs, stake: 30 });
    const outcomes = await Promise.allSettled([
      placeBet(f.leagueId, first, { token: qa.token, key: f.idem(), turn }),
      placeBet(f.leagueId, second, { token: qb.token, key: f.idem(), turn }), // the second GM has no turn yet
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await claims()).toHaveLength(1);
    expect(Number((await accounts()).filter((a) => a.user_id === second)[0]?.reserved ?? 0)).toBe(0);
  });

  maybe("the turn passes, then the second GM asks for the offering that is already gone: refused, nothing debited", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "total", game: key(g), side: "over" }];
    const qb = await quoteBet(f.leagueId, second, { legs, stake: 30 }); // quoted while it was still on the board
    await select(first, legs, 30, turn);
    const before = { accounts: await accounts(), ledger: await ledgerRows(), claims: await claims() };
    await expect(placeBet(f.leagueId, second, { token: qb.token, key: f.idem(), turn: turn + 1 })).rejects.toThrow(/already took/);
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
    expect(await claims()).toEqual(before.claims);
    expect((await draftOf(second)).yourTurn).toBe(true); // a refused selection does not cost the turn
  });

  maybe("the database itself holds the line: two concurrent claims on one offering, one row", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    await board(f.leagueId, f.users.a); // makes the draft
    const insert = (u: string, i: number) =>
      pool.query(`INSERT INTO betting_claims (league_id, window_key, offering_key, market_key, user_id, bet_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [f.leagueId, `${s.season}:reg:w1`, `total|${key(g)}||over`, `total|${key(g)}`, u, `race${i}`]);
    const r = await Promise.all([insert(f.users.a, 1), insert(f.users.b, 2), insert(f.users.a, 3), insert(f.users.b, 4)]);
    expect(r.reduce((n, x) => n + (x.rowCount ?? 0), 0)).toBe(1);
  });
});

describe("opposite sides, passing and completion (as proposed)", () => {
  maybe("the other side of the same game stays open for the other GM; nobody holds both sides of one market", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    await select(first, [{ kind: "total", game: key(g), side: "over" }], 20, turn);
    await select(second, [{ kind: "total", game: key(g), side: "under" }], 20, turn + 1); // the other side is still there
    // round two runs the other way: `second` is back on the clock, and asks for the side `first` didn't take, which is theirs already
    const view = (await board(f.leagueId, second)) as unknown as { draft: Draft };
    expect(view.draft.yourTurn).toBe(true);
    const own = await quoteBet(f.leagueId, second, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 }).then(() => "quoted", (e: Error) => e.message);
    expect(own).toMatch(/already took/); // and it is gone anyway
    expect(await claims()).toHaveLength(2);
  });

  maybe("a GM cannot take both sides of one market, even when the second side is free", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const g1 = game(s, 1, [f.aTeam, f.bTeam]);
    await select(first, [{ kind: "total", game: key(g1), side: "over" }], 20, turn);
    const g2 = s.schedule.find((x) => x.phase === "REG" && x.week === 1 && key(x) !== key(g1) && ![f.aTeam, f.bTeam].includes(x.homeTeam) && ![f.aTeam, f.bTeam].includes(x.awayTeam))!;
    await select(second, [{ kind: "total", game: key(g2), side: "over" }], 20, turn + 1);
    // round 2 snakes: `second` is on the clock again, then `first`, who already holds "over" on g1 and now asks for "under" there
    await select(second, [{ kind: "moneyline", game: key(g2), side: "home" }], 20, turn + 2);
    const d = await draftOf(first);
    const q = await quoteBet(f.leagueId, first, { legs: [{ kind: "total", game: key(g1), side: "under" }], stake: 20 });
    const before = { accounts: await accounts(), ledger: await ledgerRows(), claims: await claims() };
    await expect(placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn: d.turn })).rejects.toThrow(/both sides/);
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
    expect(await claims()).toEqual(before.claims);
  });

  maybe("passing ends a GM's participation; passing versus selecting on one turn: exactly one happens", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const q = await quoteBet(f.leagueId, first, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 });
    const raced = await Promise.allSettled([placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn }), passDraftTurn(f.leagueId, first, { turn })]);
    expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await draftOf(second)).turn).toBe(turn + 1);
    void second;
  });

  maybe("the draft is complete when everyone has passed; nothing can be selected afterwards, and the board says so", async () => {
    const { first, second, turn } = await seats();
    await passDraftTurn(f.leagueId, first, { turn });
    await passDraftTurn(f.leagueId, second, { turn: turn + 1 });
    const d = await draftOf(first);
    expect(d.status).toBe("complete");
    expect(d.onTheClock).toBeNull();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const q = await quoteBet(f.leagueId, first, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 });
    await expect(placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn: d.turn })).rejects.toThrow(/draft .* is over/);
    expect(await passDraftTurn(f.leagueId, first, { turn: d.turn }).then(() => "ok", (e: Error) => e.message)).toMatch(/is over/);
  });

  maybe("the rounds are bounded: three picks each and the draft is done", async () => {
    const { first, second, turn } = await seats();
    const s = await f.raw();
    const games = s.schedule.filter((g) => g.phase === "REG" && g.week === 1 && ![f.aTeam, f.bTeam].includes(g.homeTeam) && ![f.aTeam, f.bTeam].includes(g.awayTeam)).slice(0, 6);
    const order = [first, second, second, first, first, second];
    let t = turn;
    for (let i = 0; i < 6; i++) {
      await select(order[i]!, [{ kind: "total", game: key(games[i]!), side: "over" }], 10, t);
      t++;
    }
    const d = await draftOf(first);
    expect(d.status).toBe("complete");
    expect(d.order.map((o) => o.picks)).toEqual([3, 3]);
  });
});

describe("absence (as proposed): a turn nobody takes is passed, never bet", () => {
  maybe("an overdue turn is passed for the absent GM, and the board shows the other on the clock", async () => {
    const { first, second, turn } = await seats();
    await pool.query(`UPDATE betting_drafts SET turn_started_at = now() - interval '1 minute' - make_interval(hours => (SELECT pick_timeout_hours FROM leagues WHERE id = $1)) WHERE league_id = $1`, [f.leagueId]);
    const d = await draftOf(second);
    expect(d.order.find((o) => o.user === first)!.passed).toBe(true); // passed, not bet
    expect(d.order.find((o) => o.user === second)!.passed).toBe(false);
    expect(d.yourTurn).toBe(true);
    expect(d.turn).toBeGreaterThan(turn);
    expect(await claims()).toEqual([]);
    expect((await accounts()).every((a) => Number(a.reserved) === 0)).toBe(true); // the absent GM was never charged ...
    expect((await pool.query(`SELECT 1 FROM bets WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0); // ... and never given a bet
  });
});

describe("the advancement closes the draft with the window", () => {
  maybe("once the checkpoint closes the window the draft is over and a selection is refused with nothing debited", async () => {
    const { first, turn } = await seats();
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const q = await quoteBet(f.leagueId, first, { legs: [{ kind: "total", game: key(g), side: "over" }], stake: 20 });
    const c = await pool.connect();
    await c.query("BEGIN");
    await closeWindow(c, f.leagueId, `${s.season}:reg:w1`);
    await c.query("COMMIT");
    c.release();
    expect((await pool.query(`SELECT status FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rows[0].status).toBe("complete");
    expect(((await board(f.leagueId, first)) as unknown as { draft: unknown }).draft).toBeNull(); // no open window, no draft on the board
    const before = { accounts: await accounts(), ledger: await ledgerRows() };
    await expect(placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn })).rejects.toThrow();
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
  });
});

describe("the one proposed advancement gate: an open betting draft holds the checkpoint button, and cannot stall the league", () => {
  const press = async () => {
    const st = (await readLeague(f.leagueId))!.state;
    return readyUp(f.leagueId, f.aGm, true, "preseason", { leagueId: f.leagueId, userId: f.users.a, teamCode: f.aTeam, gmId: f.aGm }, checkpointToken(st)!);
  };
  maybe("while a GM is on the clock the press is refused, naming them, and nothing changes; once the draft is over it goes through", async () => {
    const { first, second, turn } = await seats();
    const version = async () => (await pool.query(`SELECT version FROM league_state WHERE league_id = $1`, [f.leagueId])).rows[0].version;
    const v0 = await version();
    const err = (await press().then(() => null, (e) => e)) as { message: string; status: number } | null;
    expect(err?.status).toBe(409);
    expect(err?.message).toMatch(/betting draft .* isn't finished/);
    expect(await version()).toBe(v0); // nothing was marked, nothing played
    await passDraftTurn(f.leagueId, first, { turn });
    await passDraftTurn(f.leagueId, second, { turn: turn + 1 });
    const out = await press();
    expect(out.moved).toBe(true);
    expect((await pool.query(`SELECT status FROM betting_market_locks WHERE league_id = $1 AND lock_key LIKE '%:reg:w1'`, [f.leagueId])).rows[0].status).toBe("closed");
  });

  maybe("an absent GM cannot hold it: when their turn has run out the press goes through", async () => {
    await board(f.leagueId, f.users.a); // opens the draft
    await pool.query(`UPDATE betting_drafts SET turn_started_at = now() - interval '3 days' WHERE league_id = $1`, [f.leagueId]);
    expect((await press()).moved).toBe(true);
  });

  maybe("a league nobody has opened the betting board in has no draft and no gate", async () => {
    expect((await press()).moved).toBe(true);
  });
});
