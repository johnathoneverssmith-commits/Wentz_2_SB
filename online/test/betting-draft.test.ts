import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeWindow } from "../src/betting/close.js";
import { setExclusivityForTest } from "../src/betting/draft.js";
import { board, passDraftTurn, placeBet, publicRecords, quoteBet } from "../src/betting/service.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { writeSideGames } from "../src/sideGames.js";
import { setAllowanceForTest } from "../src/economy/config.js";
import * as wallet from "../src/economy/ledger.js";
import { simulateBlock } from "../src/blocks.js";
import { revealedWeek } from "@/state/reveal.ts";
import { forceAdvance, readyUp, sweep } from "../src/phases.js";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

/**
 * The betting DRAFT on a real PostgreSQL: a fixed board of participants x 3 offerings, exclusive turn-based selection, parlays as
 * one selection, passing, no clock, and the advancement gate with its one explicit way past. Exclusivity is ON here (the other
 * betting suites switch it off to reuse one offering).
 */
let f: Fixture;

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
const maybe = (name: string, fn: () => Promise<void>, ms = 90_000) =>
  it(process.env.DATABASE_URL ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!f.reachable) return;
    await fn();
  }, ms);

interface Off { id: string; tier: number; tierLabel: string; type: "single" | "parlay" | "future"; chance: number; odds: number; legs: { text: string; odds: number }[]; blocked: string | null }
type Draft = { status: string; turn: number; yourTurn: boolean; onTheClock: { user: string } | null; order: { user: string; picks: number; passed: boolean }[]; closedBy: string | null };
const view = async (user: string) => (await board(f.leagueId, user)) as unknown as { draft: Draft | null; offerings: Off[] };
const draftOf = async (user: string): Promise<Draft> => (await view(user)).draft!;
const offersFor = async (user: string): Promise<Off[]> => (await view(user)).offerings;
/** Who holds the turn, and the other one. */
async function seats() {
  const d = await draftOf(f.users.a);
  const first = d.onTheClock!.user;
  return { first, second: first === f.users.a ? f.users.b : f.users.a, turn: d.turn };
}
const claims = async () => (await pool.query(`SELECT offering_key, user_id, market_key FROM betting_claims WHERE league_id = $1 ORDER BY offering_key`, [f.leagueId])).rows;
async function select(user: string, offering: string, stake: number, turn: number, key = f.idem()) {
  const q = await quoteBet(f.leagueId, user, { offering, stake });
  return placeBet(f.leagueId, user, { token: q.token, key, turn });
}
/** An offering this user may take (the board says why not for the others), optionally of a type. */
async function takeable(user: string, type?: Off["type"]): Promise<Off> {
  const o = (await offersFor(user)).find((x) => !x.blocked && (!type || x.type === type));
  if (!o) throw new Error(`no takeable ${type ?? "offering"} for ${user}`);
  return o;
}
const ledgerRows = async () => Number((await pool.query(`SELECT count(*)::int AS n FROM points_ledger WHERE league_id = $1`, [f.leagueId])).rows[0].n);
const accounts = async () => (await pool.query(`SELECT user_id, available, reserved FROM points_accounts WHERE league_id = $1 ORDER BY user_id`, [f.leagueId])).rows;
const refused = async (run: () => Promise<unknown>, re: RegExp, status = 409) => {
  const err = (await run().then(() => null, (e) => e)) as { message: string; status?: number } | null;
  expect(err, "should have been refused").not.toBeNull();
  expect(err!.message).toMatch(re);
  expect(err!.status).toBe(status);
};

