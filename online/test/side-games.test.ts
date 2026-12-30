import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import type { LeagueState } from "@/domain";

import { setExclusivityForTest } from "../src/betting/draft.js";
import { setPrerequisitesForTest } from "../src/betting/prerequisites.js";
import { BEING_PLAYED, LEAGUE_OFF, MISSED_SEASON, NO_MARKETS, SHORT_BOARD, board, passDraftTurn, placeBet, quoteBet } from "../src/betting/service.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { setAllowanceForTest } from "../src/economy/config.js";
import { enroll, fantasyView, humanPick, settleDraft, startDraft, submitLineup } from "../src/fantasy/store.js";
import { countsOf, pickIsLegal } from "../src/fantasy/rules.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { forceAdvance, playsSeasonBlock, readyUp, sweep } from "../src/phases.js";
import { readSideGames } from "../src/sideGames.js";
import { setSideGames, sideGamesPatch, sideGamesView } from "../src/sideGamesService.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The two side games are ON in a new league, and everything that must not follow from that: nobody is enrolled or credited by it, a
 * league that existed before is untouched, the operator's switches win, an opt-out sticks, and a betting draft that is due is never
 * skipped. The last test is a three-GM NFL season through every betting window, by the presses the screens make.
 * Native PostgreSQL, synthetic accounts, real prerequisites.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const stamp = Date.now();
const U = [0, 1, 2].map((i) => `side_${i}_${stamp}`);
const TEAMS = ["GB", "KC", "PIT"];
const OUT = `side_out_${stamp}`;
const made: string[] = [];
let reachable = false;

beforeAll(async () => {
  process.env.BETTING_ENABLED = "1"; // the server's switch is off by default, under test too
  setExclusivityForTest(true);
  setAllowanceForTest(true); // (the online test configuration turns it off)
  setPrerequisitesForTest(null); // the real probe
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const a = await prepareDatabase(pool);
  reachable = a.reachable;
  if (!a.reachable) return requireDatabaseInCi(`The database could not be reached: ${a.failure}`);
  for (const u of [...U, OUT]) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
}, 60_000);
afterAll(async () => {
  if (reachable) {
    for (const id of made) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
    for (const u of [...U, OUT]) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});
const maybe = (name: string, fn: () => Promise<void>, ms = 120_000) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => { if (reachable) await fn(); }, ms);

