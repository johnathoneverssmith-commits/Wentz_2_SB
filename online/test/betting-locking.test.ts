import { spawn } from "node:child_process";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { closeWindow } from "../src/betting/close.js";
import { assertNoDependentOpenBets, board, quoteBet, recordEventPurchaseExclusion } from "../src/betting/service.js";
import { placeTurn } from "./helpers/betting-turn.js";
import { futuresLockKey } from "../src/betting/windows.js";
import { onLeagueCommit, pool, withLeague } from "../src/db.js";
import { makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

/**
 * The locking contract for points betting, on a real PostgreSQL (two real server PROCESSES where it matters):
 *   placement:  window FOR SHARE NOWAIT -> wallet FOR UPDATE -> committed exclusions -> insert, and NEVER the league row lock;
 *   advance:    league row lock -> window UPDATE (holds it to commit) -> simulation.
 * Every rejection leaves the wallet, the ledger and the bets exactly as they were.
 */
let f: Fixture;
const game = (s: LeagueState, week: number, avoid: string[]) => s.schedule.find((g) => g.phase === "REG" && g.week === week && !avoid.includes(g.homeTeam) && !avoid.includes(g.awayTeam))!;
const key = (g: { week: number; homeTeam: string; awayTeam: string }) => `${g.week}:${g.homeTeam}:${g.awayTeam}`;

beforeAll(async () => {
  f = await makeFixture("lock", (db) => prepareDatabase(db));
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

const child = (env: Record<string, string>) =>
  new Promise<{ ok: boolean; status?: number; message?: string; ms: number }[]>((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", "test/helpers/betting-child.ts"], { cwd: new URL("..", import.meta.url).pathname, env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json", NODE_ENV: "test", LEAGUE: f.leagueId, ...env } });
    let out = "";
    p.stdout.on("data", (d: Buffer) => (out += d));
    p.stderr.on("data", (d: Buffer) => (out += d));
    p.on("close", () => {
      const m = /RESULT (.*)/.exec(out);
      if (!m) reject(new Error(`child printed no result: ${out.slice(-600)}`));
      else resolve(JSON.parse(m[1]!));
    });
  });