describe("the board is fixed: exactly participants x 3, equally across 75 / 50 / 25", () => {
  maybe("two participants see the same six offerings, two in each tier, each with a plain tier label and an estimated chance", async () => {
    const a = await offersFor(f.users.a);
    const b = await offersFor(f.users.b);
    expect(a.map((o) => o.id)).toEqual(b.map((o) => o.id));
    expect(a).toHaveLength(6);
    for (const t of [75, 50, 25]) expect(a.filter((o) => o.tier === t)).toHaveLength(2);
    for (const o of a) {
      expect(o.tierLabel).toMatch(/\(about/);
      expect(Math.abs(o.chance - o.tier)).toBeLessThan(30);
      expect(o.odds).toBeGreaterThan(1);
    }
    expect((await pool.query(`SELECT jsonb_array_length(offerings) AS n FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rows[0].n).toBe(6);
  });

  maybe("it is built once and frozen: later reads and claims never rebuild or reorder it", async () => {
    const before = (await offersFor(f.users.a)).map((o) => o.id);
    const { first, turn } = await seats();
    const pick = await takeable(first, "single");
    await select(first, pick.id, 20, turn);
    expect((await offersFor(f.users.b)).map((o) => o.id)).toEqual(before.filter((id) => id !== pick.id));
    const stored = (await pool.query(`SELECT offerings FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rows[0].offerings as { id: string }[];
    expect(stored.map((o) => o.id)).toEqual(before); // the stored board still lists all six
  });

  maybe("a predetermined parlay is on the board as one offering of two legs", async () => {
    const parlays = (await offersFor(f.users.a)).filter((o) => o.type === "parlay");
    expect(parlays.length).toBeGreaterThan(0);
    for (const p of parlays) expect(p.legs).toHaveLength(2);
  });
});

describe("a selection is one atomic act: turn, availability, eligibility, quote and balance", () => {
  maybe("the one on the clock selects; ONLY that offering leaves the board for the other; the turn moves", async () => {
    const { first, second, turn } = await seats();
    const pick = await takeable(first, "single");
    const before = (await offersFor(second)).map((o) => o.id);
    const placed = await select(first, pick.id, 40, turn);
    expect(placed.draft!.turn).toBe(turn + 1);
    expect((await offersFor(second)).map((o) => o.id)).toEqual(before.filter((id) => id !== pick.id));
    expect((await draftOf(second)).yourTurn).toBe(true);
    await refused(() => quoteBet(f.leagueId, second, { offering: pick.id, stake: 20 }), /already took/);
  });

  maybe("a quote names an offering on the board; a made-up one, or legs chosen by the client, are not accepted", async () => {
    await refused(() => quoteBet(f.leagueId, f.users.a, { offering: "99-9", stake: 20 }), /isn't on the board/, 422);
    await refused(() => quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "total", game: "1:AAA:BBB", side: "over" }], stake: 20 }), /offering/i, 422);
  });

  maybe("not your turn, a stale turn and a turn nobody was shown are refused; the offering and the balances are untouched", async () => {
    const { first, second, turn } = await seats();
    const p1 = await takeable(first);
    await select(first, p1.id, 20, turn); // makes the accounts; now it is the second's turn
    const p2 = await takeable(second);
    const q2 = await quoteBet(f.leagueId, second, { offering: p2.id, stake: 30 });
    const p3 = (await offersFor(first)).find((o) => !o.blocked && o.id !== p2.id)!;
    const q1 = await quoteBet(f.leagueId, first, { offering: p3.id, stake: 30 });
    const before = { accounts: await accounts(), ledger: await ledgerRows(), claims: await claims() };
    await refused(() => placeBet(f.leagueId, first, { token: q1.token, key: f.idem(), turn }), /turn has moved on/); // stale
    await refused(() => placeBet(f.leagueId, first, { token: q1.token, key: f.idem(), turn: turn + 1 }), /isn't your turn/); // it is the other's
    await refused(() => placeBet(f.leagueId, second, { token: q2.token, key: f.idem(), turn: turn + 7 }), /turn has moved on/);
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
    expect(await claims()).toEqual(before.claims);
    expect((await offersFor(second)).map((o) => o.id)).toContain(p2.id);
    expect((await draftOf(second)).turn).toBe(turn + 1);
  });

  maybe("a rejection (not enough points) leaves the offering available, the turn in place and the balance unchanged", async () => {
    const { first, turn } = await seats();
    const pick = await takeable(first, "single");
    const q = await quoteBet(f.leagueId, first, { offering: pick.id, stake: 40 });
    await pool.query(`INSERT INTO points_accounts (league_id, user_id, available, reserved) VALUES ($1,$2,5,0) ON CONFLICT (league_id, user_id) DO UPDATE SET available = 5`, [f.leagueId, first]);
    const before = { accounts: await accounts(), ledger: await ledgerRows() };
    await refused(() => placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn }), /25% of your available|enough available points/, 422);
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
    expect(await claims()).toEqual([]);
    expect((await offersFor(first)).map((o) => o.id)).toContain(pick.id);
    expect((await draftOf(first)).turn).toBe(turn);
  });

  maybe("an offering the participant may not take (their own opponent, an event exclusion) stays on the board for the others", async () => {
    const { first } = await seats();
    const mine = await offersFor(first);
    for (const o of mine.filter((x) => x.blocked)) {
      await refused(() => quoteBet(f.leagueId, first, { offering: o.id, stake: 20 }), /./, 422);
      expect((await offersFor(first)).map((x) => x.id)).toContain(o.id);
    }
    expect(await claims()).toEqual([]);
  });

  maybe("the same request sent four times is one selection and one pick", async () => {
    const { first, turn } = await seats();
    const pick = await takeable(first, "single");
    const q = await quoteBet(f.leagueId, first, { offering: pick.id, stake: 40 });
    const k = f.idem();
    const results = await Promise.all([1, 2, 3, 4].map(() => placeBet(f.leagueId, first, { token: q.token, key: k, turn })));
    expect(new Set(results.map((r) => r.bet.id)).size).toBe(1);
    expect(await claims()).toHaveLength(1);
    expect((await draftOf(first)).order.find((o) => o.user === first)!.picks).toBe(1);
    expect(Number((await accounts()).find((a) => a.user_id === first)!.reserved)).toBe(40);
  });
});

