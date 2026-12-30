import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkpointToken } from "@/state/seasonSegments.ts";

import { advanceBook, startBookRunner, waitingOnViewers } from "../src/betting/book.js";
import { bookKey, publicCopy, replayWeek } from "../src/betting/bookSim.js";
import { BETTING_CONFIG } from "../src/betting/config.js";
import { setExclusivityForTest } from "../src/betting/draft.js";
import { bettingWait } from "../src/betting/gate.js";
import { board, placeBet, quoteBet } from "../src/betting/service.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { forceAdvance, playsSeasonBlock } from "../src/phases.js";
import { makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

/**
 * The simulating book on a real database: no draft until its replays are done, they are saved one by one, the prices and lines
 * come from them, nothing private reaches them, and a game whose rosters change is taken off the board.
 */
const book = BETTING_CONFIG.book as unknown as { replays: number; maxTierGap: number };
const was = { replays: book.replays, maxTierGap: book.maxTierGap, env: process.env.BETTING_BOOK };
let f: Fixture;

beforeAll(async () => {
  process.env.BETTING_BOOK = "sim";
  // a handful of replays gives coarse chances: enough to exercise the path, not to price anything
  book.replays = 4;
  book.maxTierGap = 0.5;
  f = await makeFixture("book", (db) => prepareDatabase(db));
  setExclusivityForTest(true);
});
afterAll(async () => {
  book.replays = was.replays;
  book.maxTierGap = was.maxTierGap;
  process.env.BETTING_BOOK = was.env;
  if (f.reachable) await f.teardown();
  await pool.end().catch(() => {});
});
/** the commissioner's advance, plain or with the skip */
async function press(skip: boolean): Promise<unknown> {
  const state = (await readLeague(f.leagueId))!.state;
  return forceAdvance(f.leagueId, f.users.a, state.stage, checkpointToken(state) ?? undefined, true, skip);
}
const maybe = (name: string, fn: () => Promise<void>, ms = 120_000) =>
  it(process.env.DATABASE_URL ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!f.reachable) return;
    await fn();
  }, ms);

interface Off { id: string; tier: number; odds: number; legs: { text: string }[]; blocked: string | null }
const view = async (user: string) => (await board(f.leagueId, user)) as unknown as { preparing: { done: number; total: number } | null; offerings: Off[]; draft: { turn: number; onTheClock: { user: string } | null } | null };
const rows = async () => (await pool.query<{ replays: number; scores: Record<string, number[]>; week: number }>(`SELECT replays, scores, week FROM betting_books WHERE league_id = $1`, [f.leagueId])).rows;