describe("placement never takes the league row lock, and never waits through a simulation", () => {
  maybe("a placement completes while another connection holds the league row for seconds (a long advancement)", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam]);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE`, [f.leagueId]);
      const t = Date.now();
      const { placed } = await f.bet(f.users.a, [{ kind: "moneyline", game: key(g), side: "home" }], 30);
      const b = await board(f.leagueId, f.users.b);
      const took = Date.now() - t;
      expect(placed.bet.status).toBe("open");
      expect(b.season).toBe(s.season);
      expect(took).toBeLessThan(2500); // would be the whole hold (6 s here) if it queued on the league row
      // 'the lock was held' is the premise, not an assumption
      const probe = await pool.connect();
      try {
        await probe.query("BEGIN");
        await probe.query(`SET LOCAL lock_timeout = '200ms'`);
        await expect(probe.query(`SELECT 1 FROM league_state WHERE league_id = $1 FOR UPDATE`, [f.leagueId])).rejects.toThrow(/lock timeout/);
      } finally {
        await probe.query("ROLLBACK");
        probe.release();
      }
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });

  maybe("a window being closed is refused at once (409, nothing debited), not queued behind the simulation; once committed it stays refused", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam]);
    const legs = [{ kind: "moneyline", game: key(g), side: "home" }];
    await f.bet(f.users.a, legs, 20); // makes the accounts and the window row exist
    const q = await quoteBet(f.leagueId, f.users.a, { legs, stake: 20 });
    const before = (await f.snapshot(f.users.a))!;
    const closer = await pool.connect();
    try {
      await closer.query("BEGIN");
      await closeWindow(closer, f.leagueId, `${s.season}:reg:w1`); // what the advancement does, and holds until it commits
      const t = Date.now();
      let err: { status?: number; message?: string } = {};
      await placeTurn(f.leagueId, f.users.a, { token: q.token, key: f.idem() }).catch((e) => (err = e));
      const took = Date.now() - t;
      expect(err.status).toBe(409);
      expect(err.message).toMatch(/closing|closed/i);
      expect(took).toBeLessThan(2500);
      expect(await f.snapshot(f.users.a)).toEqual(before);
      // a read still answers while it is held
      expect((await board(f.leagueId, f.users.b)).season).toBe(s.season);
    } finally {
      await closer.query("COMMIT");
      closer.release();
    }
    const q2 = await quoteBet(f.leagueId, f.users.a, { legs, stake: 20 }).catch((e) => e);
    expect(String(q2.message ?? "")).toMatch(/closed/i);
    expect(await f.snapshot(f.users.a)).toEqual(before);
  });

  maybe("the advancement waits only for a placement that already holds the window, and the placement then stands", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam]);
    const legs = [{ kind: "moneyline", game: key(g), side: "home" }];
    await f.bet(f.users.a, legs, 20);
    // an open placement transaction holds the window FOR SHARE for 1.2 s
    const placer = await pool.connect();
    await placer.query("BEGIN");
    await placer.query(`SELECT status FROM betting_market_locks WHERE league_id = $1 AND lock_key = $2 FOR SHARE`, [f.leagueId, `${s.season}:reg:w1`]);
    const closing = pool.connect().then(async (c) => {
      const t = Date.now();
      await c.query("BEGIN");
      await closeWindow(c, f.leagueId, `${s.season}:reg:w1`);
      const waited = Date.now() - t;
      await c.query("COMMIT");
      c.release();
      return waited;
    });
    await new Promise((r) => setTimeout(r, 1200));
    await placer.query("COMMIT");
    placer.release();
    const waited = await closing;
    expect(waited).toBeGreaterThanOrEqual(1000);
    expect(waited).toBeLessThan(5000);
    expect((await pool.query(`SELECT status FROM betting_market_locks WHERE league_id=$1 AND lock_key=$2`, [f.leagueId, `${s.season}:reg:w1`])).rows[0].status).toBe("closed");
  });

  maybe("a quote, a placement and a board read fire no league-commit event and leave the league row (version, document) untouched", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam]);
    const before = (await pool.query(`SELECT version, updated_at, md5(state::text) AS h FROM league_state WHERE league_id=$1`, [f.leagueId])).rows[0];
    let commits = 0;
    const off = onLeagueCommit(() => void commits++);
    try {
      await f.bet(f.users.a, [{ kind: "moneyline", game: key(g), side: "home" }], 25);
      await f.bet(f.users.b, [{ kind: "total", game: key(g), side: "over" }], 25);
      await board(f.leagueId, f.users.a);
    } finally {
      off();
    }
    const after = (await pool.query(`SELECT version, updated_at, md5(state::text) AS h FROM league_state WHERE league_id=$1`, [f.leagueId])).rows[0];
    expect(commits).toBe(0);
    expect(after).toEqual(before);
  });

  maybe("a block that runs on the spot (outside the server's deferred mode) closes its market too, exactly as a deferred one does", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "moneyline", game: key(g), side: "home" }];
    await f.bet(f.users.a, legs, 20);
    const { deferBlockJobs, runOrDefer } = await import("../src/blockJobs.js");
    deferBlockJobs(false);
    try {
      await withLeague(f.leagueId, async ({ state }) => {
        state.stage = "regularSeason";
        runOrDefer(state, { kind: "block", phase: "REG", from: 1, to: 2 }); // simulated here, inline
        return { result: null, state, events: [] };
      });
    } finally {
      deferBlockJobs(false); // the test default
    }
    expect((await pool.query(`SELECT status FROM betting_market_locks WHERE league_id=$1 AND lock_key=$2`, [f.leagueId, `${s.season}:reg:w1`])).rows[0].status).toBe("closed");
    const before = await f.snapshot(f.users.a);
    expect(await board(f.leagueId, f.users.a).then((v) => v.games.some((x) => x.game === key(g)))).toBe(false);
    expect(before!.bets).toBe(1);
  });

  it.skipIf(!process.env.DATABASE_URL)("with #155's preparation present: a placement leaves every prepared entry, its version and the debounce untouched (skipped where the module is absent)", async () => {
    if (!f.reachable) return;
    const prep = (await import(/* @vite-ignore */ ["..", "src", "prepare.js"].join("/")).catch(() => null)) as null | { prepareStats: () => { entries: string[]; versions: Record<string, string>; queued: string[]; running: string | null } };
    if (!prep?.prepareStats) return; // this tree has no preparation; the check runs in the integration tree
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam]);
    const before = JSON.stringify(prep.prepareStats());
    await f.bet(f.users.a, [{ kind: "moneyline", game: key(g), side: "home" }], 25);
    await board(f.leagueId, f.users.a);
    expect(JSON.stringify(prep.prepareStats())).toBe(before);
  });
});

describe("two server processes", () => {
  maybe("two processes spending one wallet cannot overspend or break the exposure cap; every accepted point is on the ledger", async () => {
    const s = await f.raw();
    const g1 = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "total", game: key(g1), side: "over" }];
    await f.bet(f.users.b, legs, 10); // creates B's account; B is the contested wallet
    const startAt = Date.now() + 4000;
    const mine = (async () => {
      await new Promise((r) => setTimeout(r, Math.max(0, startAt - Date.now())));
      const out: { ok: boolean }[] = [];
      for (let i = 0; i < 6; i++) out.push(await f.bet(f.users.b, legs, 40).then(() => ({ ok: true }), () => ({ ok: false })));
      return out;
    })();
    const theirs = child({ BET_USER: f.users.b, LEGS: JSON.stringify(legs), STAKE: "40", COUNT: "6", START_AT: String(startAt) });
    const [a, b] = await Promise.all([mine, theirs]);
    const accepted = a.filter((x) => x.ok).length + b.filter((x) => x.ok).length;
    const acct = (await pool.query(`SELECT available, reserved FROM points_accounts WHERE league_id=$1 AND user_id=$2`, [f.leagueId, f.users.b])).rows[0];
    const open = (await pool.query(`SELECT COALESCE(SUM(stake),0) AS s, count(*)::int AS n FROM bets WHERE league_id=$1 AND user_id=$2 AND status='open'`, [f.leagueId, f.users.b])).rows[0];
    expect(Number(acct.reserved)).toBe(Number(open.s));
    expect(Number(acct.reserved)).toBeLessThanOrEqual(250);
    expect(Number(acct.available) + Number(acct.reserved)).toBe(600); // nothing created or lost
    expect(open.n).toBe(accepted + 1);
    // 250 / 40: no more than six 40-point bets plus the 10 fit; both processes were refused the rest
    expect(accepted).toBeLessThanOrEqual(6);
    expect(accepted).toBeGreaterThanOrEqual(5);
    const ledger = (await pool.query(`SELECT COALESCE(SUM(available_delta),0) AS a, COALESCE(SUM(reserved_delta),0) AS r FROM points_ledger WHERE league_id=$1 AND user_id=$2`, [f.leagueId, f.users.b])).rows[0];
    expect([Number(ledger.a), Number(ledger.r)]).toEqual([Number(acct.available), Number(acct.reserved)]);
  }, 90_000);

  maybe("a placement in another process racing the advancement's window close ends one of two ways, never in between", async () => {
    const s = await f.raw();
    const g1 = game(s, 1, [f.aTeam, f.bTeam]);
    const legs = [{ kind: "total", game: key(g1), side: "under" }];
    await f.bet(f.users.b, legs, 10);
    const startAt = Date.now() + 4000;
    const theirs = child({ BET_USER: f.users.b, LEGS: JSON.stringify(legs), STAKE: "10", COUNT: "10", START_AT: String(startAt) });
    await new Promise((r) => setTimeout(r, Math.max(0, startAt + 150 - Date.now())));
    const closeAt = Date.now();
    const closer = await pool.connect();
    await closer.query("BEGIN");
    await closeWindow(closer, f.leagueId, `${s.season}:reg:w1`);
    await new Promise((r) => setTimeout(r, 800)); // the 'simulation'
    await closer.query("COMMIT");
    closer.release();
    const results = await theirs;
    const closedAt = (await pool.query(`SELECT locked_at FROM betting_market_locks WHERE league_id=$1 AND lock_key=$2`, [f.leagueId, `${s.season}:reg:w1`])).rows[0].locked_at as Date;
    const placed = (await pool.query(`SELECT placed_at FROM bets WHERE league_id=$1 AND user_id=$2 ORDER BY placed_at`, [f.leagueId, f.users.b])).rows;
    // every bet that exists was committed before the window closed; none after
    for (const r of placed) expect(new Date(r.placed_at).getTime()).toBeLessThanOrEqual(closedAt.getTime() + 5);
    const accepted = results.filter((r) => r.ok).length;
    expect(placed.length).toBe(accepted + 1);
    expect(results.some((r) => !r.ok)).toBe(true); // the close landed in the middle of the run
    for (const r of results.filter((x) => !x.ok)) expect(r.message).toMatch(/clos/i);
    // refused ones debited nothing: the wallet is exactly the accepted stakes
    const acct = (await pool.query(`SELECT available, reserved FROM points_accounts WHERE league_id=$1 AND user_id=$2`, [f.leagueId, f.users.b])).rows[0];
    expect(Number(acct.reserved)).toBe(10 * (accepted + 1));
    void closeAt;
  }, 90_000);
});

describe("a bet and an event purchase on the same team: both orders, exactly one wins, nothing silently cancelled", () => {
  const purchase = (userId: string, team: string, against: string) =>
    withLeague(f.leagueId, async ({ state }, client) => {
      await assertNoDependentOpenBets(client, f.leagueId, userId, [team, against], state.season);
      await recordEventPurchaseExclusion(client, { leagueId: f.leagueId, season: state.season, userId, teams: [{ team, relation: "for" }, { team: against, relation: "against" }], sourceRef: `race:${Math.random()}` });
      return { result: "bought", state, events: [] };
    }).then(() => "bought", (e: { message: string }) => `refused: ${e.message}`);

  maybe("simultaneous, repeated: the outcome is always one of the two consistent ones", async () => {
    const s = await f.raw();
    // a bet on the opponent's moneyline AND a purchase naming the same opponent
    const g = game(s, 1, [f.aTeam]);
    const other = g.homeTeam;
    for (let round = 0; round < 8; round++) {
      await f.restore();
      await f.bet(f.users.a, [{ kind: "total", game: key(game(s, 2, [f.aTeam, other])), side: "over" }], 10); // account exists
      const [betOutcome, buyOutcome] = await Promise.all([
        f.bet(f.users.a, [{ kind: "moneyline", game: key(g), side: g.homeTeam === other ? "home" : "away" }], 20).then(() => "placed", (e: { message: string }) => `refused: ${e.message}`),
        purchase(f.users.a, f.aTeam, other),
      ]);
      const open = (await pool.query(`SELECT count(*)::int AS n FROM bets WHERE league_id=$1 AND user_id=$2 AND status='open' AND $3 = ANY(affects)`, [f.leagueId, f.users.a, other])).rows[0].n;
      const excl = (await pool.query(`SELECT count(*)::int AS n FROM betting_team_exclusions WHERE league_id=$1 AND user_id=$2 AND team_code=$3`, [f.leagueId, f.users.a, other])).rows[0].n;
      // never both (a wager and a purchase on the same team), never neither: the loser says why, in words
      expect(open > 0 && excl > 0).toBe(false);
      expect(open > 0 || excl > 0).toBe(true);
      if (betOutcome === "placed") expect(buyOutcome).toMatch(/^refused: .*open bet/);
      else expect(buyOutcome).toBe("bought");
      void betOutcome;
    }
  });
});

describe("every rejection leaves the wallet, the ledger and the bets exactly as they were", () => {
  maybe("a table of refusals", async () => {
    const s = await f.raw();
    const g = game(s, 1, [f.aTeam, f.bTeam]);
    const own = [...s.schedule].find((x) => x.phase === "REG" && x.week === 1 && (x.homeTeam === f.aTeam || x.awayTeam === f.aTeam))!;
    const mlHome = { kind: "moneyline", game: key(g), side: "home" };
    await f.bet(f.users.a, [mlHome], 40);
    const good = await quoteBet(f.leagueId, f.users.a, { legs: [mlHome], stake: 40 });
    const snap0 = (await f.snapshot(f.users.a))!;
    const tryIt = async (name: string, run: () => Promise<unknown>) => {
      const err = await run().then(() => null, (e: Error) => e);
      expect(err, `${name} should have been refused`).not.toBeNull();
      expect(await f.snapshot(f.users.a), name).toEqual(snap0);
    };
    await tryIt("a stake below the minimum", () => quoteBet(f.leagueId, f.users.a, { legs: [mlHome], stake: 5 }));
    await tryIt("a stake above the maximum", () => f.bet(f.users.a, [mlHome], 5000));
    await tryIt("a parlay over its own stake cap", () => f.bet(f.users.a, [mlHome, { kind: "total", game: key(game(s, 2, [f.aTeam, f.bTeam])), side: "over" }], 90));
    await tryIt("betting against your own team", () => f.bet(f.users.a, [{ kind: "moneyline", game: key(own), side: own.homeTeam === f.aTeam ? "away" : "home" }], 20));
    await tryIt("a spread on your own game", () => f.bet(f.users.a, [{ kind: "spread", game: key(own), side: own.homeTeam === f.aTeam ? "home" : "away" }], 20));
    await tryIt("a forged token", () => placeTurn(f.leagueId, f.users.a, { token: good.token + "x", key: f.idem() }));
    await tryIt("someone else's token", () => placeTurn(f.leagueId, f.users.b, { token: good.token, key: f.idem() }));
    await tryIt("no key", () => placeTurn(f.leagueId, f.users.a, { token: good.token }));
    await tryIt("a game that is not on the board", () => f.bet(f.users.a, [{ kind: "moneyline", game: "99:AAA:BBB", side: "home" }], 20));
    // exposure: 250 cap with 40 open -> a 100 + 100 + 100 would break it
    await f.bet(f.users.a, [{ kind: "total", game: key(game(s, 3, [f.aTeam, f.bTeam])), side: "over" }], 100);
    await f.bet(f.users.a, [{ kind: "total", game: key(game(s, 4, [f.aTeam, f.bTeam])), side: "over" }], 100);
    const snapFull = (await f.snapshot(f.users.a))!;
    const err = await f.bet(f.users.a, [{ kind: "total", game: key(game(s, 4, [f.aTeam, f.bTeam, game(s, 4, [f.aTeam]).homeTeam])), side: "under" }], 30).catch((e: Error) => e);
    expect(String((err as Error).message ?? err)).toMatch(/at risk at once|available points/);
    expect(await f.snapshot(f.users.a)).toEqual(snapFull);
    // a closed window
    await closeWindowAndKeep(s.season);
    await tryIt2(snapFull, "a closed market", () => quoteBet(f.leagueId, f.users.a, { legs: [mlHome], stake: 20 }));
    await tryIt2(snapFull, "a placement on a closed market", () => placeTurn(f.leagueId, f.users.a, { token: good.token, key: f.idem() }));
    // a paused league
    await f.mutate((st) => void (st.pause = { by: "test", at: new Date().toISOString() } as never));
    await tryIt2(snapFull, "a paused league", () => placeTurn(f.leagueId, f.users.a, { token: good.token, key: f.idem() }));
  });
  const closeWindowAndKeep = async (season: number) => {
    const c = await pool.connect();
    await c.query("BEGIN");
    await closeWindow(c, f.leagueId, `${season}:reg:w1`);
    await c.query(`COMMIT`);
    c.release();
  };
  const tryIt2 = async (want: Awaited<ReturnType<Fixture["snapshot"]>>, name: string, run: () => Promise<unknown>) => {
    const err = await run().then(() => null, (e: Error) => e);
    expect(err, `${name} should have been refused`).not.toBeNull();
    expect(await f.snapshot(f.users.a), name).toEqual(want);
  };
  maybe("a futures market closed at the first block stays closed for its own key", async () => {
    const s = await f.raw();
    const c = await pool.connect();
    await c.query("BEGIN");
    await closeWindow(c, f.leagueId, futuresLockKey(s.season));
    await c.query("COMMIT");
    c.release();
    const err = await f.bet(f.users.a, [{ kind: "champion", team: f.aTeam }], 20).catch((e: Error) => e);
    expect(String((err as Error).message)).toMatch(/futures|closed/i);
    expect(await f.snapshot(f.users.a)).toBeNull(); // not even an account was opened by the refusal
  });
});