describe("a predetermined parlay counts as ONE selection and consumes no single offering", () => {
  maybe("claiming a parlay adds one claim and one pick, leaves every other offering on the board, and reserves one stake", async () => {
    const { first, second, turn } = await seats();
    const parlay = await takeable(first, "parlay");
    const before = (await offersFor(second)).map((o) => o.id);
    const placed = await select(first, parlay.id, 30, turn);
    expect(placed.bet.type).toBe("parlay");
    expect(placed.bet.legs).toHaveLength(2);
    expect(await claims()).toEqual([expect.objectContaining({ offering_key: parlay.id, market_key: null })]);
    expect((await draftOf(first)).order.find((o) => o.user === first)!.picks).toBe(1);
    expect((await offersFor(second)).map((o) => o.id)).toEqual(before.filter((id) => id !== parlay.id));
    expect(Number((await accounts()).find((a) => a.user_id === first)!.reserved)).toBe(30);
  });

  maybe("own-team rules apply to every leg of a parlay: a parlay with a leg against your own team is refused and stays on the board", async () => {
    for (const who of [f.users.a, f.users.b]) {
      for (const o of (await offersFor(who)).filter((x) => x.type === "parlay" && x.blocked)) await refused(() => quoteBet(f.leagueId, who, { offering: o.id, stake: 20 }), /./, 422);
    }
    expect(await claims()).toEqual([]);
  });
});

