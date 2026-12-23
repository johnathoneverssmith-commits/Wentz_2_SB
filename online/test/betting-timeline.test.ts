import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { seasonShape } from "@/state/leagueFormat.ts";
import { formHumansOnlyLeague } from "@/state/leagueFormat.ts";
import { revealedWeek } from "@/state/reveal.ts";
import { emptyReveal } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import { segmentEndsFor } from "@/state/seasonSegments.ts";

import { windowOf } from "../src/betting/windows.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { advanceStage } from "../src/phases.js";
import { makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

/**
 * THE CHECKPOINT TIMELINE, through the real stage transitions (`advanceStage` under `withLeague`, which is the one place every
 * commissioner press, sweep and delegated advance ends up), for the NFL and humans-only leagues of 4, 6, 8 and 10 teams.
 * For each block of weeks: a pair of opposite bets on a game of it is placed while its window is open; the test then records the
 * checkpoint at which the pair settled, which window was open at that moment, whether the block's results were disclosed to
 * both GMs (neither ever watched anything), and whether the proceeds could be staked at once and could not before. Real engine,
 * native PostgreSQL, synthetic accounts.
 */
const FORMATS: { name: string; teams: number | null }[] = [
  { name: "NFL", teams: null },
  { name: "humans-only 4 teams", teams: 4 },
  { name: "humans-only 6 teams", teams: 6 },
  { name: "humans-only 8 teams", teams: 8 },
  { name: "humans-only 10 teams", teams: 10 },
];

interface Step { stage: string; idx: number | null; win: [number, number] | null; settledBlocks: number[] }

afterAll(async () => {
  await pool.end().catch(() => {});
});

describe.each(FORMATS)("funds timeline on real transitions: $name", ({ teams }) => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeFixture(`tl${teams ?? "nfl"}`, (db) => prepareDatabase(db));
    if (!f.reachable) return;
    if (teams !== null) {
      await f.mutate((s) => {
        s.config = { ...s.config, leagueFormat: "humansOnly", humanGmCount: teams };
        formHumansOnlyLeague(s);
        fillRosterGaps(s);
        s.stage = "preseason";
        s.reveal = emptyReveal();
        s.games = [];
      });
    }
  }, 120_000);
  afterAll(async () => {
    if (f?.reachable) await f.teardown();
  });

  it(`settles each block at the checkpoint leaving it, discloses it to everyone, and spends it at once${teams === null ? "" : ""}`, async () => {
    if (!f.reachable) return;
    const s0 = await f.raw();
    const shape = seasonShape(s0);
    const ends = segmentEndsFor(shape) ?? [shape.deadlineWeek, shape.regularSeasonWeeks];
    const segmented = segmentEndsFor(shape) !== null;
    expect(segmented).toBe(teams === null || teams === 4 || teams === 10);
    const game = (s: LeagueState, week: number) => s.schedule.find((g) => g.phase === "REG" && g.week === week && g.homeTeam !== f.aTeam && g.awayTeam !== f.aTeam)!;
    const key = (g: { week: number; homeTeam: string; awayTeam: string }) => `${g.week}:${g.homeTeam}:${g.awayTeam}`;
    const aBets = async () => (await pool.query<{ id: string; status: string; wk: string }>(`SELECT id, status, legs->0->'game'->>'week' AS wk FROM bets WHERE league_id=$1 AND user_id=$2 ORDER BY placed_at`, [f.leagueId, f.users.a])).rows;

    const pairOf = new Map<number, string[]>(); // block (1-based) -> bet ids
    const settledAt = new Map<number, Step>();
    const gmB = (await f.raw()).gms.find((g) => g.teamCode === f.bTeam)!.id;
    const blockOfWeek = (w: number) => ends.findIndex((e) => w <= e) + 1;
    const firstSettleOfBlock = new Map<number, number>();
    let spentProceeds = 0;

    for (let i = 0; i < 24; i++) {
      const s = (await readLeague(f.leagueId))!.state;
      const win = windowOf(s);
      // one pair per window, placed the first time it is seen open
      if (win && !pairOf.has(blockOfWeek(win.firstWeek))) {
        await pool.query(`UPDATE points_accounts SET available = 600 WHERE league_id = $1 AND user_id = $2`, [f.leagueId, f.users.a]); // (test top-up: the wallet was held low to prove spendability)
        const g = game(s, win.firstWeek);
        const over = await f.bet(f.users.a, [{ kind: "total", game: key(g), side: "over" }], 20);
        const under = await f.bet(f.users.a, [{ kind: "total", game: key(g), side: "under" }], 20);
        pairOf.set(blockOfWeek(win.firstWeek), [over.placed.bet.id, under.placed.bet.id]);
      }
      // whatever is unsettled, the wallet is held at 11 so a stake of 10 can only be paid for by proceeds that have arrived
      const open = (await aBets()).filter((b) => b.status === "open").length;
      let refusedBefore: boolean | null = null;
      if (win && open > 0) {
        await pool.query(`UPDATE points_accounts SET available = 11 WHERE league_id = $1 AND user_id = $2`, [f.leagueId, f.users.a]);
        refusedBefore = await f.bet(f.users.a, [{ kind: "total", game: key(game(s, win.firstWeek)), side: "over" }], 10).then(() => false, () => true);
        expect(refusedBefore, `step ${i}: with only 11 points no stake of 10 can be placed`).toBe(true);
      }
      const before = new Set((await aBets()).filter((b) => b.status !== "open").map((b) => b.id));
      const r = await withLeague(f.leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] }));
      const after = (await readLeague(f.leagueId))!.state;
      const nowWin = windowOf(after);
      const settledNow = (await aBets()).filter((b) => b.status !== "open" && !before.has(b.id)).map((b) => b.id);
      for (const [k, ids] of pairOf) {
        if (!settledAt.has(k) && ids.every((id) => settledNow.includes(id) || before.has(id))) {
          settledAt.set(k, { stage: after.stage, idx: after.seasonSegments?.index ?? null, win: nowWin ? [nowWin.firstWeek, nowWin.lastWeek] : null, settledBlocks: [k] });
          firstSettleOfBlock.set(k, i);
          // disclosure: both GMs have the whole block's results without watching anything
          const gmA = after.gms.find((g) => g.teamCode === f.aTeam)!.id;
          expect(revealedWeek(after, gmA, "REG"), `block ${k} is disclosed to A`).toBeGreaterThanOrEqual(ends[k - 1]!);
          expect(revealedWeek(after, gmB, "REG"), `block ${k} is disclosed to B`).toBeGreaterThanOrEqual(ends[k - 1]!);
          // spendability: when a window is open at this checkpoint, a stake the 5 points could not cover is now accepted
          if (nowWin && refusedBefore) {
            const g2 = game(after, nowWin.firstWeek);
            await f.bet(f.users.a, [{ kind: "total", game: key(g2), side: "over" }], 10);
            spentProceeds++;
          }
        }
      }
      if (after.stage === "playoffs" && !r.result.moved) break;
      if (after.stage === "playoffs") {
        // the playoffs are entered: block done; one more advance would play a round
        break;
      }
    }

    // THE TIMELINE: the checkpoint that leaves each block settles it
    const at = (k: number) => settledAt.get(k)!;
    for (let k = 1; k <= ends.length; k++) expect(settledAt.has(k), `block ${k} was settled`).toBe(true);
    if (segmented) {
      expect(at(1)).toMatchObject({ stage: "regularSeason", idx: 1, win: [ends[1]! + 1, ends[2]!] }); // the advance that starts block 2: window 3 is open and funded by block 1
      expect(at(2)).toMatchObject({ stage: "tradeDeadline", idx: 1, win: [ends[1]! + 1, ends[2]!] }); // entering the deadline stage: no block simulated; window 3 still open
      expect(at(3)).toMatchObject({ stage: "regularSeason", idx: 3, win: null }); // the advance that starts block 4 closes window 4: next season
      expect(at(4)).toMatchObject({ stage: "playoffs", win: null });
    } else {
      expect(at(1)).toMatchObject({ stage: "tradeDeadline", win: [shape.deadlineWeek + 1, shape.regularSeasonWeeks] }); // window 2 is open and funded by block 1
      expect(at(2)).toMatchObject({ stage: "playoffs", win: null });
    }
    // the proceeds were staked in a later (still open) window exactly where the timeline says they can be
    expect(spentProceeds).toBe(segmented ? 2 : 1);
    // nothing posts twice: settling the same checkpoint again changes nothing
    const { settleAtCheckpoint } = await import("../src/betting/service.js");
    const count = async () => (await pool.query(`SELECT count(*)::int AS n FROM points_ledger WHERE league_id=$1`, [f.leagueId])).rows[0].n as number;
    const n0 = await count();
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await settleAtCheckpoint(c, f.leagueId, (await readLeague(f.leagueId))!.state);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    expect(await count()).toBe(n0);
  }, 290_000);
});