interface L { id: string; gm: string[] }
async function league(sideGames?: { fantasy?: boolean; betting?: boolean }): Promise<L> {
  const { leagueId } = await createOnlineLeague(U[0]!, { name: `Side ${stamp}`, humanSlots: 3, sideGames });
  made.push(leagueId);
  const gm: string[] = [];
  for (let i = 0; i < 3; i++) gm.push((await claimTeam(leagueId, U[i]!, TEAMS[i]!)).gmId);
  return { id: leagueId, gm };
}
const mutate = (id: string, fn: (s: LeagueState) => void) => withLeague(id, async ({ state }) => { fn(state); return { result: null, state, events: [] }; });
const toPreseason = (id: string) => mutate(id, (s) => {
  fillRosterGaps(s);
  s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
  s.stage = "preseason";
  s.reveal = emptyReveal();
  s.games = [];
});
const raw = async (id: string) => (await readLeague(id))!.state;
const press = async (l: L, who = 0) => {
  const s = await raw(l.id);
  return readyUp(l.id, l.gm[who]!, true, s.stage, { leagueId: l.id, userId: U[who]!, teamCode: TEAMS[who]!, gmId: l.gm[who]! }, checkpointToken(s) ?? undefined);
};
const force = async (l: L, closeBetting = false) => {
  const s = await raw(l.id);
  return forceAdvance(l.id, U[0]!, s.stage, checkpointToken(s) ?? undefined, true, closeBetting);
};
const count = async (table: string, id: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE league_id = $1`, [id])).rows[0].n);
const untouched = async (id: string) => ({ drafts: await count("betting_drafts", id), ledger: await count("points_ledger", id), accounts: await count("points_accounts", id), fantasy: await count("fantasy_leagues", id), teams: await count("fantasy_teams", id) });
const NOTHING = { drafts: 0, ledger: 0, accounts: 0, fantasy: 0, teams: 0 };
/** Every GM passes, in turn, until the window's betting draft is over. */
async function passAll(id: string): Promise<void> {
  for (let i = 0; i < 9; i++) {
    const d = (await board(id, U[0]!)).draft;
    if (!d || d.status !== "open") return;
    await passDraftTurn(id, d.onTheClock!.user, { turn: d.turn });
  }
}
async function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const put = (e: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  put(env);
  try { await fn(); } finally { put(was); }
}

describe("the default, and saying no to it", () => {
  maybe("a new league has both on; the creator can leave out either; anything but true or false is refused", async () => {
    expect(await readSideGames(pool, (await league()).id)).toEqual({ fantasy: true, betting: true, explicit: true });
    expect(await readSideGames(pool, (await league({ betting: false })).id)).toEqual({ fantasy: true, betting: false, explicit: true });
    expect(await readSideGames(pool, (await league({ fantasy: false })).id)).toEqual({ fantasy: false, betting: true, explicit: true });
    for (const bad of [[], "on", { betting: "false" }, { fantasy: 1 }, { rewards: true }]) expect(() => sideGamesPatch(bad)).toThrow();
    expect(sideGamesPatch(undefined)).toBeUndefined();
  });

  maybe("creating a league and joining it enrolls nobody and credits nothing; fantasy enrollment opens by itself once setup is over, empty", async () => {
    const l = await league();
    expect(await untouched(l.id)).toEqual(NOTHING);
    expect(await fantasyView(l.id, U[1]!)).toMatchObject({ enabled: false, pending: true });
    await mutate(l.id, (s) => { fillRosterGaps(s); s.stage = "trainingCamp"; });
    expect(await untouched(l.id)).toEqual({ ...NOTHING, fantasy: 1 });
    expect(await fantasyView(l.id, U[1]!)).toMatchObject({ enabled: true, status: "enrollment", canEnroll: true, capacity: { humans: 0, total: 10 } });
  });

  maybe("only the commissioner can switch, outsiders cannot even look, and an opt-out sticks through later league changes", async () => {
    const l = await league();
    await expect(sideGamesView(l.id, OUT)).rejects.toThrow(/not a member/);
    await expect(setSideGames(l.id, U[1]!, { fantasy: false })).rejects.toThrow(/Only the commissioner/);
    await mutate(l.id, (s) => { fillRosterGaps(s); s.stage = "trainingCamp"; });
    await enroll(l.id, U[1]!);
    const v = await setSideGames(l.id, U[0]!, { fantasy: false, betting: false });
    expect(v).toMatchObject({ fantasy: { on: false, status: null, fixed: null }, betting: { on: false, page: false, fixed: null } });
    await toPreseason(l.id);
    expect(await untouched(l.id)).toEqual(NOTHING);
    // and back on, while it still may
    expect(await setSideGames(l.id, U[0]!, { fantasy: true, betting: true })).toMatchObject({ fantasy: { on: true, status: "enrollment" }, betting: { on: true, page: true } });
  });

  maybe("the switches are fixed once each game begins, and once the season does", async () => {
    const l = await league();
    await toPreseason(l.id);
    await enroll(l.id, U[0]!);
    await startDraft(l.id, U[0]!);
    await expect(setSideGames(l.id, U[0]!, { fantasy: false })).rejects.toThrow(/draft has started/);
    await board(l.id, U[1]!); // a GM opens the betting page: the draft begins
    await expect(setSideGames(l.id, U[0]!, { betting: false })).rejects.toThrow(/first betting draft has begun/);
    expect(await sideGamesView(l.id, U[0]!)).toMatchObject({ betting: { on: true, fixed: expect.stringMatching(/begun/) }, fantasy: { fixed: expect.stringMatching(/started/) } });
    const off = await league({ fantasy: false, betting: false });
    await mutate(off.id, (s) => { s.stage = "regularSeason"; });
    await expect(setSideGames(off.id, U[0]!, { betting: true })).rejects.toThrow(/season has started/);
    await expect(setSideGames(off.id, U[0]!, { fantasy: true })).rejects.toThrow(/before the regular season/);
  });

  maybe("switching betting off while a GM opens its draft: one or the other, never a draft or points in a league that has it off", async () => {
    for (let i = 0; i < 8; i++) {
      const l = await league();
      await toPreseason(l.id);
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
      // (the board does its pricing before it writes, so the switch is held back a little longer each time to land on both sides of it)
      const [sw] = await Promise.allSettled([pause(i * 12).then(() => setSideGames(l.id, U[0]!, { betting: false })), board(l.id, U[1]!), board(l.id, U[2]!)]);
      const on = (await readSideGames(pool, l.id)).betting;
      expect(on).toBe(sw.status === "rejected");
      const allowance = Number((await pool.query(`SELECT count(*)::int AS n FROM points_ledger WHERE league_id = $1 AND idempotency_key LIKE 'allowance:%'`, [l.id])).rows[0].n);
      expect([await count("betting_drafts", l.id), allowance]).toEqual(on ? [1, 3] : [0, 0]);

    }
  });
});

describe("betting starts only at a preseason, and is shut while a block plays", () => {
  maybe("a season played without betting stays without it; a switch turned back on mid-season changes nothing", async () => {
    const l = await league();
    await toPreseason(l.id);
    delete process.env.BETTING_ENABLED;
    try {
      expect((await force(l)).moved).toBe(true); // week 1 onwards is played with betting off
    } finally {
      process.env.BETTING_ENABLED = "1";
    }
    expect(await board(l.id, U[1]!)).toMatchObject({ closedReason: MISSED_SEASON, draft: null, offerings: [] });
    await expect(passDraftTurn(l.id, U[1]!, { turn: 0 })).rejects.toThrow(MISSED_SEASON);
    expect(await untouched(l.id)).toMatchObject({ drafts: 0, ledger: 0, accounts: 0 }); // (fantasy opens by default)
    // the next season is a new one
    await mutate(l.id, (s) => void (s.season += 1));
    await toPreseason(l.id);
    expect((await board(l.id, U[1]!)).draft).not.toBeNull();
  });

  maybe("nothing is quoted or passed while the block is being played", async () => {
    const l = await league();
    await toPreseason(l.id);
    const b = await board(l.id, U[0]!);
    const onClock = b.draft!.onTheClock!.user;
    await pool.query(`INSERT INTO block_runs (league_id, fingerprint, total, sealed_until) VALUES ($1, 'x', 4, now() + interval '60 seconds')`, [l.id]);
    expect(await board(l.id, onClock)).toMatchObject({ closedReason: BEING_PLAYED, offerings: [] });
    await expect(passDraftTurn(l.id, onClock, { turn: b.draft!.turn })).rejects.toThrow(BEING_PLAYED);
    await expect(quoteBet(l.id, onClock, { offering: b.offerings[0]!.id, stake: 10 })).rejects.toThrow(BEING_PLAYED);
    expect((await sideGamesView(l.id, U[0]!)).betting.fixed).toContain("being played");
    await pool.query(`DELETE FROM block_runs WHERE league_id = $1`, [l.id]);
    await passDraftTurn(l.id, onClock, { turn: b.draft!.turn });
  });
});

describe("what the default must not reach", () => {
  maybe("a league made before the switches existed: betting stays off, fantasy is not opened, nothing is issued and nothing waits", async () => {
    const l = await league();
    await pool.query(`DELETE FROM league_side_games WHERE league_id = $1`, [l.id]); // what such a league looks like
    await toPreseason(l.id);
    expect((await board(l.id, U[1]!))).toMatchObject({ closedReason: LEAGUE_OFF, draft: null, offerings: [] });
    expect((await press(l)).moved).toBe(true);
    expect(await untouched(l.id)).toEqual(NOTHING);
    expect(await sideGamesView(l.id, U[0]!)).toMatchObject({ fantasy: { on: false }, betting: { on: false, page: false } });
  });

  maybe("the server's betting switch off: a league with betting on issues nothing and never waits", async () => {
    const l = await league();
    await toPreseason(l.id);
    await withEnv({ BETTING_ENABLED: undefined }, async () => {
      expect(await sideGamesView(l.id, U[1]!)).toMatchObject({ betting: { on: true, available: false, page: false, why: expect.any(String) } });
      expect((await press(l)).moved).toBe(true);
    });
    expect(await untouched(l.id)).toMatchObject({ drafts: 0, ledger: 0, accounts: 0 });
  });

  maybe("the switch on but no kind of market opened: the same, and the page says why", async () => {
    const l = await league();
    await toPreseason(l.id);
    await withEnv({ BETTING_MARKETS: "" }, async () => {
      expect(await board(l.id, U[1]!)).toMatchObject({ closedReason: NO_MARKETS, draft: null, offerings: [], balance: { available: 0 } });
      expect((await press(l)).moved).toBe(true);
    });
    expect(await untouched(l.id)).toMatchObject({ drafts: 0, ledger: 0, accounts: 0 });
  });

  maybe("a block that cannot fill the board has no draft, no allowance and no hold; the board is never shortened", async () => {
    const l = await league();
    await toPreseason(l.id);
    await mutate(l.id, (s) => { let kept = 0; s.schedule = s.schedule.filter((g) => g.phase !== "REG" || g.week > 4 || ++kept <= 2); });
    await withEnv({ BETTING_MARKETS: "moneyline" }, async () => {
      expect(await board(l.id, U[1]!)).toMatchObject({ closedReason: SHORT_BOARD, window: null, draft: null, offerings: [] });
      expect(await count("betting_drafts", l.id)).toBe(0);
      expect(Number((await pool.query(`SELECT count(*)::int AS n FROM points_ledger WHERE league_id = $1 AND idempotency_key LIKE 'allowance:%'`, [l.id])).rows[0].n)).toBe(0);
      expect((await press(l)).moved).toBe(true);
    });
  });

  maybe("the operator's fantasy switch: no enrollment opens or fills and no draft starts, not even by the season's own rule", async () => {
    const l = await league({ betting: false });
    await withEnv({ FANTASY_ENABLED: "0" }, async () => {
      await mutate(l.id, (s) => { s.stage = "trainingCamp"; });
      expect(await count("fantasy_leagues", l.id)).toBe(0);
      await expect(enroll(l.id, U[1]!)).rejects.toThrow();
    });
    await toPreseason(l.id); // back on: the next league change opens it
    await enroll(l.id, U[1]!);
    await withEnv({ FANTASY_ENABLED: "0" }, async () => {
      await expect(enroll(l.id, U[2]!)).rejects.toThrow(/switched off on this server/);
      await expect(startDraft(l.id, U[0]!)).rejects.toThrow(/switched off on this server/);
      expect((await press(l)).moved).toBe(true);
    });
    expect((await pool.query(`SELECT status, note FROM fantasy_leagues WHERE league_id = $1`, [l.id])).rows[0]).toMatchObject({ status: "closed", note: expect.stringMatching(/switched off on this server/) });
  });
});

describe("a three-GM NFL season with both on", () => {
  maybe("four betting windows of exactly nine, never skipped or held at the wrong press; 240 points each; fantasy drafted by three people and seven AI managers", async () => {
    const l = await league();
    await toPreseason(l.id);

    // ---- fantasy: three people enroll and draft turn by turn; the AI managers fill the other seven
    for (const u of U) await enroll(l.id, u);
    await startDraft(l.id, U[0]!);
    for (let i = 0; i < 40; i++) {
      await settleDraft(l.id);
      const v: any = await fantasyView(l.id, U[0]!);
      if (v.status !== "drafting") break;
      const who = U.find((u) => `u-${u}` === v.draft.onClock.teamId)!;
      const mine: any = await fantasyView(l.id, who);
      const picks = mine.draft.picks.filter((p: any) => p.teamId === `u-${who}`);
      const counts = countsOf(picks.map((p: any) => p.position));
      const choice = [...mine.draft.available].sort((a: any, b: any) => b.projection - a.projection).find((p: any) => pickIsLegal(counts, picks.length, p.position).ok);
      await humanPick(l.id, who, choice.id, v.draft.pickNo);
      if (i === 0) await expect(humanPick(l.id, who, choice.id, v.draft.pickNo + 1)).rejects.toThrow(); // stale or out of turn
    }
    const src = (await pool.query<{ source: string; n: number }>(`SELECT source, count(*)::int AS n FROM fantasy_picks WHERE league_id = $1 GROUP BY source`, [l.id])).rows;
    expect(Object.fromEntries(src.map((r) => [r.source, r.n]))).toEqual({ human: 36, ai: 84 });

    // ---- the season, by the presses the screens make
    const windows: string[] = [];
    const stagesHeld: string[] = [];
    let placedTotal = 0;
    for (let guard = 0; guard < 40; guard++) {
      const s = await raw(l.id);
      if (s.stage === "playoffs") break;
      if (!playsSeasonBlock(s)) {
        // entering the deadline with that window's draft open and unfinished is NOT held: the window stays open through the deadline
        if (s.stage === "regularSeason" && s.seasonSegments!.index === 1) {
          expect((await board(l.id, U[0]!)).draft).toMatchObject({ status: "open" });
          await press(l);
          expect((await raw(l.id)).stage).toBe("tradeDeadline");
        } else await force(l);
        continue;
      }
      // this press plays a block: the draft that is due holds it, whoever presses and whether or not anyone has looked at the board
      stagesHeld.push(s.stage);
      if (s.stage === "midseasonDepthChart") {
        await press(l, 0); // an ordinary check-in stage: the first two are only checking in
        await press(l, 1);
        await expect(press(l, 2)).rejects.toThrow(/betting draft .* isn't finished/);
      } else await expect(press(l)).rejects.toThrow(/betting draft .* isn't finished/);
      await expect(force(l)).rejects.toThrow(/betting draft .* isn't finished/);
      await pool.query(`UPDATE league_state SET phase_ends_at = now() - interval '1 hour' WHERE league_id = $1`, [l.id]);
      await sweep();
      expect(checkpointToken(await raw(l.id))).toBe(checkpointToken(s));
      expect((await raw(l.id)).stage).toBe(s.stage);

      const b = await board(l.id, U[0]!);
      const first = `${b.window!.weeks[0]}-${b.window!.weeks[1]}`;
      windows.push(first);
      const all = (await pool.query(`SELECT offerings FROM betting_drafts WHERE league_id = $1 AND season = $2 ORDER BY turn_started_at DESC LIMIT 1`, [l.id, s.season])).rows[0].offerings as { tier: number; type: string }[];
      expect(all, `window ${first}`).toHaveLength(9);
      for (const t of [75, 50, 25]) expect(all.filter((o) => o.tier === t), `window ${first}, tier ${t}`).toHaveLength(3);
      // at most one parlay a tier; the 3-in-4 one needs two likely legs, which closely matched rosters may not offer
      for (const t of [75, 50, 25]) expect(all.filter((o) => o.tier === t && o.type === "parlay").length, `window ${first}, tier ${t} parlays`).toBeLessThanOrEqual(1);
      for (const t of [50, 25]) expect(all.filter((o) => o.tier === t && o.type === "parlay").length, `window ${first}, tier ${t} parlays`).toBe(1);
      // (the board says so when the 3-in-4 parlay is the one missing)
      if (b.boardNote !== null) expect(b.boardNote).toMatch(/No parlay could be made for the 75%/);
      expect(b.draft!.order).toHaveLength(3);

      if (windows.length === 1) {
        // the first window is played out: three selections each, one at a time, each gone from the shared board
        for (let n = 0; n < 9; n++) {
          const d = (await board(l.id, U[0]!)).draft!;
          const who = d.onTheClock!.user;
          const mine = await board(l.id, who);
          expect(mine.offerings).toHaveLength(9 - placedTotal);
          const o = mine.offerings.find((x) => !x.blocked);
          if (!o) { await passDraftTurn(l.id, who, { turn: d.turn }); continue; }
          const q = await quoteBet(l.id, who, { offering: o.id, stake: 10 });
          await placeBet(l.id, who, { token: q.token, key: `k-${stamp}-${n}`, turn: d.turn });
          placedTotal++;
          if ((await board(l.id, U[0]!)).draft!.status !== "open") break;
        }
        expect(placedTotal).toBeGreaterThanOrEqual(6);
        // a lineup saved now is the one block 1 locks
        const v: any = await fantasyView(l.id, U[1]!);
        await submitLineup(l.id, U[1]!, { blockFirst: 1, rev: v.lineup.rev, starters: v.lineup.starters, bench: v.lineup.bench });
      }
      if (windows.length === 4) await force(l, true); // the commissioner closes the last one: its allowance is still credited
      else {
        await passAll(l.id);
        await press(l, s.stage === "midseasonDepthChart" ? 2 : 0);
      }
    }
    expect((await raw(l.id)).stage).toBe("playoffs");
    expect(windows).toEqual(["1-4", "5-9", "10-13", "14-18"]);
    expect(stagesHeld).toEqual(["preseason", "regularSeason", "midseasonDepthChart", "regularSeason"]);
    // the seasonal allowance, exactly, for each of the three and nobody else
    const allowance = (await pool.query(`SELECT user_id, sum(available_delta)::int AS total, count(*)::int AS n FROM points_ledger WHERE league_id = $1 AND idempotency_key LIKE 'allowance:%' GROUP BY user_id ORDER BY user_id`, [l.id])).rows;
    expect(allowance).toEqual(U.map((u) => ({ user_id: u, total: 240, n: 4 })));
    // every game bet settled at the checkpoints, with nobody having watched a game; only a champion future may still be open
    const open = (await pool.query<{ legs: { kind: string }[] }>(`SELECT legs FROM bets WHERE league_id = $1 AND status = 'open'`, [l.id])).rows;
    expect(open.every((b) => b.legs[0]!.kind === "champion")).toBe(true);
    expect((await pool.query(`SELECT count(*)::int AS n FROM fantasy_blocks WHERE league_id = $1`, [l.id])).rows[0].n).toBe(4);
    expect((await pool.query(`SELECT source FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first = 1`, [l.id, `u-${U[1]}`])).rowCount).toBe(1);
    // fantasy pays nothing: its Credit rewards are a separate, unapproved switch
    expect((await pool.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND (idempotency_key LIKE '%fantasy%' OR kind LIKE '%fantasy%' OR ref_kind LIKE '%fantasy%')`, [l.id])).rowCount).toBe(0);
  }, 400_000);
});