describe("exactly one valid selection claims an exclusive offering", () => {
  maybe("both GMs select the same offering at the same moment: one wins, the other is refused and debited nothing", async () => {
    const { first, second, turn } = await seats();
    const pick = await takeable(first, "single");
    const qa = await quoteBet(f.leagueId, first, { offering: pick.id, stake: 30 });
    const qb = await quoteBet(f.leagueId, second, { offering: pick.id, stake: 30 }).catch(() => null);
    const outcomes = await Promise.allSettled([
      placeBet(f.leagueId, first, { token: qa.token, key: f.idem(), turn }),
      qb ? placeBet(f.leagueId, second, { token: qb.token, key: f.idem(), turn }) : Promise.reject(new Error("blocked")), // no turn yet
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await claims()).toHaveLength(1);
    expect(Number((await accounts()).find((a) => a.user_id === second)?.reserved ?? 0)).toBe(0);
  });

  maybe("the turn passes, then the second GM acts on a quote for the offering that is already gone: refused, nothing debited, turn kept", async () => {
    const { first, second, turn } = await seats();
    const theirs = new Set((await offersFor(second)).filter((x) => !x.blocked).map((x) => x.id));
    const o = (await offersFor(first)).find((x) => !x.blocked && theirs.has(x.id))!; // one both of them may take
    expect(o).toBeTruthy();
    const qb = await quoteBet(f.leagueId, second, { offering: o.id, stake: 30 }).catch(() => null);
    await select(first, o.id, 30, turn);
    expect(qb).not.toBeNull();
    if (qb) {
      const before = { accounts: await accounts(), ledger: await ledgerRows(), claims: await claims() };
      await refused(() => placeBet(f.leagueId, second, { token: qb.token, key: f.idem(), turn: turn + 1 }), /already took/);
      expect(await accounts()).toEqual(before.accounts);
      expect(await ledgerRows()).toBe(before.ledger);
      expect(await claims()).toEqual(before.claims);
    }
    expect((await draftOf(second)).yourTurn).toBe(true);
  });

  maybe("the database itself holds the line: four concurrent claims on one offering, one row", async () => {
    await board(f.leagueId, f.users.a); // makes the draft
    const key = (await offersFor(f.users.a))[0]!.id;
    const win = (await pool.query<{ window_key: string }>(`SELECT window_key FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rows[0]!.window_key;
    const ins = (u: string, i: number) => pool.query(`INSERT INTO betting_claims (league_id, window_key, offering_key, market_key, user_id, bet_id) VALUES ($1,$2,$3,NULL,$4,$5) ON CONFLICT DO NOTHING`, [f.leagueId, win, key, u, `b${i}`]);
    const r = await Promise.all([ins(f.users.a, 1), ins(f.users.b, 2), ins(f.users.a, 3), ins(f.users.b, 4)]);
    expect(r.reduce((n, x) => n + (x.rowCount ?? 0), 0)).toBe(1);
  });
});

describe("passing, three picks each, completion", () => {
  maybe("a pass skips ALL the passer's remaining turns; the other GM then takes consecutive turns", async () => {
    const { first, second, turn } = await seats();
    await passDraftTurn(f.leagueId, first, { turn });
    let d = await draftOf(second);
    expect(d.order.find((o) => o.user === first)!.passed).toBe(true);
    expect(d.yourTurn).toBe(true);
    let t = d.turn;
    for (let i = 0; i < 3; i++) {
      const o = await takeable(second);
      await select(second, o.id, 10, t);
      t++;
      d = await draftOf(second);
      if (i < 2) expect(d.yourTurn).toBe(true); // still theirs: the passer is never waited for
    }
    d = await draftOf(second);
    expect(d.status).toBe("complete");
    expect(d.order.find((o) => o.user === first)!.picks).toBe(0);
  });

  maybe("passing versus selecting on one turn: exactly one happens", async () => {
    const { first, second, turn } = await seats();
    const pick = await takeable(first, "single");
    const q = await quoteBet(f.leagueId, first, { offering: pick.id, stake: 20 });
    const raced = await Promise.allSettled([placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn }), passDraftTurn(f.leagueId, first, { turn })]);
    expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await draftOf(second)).turn).toBe(turn + 1);
  });

  maybe("everyone passing completes the draft; nothing can be selected afterwards", async () => {
    const { first, second, turn } = await seats();
    const o = await takeable(first);
    const q = await quoteBet(f.leagueId, first, { offering: o.id, stake: 20 });
    await passDraftTurn(f.leagueId, first, { turn });
    await passDraftTurn(f.leagueId, second, { turn: turn + 1 });
    const d = await draftOf(first);
    expect(d.status).toBe("complete");
    expect(d.onTheClock).toBeNull();
    expect(d.closedBy).toBe("complete");
    await refused(() => placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn: d.turn }), /draft .* is over/);
    await refused(() => passDraftTurn(f.leagueId, first, { turn: d.turn }), /is over/);
  });

  maybe("three selections each and the draft is done; no one gets a fourth", async () => {
    const seat = await seats();
    let turn = seat.turn;
    for (const u of [seat.first, seat.second, seat.second, seat.first, seat.first, seat.second]) {
      const o = await takeable(u);
      await select(u, o.id, 10, turn);
      turn++;
    }
    const d = await draftOf(seat.first);
    expect(d.status).toBe("complete");
    expect(d.order.map((o) => o.picks)).toEqual([3, 3]);
    expect(await claims()).toHaveLength(6);
  });
});

describe("there is no clock: an unattended turn waits, however long", () => {
  maybe("a turn left for 30 days is still that GM's, and nothing is passed or bet for them", async () => {
    const { first, second, turn } = await seats();
    await pool.query(`UPDATE betting_drafts SET turn_started_at = now() - interval '30 days' WHERE league_id = $1`, [f.leagueId]);
    const d = await draftOf(second);
    expect(d.turn).toBe(turn);
    expect(d.onTheClock!.user).toBe(first);
    expect(d.order.every((o) => !o.passed && o.picks === 0)).toBe(true);
    expect(await claims()).toEqual([]);
    expect((await pool.query(`SELECT 1 FROM bets WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
  });
});

describe("ordinary advancement waits for the draft; the commissioner's explicit close-and-advance is the one way past", () => {
  const press = async () => {
    const st = (await readLeague(f.leagueId))!.state;
    return readyUp(f.leagueId, f.aGm, true, "preseason", { leagueId: f.leagueId, userId: f.users.a, teamCode: f.aTeam, gmId: f.aGm }, checkpointToken(st)!);
  };
  const version = async () => Number((await pool.query(`SELECT version FROM league_state WHERE league_id = $1`, [f.leagueId])).rows[0].version);
  const token = async () => checkpointToken((await readLeague(f.leagueId))!.state)!;

  maybe("while a GM is on the clock the press is refused (naming them) and changes nothing; once the draft is over it goes through", async () => {
    const { first, second, turn } = await seats();
    const v0 = await version();
    const err = (await press().then(() => null, (e) => e)) as { message: string; status: number } | null;
    expect(err?.status).toBe(409);
    expect(err?.message).toMatch(/betting draft .* isn't finished/);
    expect(await version()).toBe(v0);
    await passDraftTurn(f.leagueId, first, { turn });
    await passDraftTurn(f.leagueId, second, { turn: turn + 1 });
    expect((await press()).moved).toBe(true);
    expect((await pool.query(`SELECT status FROM betting_market_locks WHERE league_id = $1 AND lock_key LIKE '%:reg:w1'`, [f.leagueId])).rows[0].status).toBe("closed");
  });

  maybe("an absent GM CAN hold it (there is no timer); the commissioner's plain force-advance is refused too", async () => {
    await board(f.leagueId, f.users.a);
    await pool.query(`UPDATE betting_drafts SET turn_started_at = now() - interval '3 days' WHERE league_id = $1`, [f.leagueId]);
    await expect(press()).rejects.toThrow(/betting draft .* isn't finished/);
    await expect(forceAdvance(f.leagueId, f.users.a, "preseason", await token(), true)).rejects.toThrow(/betting draft .* isn't finished/);
  });

  maybe("the phase-timeout sweep does not move a league past an unfinished draft", async () => {
    await board(f.leagueId, f.users.a);
    await pool.query(`UPDATE league_state SET phase_ends_at = now() - interval '1 minute' WHERE league_id = $1`, [f.leagueId]);
    await sweep();
    expect((await readLeague(f.leagueId))!.state.stage).toBe("preseason");
    expect((await pool.query(`SELECT status FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rows[0].status).toBe("open");
  });

  maybe("close-and-advance: selections made stand, remaining turns are forfeited, nothing is auto-bet, the window closes", async () => {
    const { first, turn } = await seats();
    const pick = await takeable(first, "single");
    await select(first, pick.id, 40, turn);
    const accountsBefore = await accounts();
    await forceAdvance(f.leagueId, f.users.a, "preseason", await token(), true, true);
    const d = (await pool.query(`SELECT status, completed_by FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rows[0];
    expect(d).toMatchObject({ status: "complete", completed_by: "commissioner" });
    expect(await claims()).toHaveLength(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM bets WHERE league_id = $1`, [f.leagueId])).rows[0].n)).toBe(1);
    expect((await accounts()).map((a) => Number(a.reserved))).toEqual(accountsBefore.map((a) => Number(a.reserved)));
    expect((await pool.query(`SELECT status FROM betting_market_locks WHERE league_id = $1 AND lock_key LIKE '%:reg:w1'`, [f.leagueId])).rows[0].status).toBe("closed");
  });

  maybe("a selection racing the close-and-advance (repeated, from a cold start each time): accepted before the close or refused with nothing debited, never both, never a deadlock", async () => {
    let accepted = 0;
    for (let i = 0; i < 8; i++) {
      if (i > 0) await f.restore();
      const { first, turn } = await seats();
      const pick = await takeable(first, "single");
      const q = await quoteBet(f.leagueId, first, { offering: pick.id, stake: 40 });
      const tk = await token();
      const [placed, closed] = await Promise.allSettled([placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn }), forceAdvance(f.leagueId, f.users.a, "preseason", tk, true, true)]);
      expect(closed.status, String((closed as PromiseRejectedResult).reason)).toBe("fulfilled");
      const bets = Number((await pool.query(`SELECT count(*)::int AS n FROM bets WHERE league_id = $1`, [f.leagueId])).rows[0].n);
      expect(bets).toBe(placed.status === "fulfilled" ? 1 : 0);
      expect((await accounts()).reduce((n, a) => n + Number(a.reserved), 0)).toBe(placed.status === "fulfilled" ? 40 : 0);
      expect(await claims()).toHaveLength(bets);
      if (placed.status === "fulfilled") accepted++;
      else expect(String((placed as PromiseRejectedResult).reason?.message)).toMatch(/closing|closed|over|checkpoint/);
    }
    expect(accepted).toBeGreaterThanOrEqual(0);
  }, 300_000);

  maybe("nobody has opened the betting page: the press opens the draft that is due and waits for it, instead of playing the block without one", async () => {
    expect((await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
    await expect(press()).rejects.toThrow(/betting draft .* isn't finished/);
    const d = await draftOf(f.users.a);
    expect(d).toMatchObject({ status: "open", turn: 1 });
    expect((await f.raw()).stage).toBe("preseason");
  });

  maybe("the league's own switch is off: no draft is made, nothing is credited and nothing waits", async () => {
    await writeSideGames(pool, f.leagueId, { betting: false }, f.users.a);
    try {
      expect((await press()).moved).toBe(true);
      expect((await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
      expect(await ledgerRows()).toBe(0);
    } finally {
      await writeSideGames(pool, f.leagueId, { betting: true }, f.users.a);
    }
  });

  maybe("once the checkpoint closes the window the draft is over and a selection is refused with nothing debited", async () => {
    const { first, turn } = await seats();
    const pick = await takeable(first, "single");
    const q = await quoteBet(f.leagueId, first, { offering: pick.id, stake: 20 });
    const s = await f.raw();
    const c = await pool.connect();
    await c.query("BEGIN");
    await closeWindow(c, f.leagueId, `${s.season}:reg:w1`);
    await c.query("COMMIT");
    c.release();
    expect((await pool.query(`SELECT status, completed_by FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rows[0]).toMatchObject({ status: "complete", completed_by: "checkpoint" });
    expect(((await board(f.leagueId, first)) as unknown as { draft: unknown }).draft).toBeNull();
    const before = { accounts: await accounts(), ledger: await ledgerRows() };
    await expect(placeBet(f.leagueId, first, { token: q.token, key: f.idem(), turn })).rejects.toThrow();
    expect(await accounts()).toEqual(before.accounts);
    expect(await ledgerRows()).toBe(before.ledger);
  });
});

describe("the disclosed betting record that orders later windows", () => {
  maybe("only results EVERY human GM is allowed to know count: a bet nobody has watched does not, a past season's does", async () => {
    const s = await f.raw();
    await board(f.leagueId, f.users.a); // opens the wallet account the bets belong to
    const insert = (id: string, season: number, status: string, returned: number) =>
      pool.query(
        `INSERT INTO bets (id, league_id, user_id, season, bettor_team, bettor_gm, type, stake, odds_x100, total_return, capped, legs, affects, placement_key, status, returned)
         VALUES ($1,$2,$3,$4,$5,$6,'single',100,200,200,false,$7,'{}',$1,$8,$9)`,
        [id, f.leagueId, f.users.a, season, f.aTeam, f.aGm, JSON.stringify([{ kind: "moneyline", game: { week: 1, home: "DAL", away: "NYG" }, side: "home", oddsX100: 200, affects: ["DAL", "NYG"], text: "x" }]), status, returned],
      );
    await insert("rec-past", s.season - 1, "lost", 0);
    await insert("rec-now", s.season, "won", 200);
    const rec = await publicRecords(pool, f.leagueId, s, [f.users.a, f.users.b]);
    expect(rec.get(f.users.a)).toBe(-100); // the past season's loss counts; this season's win (nobody has revealed week 1) does not
    expect(rec.get(f.users.b)).toBe(0);
  });
});

describe("the seasonal allowance and the shared disclosure, through the real draft and checkpoint", () => {
  const avail = async (user: string) => Number((await pool.query(`SELECT available FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [f.leagueId, user])).rows[0].available);
  const W = (userId: string) => ({ leagueId: f.leagueId, userId });
  const tx = async <T>(fn: (c: import("pg").PoolClient) => Promise<T>): Promise<T> => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  };
  const nextWindow = () =>
    withLeague(f.leagueId, async ({ state }) => {
      state.stage = "regularSeason";
      state.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
      return { result: null, state, events: [] };
    });

  maybe("each window credits its installment once per participant (NFL: 60/60/60/60), keyed and idempotent, and repays recovery at 50%", async () => {
    setAllowanceForTest(true);
    try {
      await board(f.leagueId, f.users.a);
      await board(f.leagueId, f.users.b);
      await board(f.leagueId, f.users.a); // reading again credits nothing
      const start = (await import("../src/economy/config.js")).ECONOMY_CONFIG.startingBalance;
      expect(await avail(f.users.a)).toBe(start + 60);
      expect(await avail(f.users.b)).toBe(start + 60);
      const keys = (await pool.query(`SELECT idempotency_key FROM points_ledger WHERE league_id = $1 AND idempotency_key LIKE 'allowance:%'`, [f.leagueId])).rows;
      expect(keys).toHaveLength(2);
      // an obligation of 30 on A: window 2's 60 collects floor(60 * 0.5) = 30
      const a0 = await avail(f.users.a);
      await tx((c) => wallet.correct(c, W(f.users.a), { delta: -(a0 + 30), key: `owe-${f.idem()}`, rewardKey: "reward-x" }));
      await nextWindow();
      await board(f.leagueId, f.users.a);
      await board(f.leagueId, f.users.b);
      expect(await avail(f.users.b)).toBe(start + 120); // B's second installment, whole
      const a = await tx((c) => wallet.balanceOf(c, W(f.users.a)));
      expect(a).toMatchObject({ available: 30, recoveryDue: 0 }); // 60 granted, 30 collected
      const meta = (await pool.query(`SELECT meta FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key LIKE 'allowance:%i2:%'`, [f.leagueId, f.users.a])).rows[0].meta;
      expect(meta).toMatchObject({ as: "block_allowance", gross: 60, collected: 30 });
    } finally {
      setAllowanceForTest(null);
    }
  });

  maybe("the checkpoint that leaves a block discloses it to every GM, with nobody having watched", async () => {
    await board(f.leagueId, f.users.a); // opens the window's draft: this league is betting
    const before = await f.raw();
    const humans = before.gms.filter((g) => g.isHuman).map((g) => g.id);
    expect(humans.map((g) => revealedWeek(before, g, "REG"))).toEqual(humans.map(() => 0));
    await withLeague(f.leagueId, async ({ state }) => {
      simulateBlock(state, "REG", 1, 4);
      state.stage = "regularSeason";
      state.seasonSegments = { ends: [4, 9, 13, 18], index: 0 };
      return { result: null, state, events: [] };
    });
    const after = await f.raw();
    expect(humans.map((g) => revealedWeek(after, g, "REG"))).toEqual(humans.map(() => 4)); // week 4 for every human, watched or not
    expect(humans.every((g) => revealedWeek(after, g, "PRE") === 0)).toBe(true); // only the regular-season block
  });
});