describe("the commissioner's press at the deadline entry settles once, and a repeat of it does nothing", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeFixture("tlpress", (db) => prepareDatabase(db));
  }, 120_000);
  afterAll(async () => {
    if (f?.reachable) await f.teardown();
  });
  it("settles block 2 on entering the trade-deadline stage through forceAdvance, atomically with the ledger, once", async () => {
    if (!f.reachable) return;
    const { forceAdvance } = await import("../src/phases.js");
    const { checkpointToken } = await import("@/state/seasonSegments.ts");
    const adv = () => withLeague(f.leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] }));
    await adv(); // into the regular season: block 1 played, window 2 (weeks 5-9) open
    const s1 = (await readLeague(f.leagueId))!.state;
    const g = s1.schedule.find((x) => x.phase === "REG" && x.week === 6 && x.homeTeam !== f.aTeam && x.awayTeam !== f.aTeam)!;
    const gk = `${g.week}:${g.homeTeam}:${g.awayTeam}`;
    const over = await f.bet(f.users.a, [{ kind: "total", game: gk, side: "over" }], 20);
    const under = await f.bet(f.users.a, [{ kind: "total", game: gk, side: "under" }], 20);
    await adv(); // starts block 2 (weeks 5-9): window 3 opens
    const s2 = (await readLeague(f.leagueId))!.state;
    expect(s2.stage).toBe("regularSeason");
    const status = async () => (await pool.query<{ status: string }>(`SELECT status FROM bets WHERE id = ANY($1)`, [[over.placed.bet.id, under.placed.bet.id]])).rows.map((r) => r.status);
    expect(await status()).toEqual(["open", "open"]); // block 2 is simulated but its checkpoint has not happened
    const count = async () => Number((await pool.query(`SELECT count(*) AS n FROM points_ledger WHERE league_id=$1`, [f.leagueId])).rows[0].n);
    const token = checkpointToken(s2)!;
    const r = await forceAdvance(f.leagueId, f.users.a, "regularSeason", token, true, true);
    expect(r.stage).toBe("tradeDeadline");
    expect((await status()).every((x) => x !== "open")).toBe(true); // settled on entering the deadline stage, with no block simulated
    const n1 = await count();
    // the same press again (a lost reply, a second tab): refused, and nothing posts again
    await expect(forceAdvance(f.leagueId, f.users.a, "regularSeason", token, true, true)).rejects.toThrow();
    expect(await count()).toBe(n1);
    expect((await readLeague(f.leagueId))!.state.stage).toBe("tradeDeadline");
  }, 200_000);
});