describe("the simulating book", () => {
  maybe("works the book out before everyone has watched, and serves nothing derived from it until they have", async () => {
    const original = (await readLeague(f.leagueId))!.state;
    const [home, away] = Object.keys(original.teams);
    const hurt = Object.values(original.players).find((p) => p.nfl_team === home && !p.injury_status)!.id;
    const set = (watched: number) =>
      withLeague(f.leagueId, async ({ state }) => {
        state.games = [{ id: "unwatched", season: state.season, week: 1, phase: "PRE", homeTeam: home!, awayTeam: away!, homeScore: 7, awayScore: 3, played: true }] as unknown as typeof state.games;
        state.players[hurt]!.injury_status = { status: "out", weeks_out_est: [6, 6], description: "knee" };
        state.reveal ??= { preseasonWeek: {}, regularWeek: {}, playoffRounds: {}, step: {} };
        for (const [i, g] of state.gms.filter((x) => x.isHuman && x.teamCode).entries()) state.reveal.preseasonWeek[g.id] = i === 0 ? watched : 1;
        return { result: null, state, events: [] };
      });
    // one GM has watched it, one has not: the replays run, all of them, and none of it shows
    await set(0);
    while (await advanceBook(f.leagueId));
    expect((await rows())[0]!.replays).toBe(4);
    for (const user of [f.users.a, f.users.b]) {
      const v = (await board(f.leagueId, user)) as unknown as { preparing: unknown; offerings: unknown[]; games: unknown[]; draft: unknown };
      expect(v.preparing).toEqual({ done: 0, total: 4, waiting: true });
      expect([v.offerings, v.games, v.draft]).toEqual([[], [], null]);
    }
    const game = Object.keys((await rows())[0]!.scores)[0]!;
    const [week, h, a] = game.split(":");
    await expect(quoteBet(f.leagueId, f.users.a, { legs: [{ kind: "moneyline", game: { week: Number(week), home: h!, away: a! }, side: "home" }], stake: 20 })).rejects.toThrow();
    const wait = await bettingWait(f.leagueId, playsSeasonBlock);
    expect(wait).toMatch(/still to watch the games already played/);
    expect(wait).not.toMatch(/replays|\d+ of \d+/);
    expect((await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
    // (opening the page may open a wallet with its starting balance; no window's allowance is paid)
    expect((await pool.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND kind = 'block_allowance'`, [f.leagueId])).rowCount).toBe(0);
    await set(1);
    expect(waitingOnViewers((await readLeague(f.leagueId))!.state)).toBe(false);
    await withLeague(f.leagueId, async ({ state }) => {
      state.games = original.games;
      state.reveal = original.reveal as typeof state.reveal;
      state.players[hurt]!.injury_status = null;
      return { result: null, state, events: [] };
    });
    await pool.query(`DELETE FROM betting_books WHERE league_id = $1`, [f.leagueId]);
  }, 240_000);

  maybe("a replay worked out early is the replay it would be at publish time, alone or with the week's other games", async () => {
    const s = (await readLeague(f.leagueId))!.state;
    const watched = structuredClone(s);
    watched.reveal = { preseasonWeek: {}, regularWeek: {}, playoffRounds: {}, step: {} };
    for (const g of watched.gms) watched.reveal.preseasonWeek[g.id] = 3;
    const key = bookKey(Buffer.alloc(32, 7), 0);
    const early = replayWeek(JSON.stringify(publicCopy(s)), 1, key);
    expect(replayWeek(JSON.stringify(publicCopy(watched)), 1, key)).toEqual(early);
    expect(replayWeek(JSON.stringify(publicCopy(s)), 1, key, [early[1]!.game])).toEqual([early[1]]);
  }, 240_000);

  maybe("opens no draft and credits nothing until its replays are done, saving each one", async () => {
    const before = await view(f.users.a);
    expect(before.preparing).toEqual({ done: 0, total: 4 });
    expect(before.offerings).toEqual([]);
    expect((await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
    expect(await advanceBook(f.leagueId)).toBe(true);
    expect((await rows())[0]!.replays).toBe(1);
    // the league waits, says for what and how far it is, and only the commissioner's skip would pass
    expect(await bettingWait(f.leagueId, playsSeasonBlock)).toMatch(/odds are being worked out \(1 of 4 replays\)/);
    await expect(press(false)).rejects.toThrow(/1 of 4 replays.*skip betting/);
    expect((await view(f.users.a)).preparing).toEqual({ done: 1, total: 4 });
    while (await advanceBook(f.leagueId));
    const [row] = await rows();
    expect(row!.replays).toBe(4);
    for (const flat of Object.values(row!.scores)) expect(flat).toHaveLength(8);
    expect(await advanceBook(f.leagueId)).toBe(false);
  }, 240_000);

  maybe("a roster change before the draft replays only that team's game; the rest keep their samples", async () => {
    const before = (await rows())[0]!.scores;
    const game = Object.keys(before)[0]!;
    const team = game.split(":")[1]!;
    await withLeague(f.leagueId, async ({ state }) => {
      const p = Object.values(state.players).find((x) => x.nfl_team === team && !x.free_agent)!;
      p.overall = Math.max(1, p.overall - 1);
      return { result: null, state, events: [] };
    });
    expect(await advanceBook(f.leagueId)).toBe(true);
    const mid = (await rows())[0]!.scores;
    expect(mid[game]).toHaveLength(2);
    for (const other of Object.keys(before).filter((g) => g !== game)) expect(mid[other]).toEqual(before[other]);
    while (await advanceBook(f.leagueId));
    const after = (await rows())[0]!.scores;
    expect(after[game]).toHaveLength(8);
    for (const other of Object.keys(before).filter((g) => g !== game)) expect(after[other]).toEqual(before[other]);
  }, 240_000);

  maybe("the runner says when it made a replay and when no book has any left", async () => {
    const heard: string[] = [];
    await pool.query(`DELETE FROM betting_books WHERE league_id = $1`, [f.leagueId]);
    const stop = startBookRunner(async (id) => id === f.leagueId, 20, (state) => heard.push(state));
    for (let i = 0; i < 600 && !heard.includes("none"); i++) await new Promise((r) => setTimeout(r, 100));
    stop();
    // the replay that finishes the book says "none" itself: there is nothing left to stay awake for
    expect(heard.slice(0, 4)).toEqual(["replayed", "replayed", "replayed", "none"]);
  }, 240_000);

  maybe("then puts up a board priced from them and takes a bet at the listed line", async () => {
    const v = await view(f.users.a);
    expect(v.preparing).toBeNull();
    expect(v.offerings).toHaveLength(6);
    const user = v.draft!.onTheClock!.user;
    const pick = (await view(user)).offerings.find((o) => !o.blocked)!;
    const quote = await quoteBet(f.leagueId, user, { offering: pick.id, stake: 20 });
    const [row] = await rows();
    for (const leg of quote.legs) if (leg.kind !== "moneyline") expect(Math.abs(leg.line! % 1)).toBe(0.5);
    expect(row!.week).toBeGreaterThan(0);
    // the draft is open: the league waits for whoever is on the clock
    expect(await bettingWait(f.leagueId, playsSeasonBlock)).toMatch(/is on the clock/);
    await expect(press(false)).rejects.toThrow(/is on the clock/);
    const placed = await placeBet(f.leagueId, user, { token: quote.token, key: f.idem(), turn: v.draft!.turn });
    expect(placed.replay).toBe(false);
  });

  maybe("never carries a plan or a depth chart into a replay, and leaves the league document alone", async () => {
    const s = (await readLeague(f.leagueId))!.state;
    const team = s.gms.find((g) => g.isHuman && g.teamCode)!.teamCode!;
    s.gamePlans = { [team]: { marker: "private" } } as unknown as NonNullable<typeof s.gamePlans>;
    s.depthChart = { [team]: { QB: ["someone"] } } as unknown as typeof s.depthChart;
    const copy = publicCopy(s);
    expect(copy.gamePlans).toBeUndefined();
    expect(copy.depthChart).toEqual({});
    expect(s.gamePlans).toBeDefined();
  });

  maybe("takes a game off the board when one of its rosters changes after the lines were set", async () => {
    const user = (await view(f.users.a)).draft!.onTheClock!.user;
    const open = (await view(user)).offerings;
    expect(open.length).toBeGreaterThan(0);
    await withLeague(f.leagueId, async ({ state }) => {
      for (const p of Object.values(state.players)) if (p.nfl_team && !p.free_agent) p.overall = Math.max(1, p.overall - 1);
      return { result: null, state, events: [] };
    });
    expect((await view(user)).offerings).toEqual([]);
    await expect(quoteBet(f.leagueId, user, { offering: open[0]!.id, stake: 20 })).rejects.toThrow(/suspended/);
    // the frozen board keeps its lines: nothing is replayed over them
    expect(await advanceBook(f.leagueId)).toBe(false);
    expect((await rows())[0]!.replays).toBe(4);
  });

  maybe("the commissioner's skip passes an unfinished book: the block is played, with no draft and no allowance", async () => {
    await f.restore();
    await pool.query(`DELETE FROM betting_books WHERE league_id = $1`, [f.leagueId]);
    await expect(press(false)).rejects.toThrow(/being worked out \(0 of 4 replays\)/);
    await press(true);
    const s = (await readLeague(f.leagueId))!.state;
    expect(s.games.some((g) => g.phase === "REG" && g.played)).toBe(true);
    expect((await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM points_ledger WHERE league_id = $1`, [f.leagueId])).rowCount).toBe(0);
  }, 240_000);
});