describe("ready-up and the sweep reach the same checkpoint hook as the commissioner's press", () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeFixture("tlready", (db) => prepareDatabase(db));
  }, 120_000);
  afterAll(async () => {
    if (f?.reachable) await f.teardown();
  });
  it("the last GM's ready-up advances onto the deadline stage and settles the deadline block once; an expired clock moves nothing at a checkpoint", async () => {
    if (!f.reachable) return;
    const { readyUp, sweep } = await import("../src/phases.js");
    const { checkpointToken } = await import("@/state/seasonSegments.ts");
    const adv = () => withLeague(f.leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] }));
    await adv();
    const s1 = (await readLeague(f.leagueId))!.state;
    const g = s1.schedule.find((x) => x.phase === "REG" && x.week === 6 && x.homeTeam !== f.aTeam && x.awayTeam !== f.aTeam)!;
    const gk = `${g.week}:${g.homeTeam}:${g.awayTeam}`;
    const over = await f.bet(f.users.a, [{ kind: "total", game: gk, side: "over" }], 20);
    const under = await f.bet(f.users.a, [{ kind: "total", game: gk, side: "under" }], 20);
    await adv(); // starts block 2
    // the placement helper's one-participant draft is complete: ordinary advancement is not held by it
    await pool.query(`UPDATE betting_drafts SET status = 'complete' WHERE league_id = $1`, [f.leagueId]);
    const status = async () => (await pool.query<{ status: string }>(`SELECT status FROM bets WHERE id = ANY($1)`, [[over.placed.bet.id, under.placed.bet.id]])).rows.map((r) => r.status);
    expect(await status()).toEqual(["open", "open"]);
    const count = async () => Number((await pool.query(`SELECT count(*) AS n FROM points_ledger WHERE league_id=$1`, [f.leagueId])).rows[0].n);
    // an overdue clock at a season checkpoint does not move the league (there is no clock at a checkpoint) and settles nothing
    await pool.query(`UPDATE league_state SET phase_ends_at = now() - interval '1 hour' WHERE league_id = $1`, [f.leagueId]);
    await sweep();
    expect((await readLeague(f.leagueId))!.state.stage).toBe("regularSeason");
    expect(await status()).toEqual(["open", "open"]);
    // ready-up: in the season only the commissioner's press advances; another GM's ready changes nothing
    const st = (await readLeague(f.leagueId))!.state;
    const gms = st.gms.filter((x) => x.isHuman && x.teamCode);
    const seatOf = (gm: (typeof gms)[number]) => ({ leagueId: f.leagueId, userId: gm.teamCode === f.aTeam ? f.users.a : f.users.b, teamCode: gm.teamCode, gmId: gm.id });
    const token = checkpointToken(st)!;
    const other = gms.find((x) => x.teamCode === f.bTeam)!;
    const boss = gms.find((x) => x.teamCode === f.aTeam)!; // the league's creator is its commissioner
    await readyUp(f.leagueId, other.id, true, "regularSeason", seatOf(other), token).catch(() => undefined);
    expect(await status()).toEqual(["open", "open"]);
    const r = await readyUp(f.leagueId, boss.id, true, "regularSeason", seatOf(boss), token);
    expect((await readLeague(f.leagueId))!.state.stage, JSON.stringify(r)).toBe("tradeDeadline");
    expect((await status()).every((x) => x !== "open")).toBe(true);
    const n = await count();
    // a repeat of the last ready (a lost reply) and a later sweep do not post again
    await readyUp(f.leagueId, boss.id, true, "regularSeason", seatOf(boss), token).catch(() => undefined);
    await sweep();
    expect(await count()).toBe(n);
  }, 200_000);
});
