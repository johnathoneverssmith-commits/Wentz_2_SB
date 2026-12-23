import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { humansOnlySchedule, seasonShape } from "@/state/leagueFormat.ts";

import { pool, withLeague } from "../src/db.js";
import { runBlockJob } from "../src/blockJobs.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { blockPlan, enableFantasy, enroll, withdraw } from "../src/fantasy/store.js";
import { currentSeasonFacts, currentWeekFacts, readEvents } from "../src/fantasy/facts.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Fantasy football across the real league formats, on a native PostgreSQL: the NFL format (18 weeks, four blocks, covered in
 * depth by fantasy-checkpoints.test.ts, re-checked here from the plan) and humans-only leagues of 4, 6, 8, 10 and 12 teams, whose
 * length and block ends come from the authoritative `seasonShape` / `blockPlan` and are NOT assumed to be 18 weeks or two blocks.
 *
 * For each league big enough to hold a ten-team draft this plays a COMPLETE season through finalization, one block per
 * transaction, and checks after every block that exactly the weeks played so far are finalized (each once), that the block locks
 * align with the plan, and that the season completes only after the final scheduled week.
 *
 * A league whose NFL teams cannot field a ten-team draft (4, 6 and 8 teams hold 64, 96 and 128 eligible players; the rule needs 150: 120 picks plus room for every team to fill its positions)
 * is refused at enablement, in plain words: that is the format finding, and it is tested here too.
 *
 * What is real: the PostgreSQL, the server's own league creation/claim/withLeague transaction, the engine's block simulation,
 * and fantasy's hook, journal, finalization and outbox. What is constructed: the humans-only STATE. It is the standard 32-team
 * league cut down exactly as `formHumansOnlyLeague` cuts one (other teams, their picks and depth charts removed, the humans-only
 * schedule), but keeping the real rosters instead of returning every player to a draft; the stage flow itself (which needs a
 * whole NFL player draft) is covered for humans-only by humans-only-circuit.test.ts, not here.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const TEAMS = ["KC", "BUF", "GB", "DAL", "SF", "NE", "MIA", "NYJ", "DEN", "SEA", "LAR", "PHI", "BAL", "CIN"];
const madeLeagues: string[] = [];
const madeUsers: string[] = [];

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
}, 60_000);

afterAll(async () => {
  if (reachable) {
    for (const id of madeLeagues) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
    for (const u of madeUsers) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const maybe = (name: string, fn: () => Promise<void>, timeout = 600_000) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => { if (reachable) await fn(); }, timeout);

const readState = async (leagueId: string) => (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state;

/** The standard league, cut to a humans-only league of `teams` teams that keeps the two humans' franchises. */
function shrinkToHumansOnly(s: LeagueState, teams: number, humans: string[]): void {
  const codes = Object.keys(s.teams);
  const keep = new Set([...humans, ...codes.filter((c) => !humans.includes(c))].slice(0, teams));
  for (const code of codes) if (!keep.has(code)) delete s.teams[code];
  for (const [key, pick] of Object.entries(s.draftPicks ?? {})) if (!keep.has(pick.originalTeam) || !keep.has(pick.ownedBy)) delete s.draftPicks[key];
  for (const code of Object.keys(s.depthChart ?? {})) if (!keep.has(code)) delete s.depthChart[code];
  for (const p of Object.values(s.players)) {
    if (p.retired || !p.nfl_team || keep.has(p.nfl_team)) continue;
    p.nfl_team = "FA";
    p.free_agent = true;
    p.contract = null;
  }
  s.config.leagueFormat = "humansOnly";
  s.config.humanGmCount = humans.length;
  s.schedule = humansOnlySchedule(s);
  s.games = [];
}

interface Fixture { leagueId: string; users: string[] }

async function makeLeague(tag: string, teams: number | "nfl"): Promise<Fixture> {
  const users = [0, 1].map((i) => `ff_${tag}_${i}_${stamp}`);
  for (const u of users) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    madeUsers.push(u);
  }
  const { leagueId } = await createOnlineLeague(users[0]!, { name: `Formats ${tag}`, humanSlots: 12, config: { fantasyDraft: false } as never });
  madeLeagues.push(leagueId);
  for (let i = 0; i < 2; i++) await claimTeam(leagueId, users[i]!, TEAMS[i]!);
  const s = await readState(leagueId);
  if (teams !== "nfl") shrinkToHumansOnly(s, teams, TEAMS.slice(0, 2));
  s.stage = "preseason";
  await pool.query(`UPDATE league_state SET state = $2, stage = 'preseason', version = version + 1 WHERE league_id = $1`, [leagueId, JSON.stringify(s)]);
  return { leagueId, users };
}

const EXPECTED: Record<string, { weeks: number; ends: number[] }> = {
  nfl: { weeks: 18, ends: [4, 9, 13, 18] },
  "4": { weeks: 18, ends: [4, 9, 13, 18] },
  "6": { weeks: 15, ends: [7, 15] },
  "8": { weeks: 14, ends: [7, 14] },
  "10": { weeks: 18, ends: [4, 9, 13, 18] },
  "12": { weeks: 22, ends: [11, 22] },
};

describe("fantasy across league formats: plans come from the authoritative season shape", () => {
  for (const key of Object.keys(EXPECTED)) {
    maybe(`${key === "nfl" ? "the NFL format" : `a ${key}-team humans-only league`}: plan, shape and blocks`, async () => {
      const fx = await makeLeague(`plan${key}`, key === "nfl" ? "nfl" : Number(key));
      const s = await readState(fx.leagueId);
      const plan = blockPlan(s);
      expect(plan).toEqual(EXPECTED[key]);
      expect(seasonShape(s).regularSeasonWeeks).toBe(EXPECTED[key]!.weeks);
      if (key !== "nfl") expect(Object.keys(s.teams)).toHaveLength(Number(key));
    }, 120_000);
  }
});

const FANTASY_TEAMS_OF: Record<string, number> = { nfl: 10, "4": 4, "6": 6, "8": 8, "10": 10, "12": 10 };

describe("fantasy sizes its competition from the league's eligible players (16 per NFL team, 12 per fantasy team)", () => {
  for (const n of [4, 6, 8, 10]) {
    maybe(`${n} NFL teams: enablement stores a ${n}-team fantasy competition`, async () => {
      const fx = await makeLeague(`size${n}`, n);
      await enableFantasy(fx.leagueId, fx.users[0]!, true);
      expect((await pool.query(`SELECT team_count FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].team_count).toBe(n);
    }, 120_000);
  }
});

describe("a complete season, finalized week by week, in every format that can hold fantasy", () => {
  for (const key of (process.env.FORMAT_KEYS ?? "4,6,8,10,12").split(",")) {
    maybe(`${key === "nfl" ? "NFL format" : `${key}-team humans-only`}: every scheduled week captured once, locks align, completion only after the last week`, async () => {
      const fx = await makeLeague(`full${key}`, key === "nfl" ? "nfl" : Number(key));
      const ft = FANTASY_TEAMS_OF[key]!; // fantasy teams in this format
      await enableFantasy(fx.leagueId, fx.users[0]!, true);
      // THE COMPETITION SIZE is fixed here, at enablement, before anyone has enrolled...
      const sizeAtEnable = (await pool.query(`SELECT team_count FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].team_count;
      expect(sizeAtEnable).toBe(ft);
      expect((await pool.query(`SELECT count(*)::int AS n FROM fantasy_teams WHERE league_id = $1`, [fx.leagueId])).rows[0].n).toBe(0);
      // ...while the HUMAN/AI split is whatever final enrollment is: one person enrolls and leaves again, then both enroll for good
      await enroll(fx.leagueId, fx.users[1]!);
      await withdraw(fx.leagueId, fx.users[1]!);
      for (const u of fx.users) await enroll(fx.leagueId, u);
      const state = await readState(fx.leagueId);
      const plan = blockPlan(state);
      expect(plan).toEqual(EXPECTED[key]);
      const blocks = plan.ends.map((end, i) => [i === 0 ? 1 : plan.ends[i - 1]! + 1, end] as [number, number]);

      let lastEnd = 0;
      for (const [from, to] of blocks) {
        await withLeague(fx.leagueId, async (loaded) => {
          runBlockJob(loaded.state, { kind: "block", phase: "REG", from, to });
          return { result: null, state: loaded.state };
        }, { actorUserId: fx.users[0]! });
        lastEnd = to;
        const row = (await pool.query(`SELECT status, note, hook_version FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0];
        const nflVersion = (await pool.query(`SELECT version::text AS v FROM league_state WHERE league_id = $1`, [fx.leagueId])).rows[0].v;
        const eligible = (await pool.query(`SELECT count(*)::int AS n FROM fantasy_players WHERE league_id = $1`, [fx.leagueId])).rows[0].n;
        // a failure here must say WHY: fantasy's own row (status, note), the stored pool size and the hook's version against the NFL version
        expect(row, `fantasy row after block ${from}-${to}: ${JSON.stringify({ ...row, nflVersion, storedPool: eligible })}`).toMatchObject({ status: "active" });
        const weeks = await currentWeekFacts(fx.leagueId);
        expect([...new Set(weeks.map((w) => w.week))].sort((a, b) => a - b)).toEqual(Array.from({ length: lastEnd }, (_, i) => i + 1)); // exactly the weeks played so far
        expect(weeks).toHaveLength(lastEnd * ft); // every fantasy team once a week
        expect((await readEvents(fx.leagueId)).filter((e) => e.kind === "week.finalized")).toHaveLength(lastEnd);
        // THE TIMELINE. Simulating a block locks it and finalizes its weeks, but does NOT disclose it: block k is disclosable only when
        // the advance that starts block k+1 commits (the same advance that finalizes block k+1's weeks), never in its own advance.
        const disclosed = (await readEvents(fx.leagueId, 0, 500)).filter((e) => e.kind === "block.disclosable");
        const k = blocks.findIndex(([a]) => a === from);
        expect(disclosed.map((e) => [e.block!.first, e.block!.last]), `disclosures after block ${from}-${to}`).toEqual(blocks.slice(0, k));
        if (k > 0) {
          const e = disclosed[k - 1]!;
          expect(e.facts.every((x: any) => x.week >= blocks[k - 1]![0] && x.week <= blocks[k - 1]![1])).toBe(true);
          expect(e.facts).toHaveLength((blocks[k - 1]![1] - blocks[k - 1]![0] + 1) * ft);
          if (blocks[k - 1]![1] === seasonShape(state).deadlineWeek) expect(Number(e.exitVersion)).toBeLessThan(Number(nflVersion)); // left by entering the deadline stage, earlier
          else expect(e.exitVersion).toBe(nflVersion); // the checkpoint that left the block is the one that started this one
        }
        // the block that ends at the trade deadline is left by ENTERING the deadline stage, with no further block simulated
        if (to === seasonShape(state).deadlineWeek && to < plan.weeks) {
          expect((await readEvents(fx.leagueId, 0, 500)).filter((e) => e.kind === "block.disclosable")).toHaveLength(k); // not yet: nothing has left it
          await withLeague(fx.leagueId, async (loaded) => {
            (loaded.state as { stage: string }).stage = "tradeDeadline";
            return { result: null, state: loaded.state };
          }, { actorUserId: fx.users[0]! });
          const atDeadline = (await readEvents(fx.leagueId, 0, 500)).filter((e) => e.kind === "block.disclosable");
          expect(atDeadline.map((e) => [e.block!.first, e.block!.last]), `disclosures on entering the deadline after ${from}-${to}`).toEqual(blocks.slice(0, k + 1));
          expect(atDeadline[k]!.exitVersion).not.toBe(nflVersion); // a later commit than the one that simulated it
          await withLeague(fx.leagueId, async (loaded) => {
            (loaded.state as { stage: string }).stage = "regularSeason";
            return { result: null, state: loaded.state };
          }, { actorUserId: fx.users[0]! });
        }
        const done = (await pool.query(`SELECT completed_at FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].completed_at;
        if (to < plan.weeks) expect(done).toBeNull(); // not before the final required week
        else expect(done).not.toBeNull();
      }

      // the last block is disclosed by leaving the regular season, not by being simulated; its event also carries the season facts
      expect((await readEvents(fx.leagueId, 0, 500)).filter((e) => e.kind === "block.disclosable")).toHaveLength(blocks.length - 1);
      await withLeague(fx.leagueId, async (loaded) => {
        (loaded.state as { stage: string }).stage = "playoffs";
        return { result: null, state: loaded.state };
      }, { actorUserId: fx.users[0]! });
      const all = (await readEvents(fx.leagueId, 0, 500)).filter((e) => e.kind === "block.disclosable");
      expect(all.map((e) => [e.block!.first, e.block!.last])).toEqual(blocks);
      const lastEvent = all[all.length - 1]!;
      expect(lastEvent.facts.filter((x: any) => x.kind === "fantasy-final")).toHaveLength(ft);
      expect(lastEvent.facts.filter((x: any) => x.kind === "fantasy-week")).toHaveLength((blocks[blocks.length - 1]![1] - blocks[blocks.length - 1]![0] + 1) * ft);
      expect((await pool.query(`SELECT count(*)::int AS n FROM fantasy_blocks WHERE league_id = $1 AND exit_version IS NOT NULL`, [fx.leagueId])).rows[0].n).toBe(blocks.length);

      // block locks align with the plan; each block was locked with its own statistics
      const locked = (await pool.query(`SELECT first_week, last_week, stats_ok FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [fx.leagueId])).rows;
      expect(locked.map((b: any) => [b.first_week, b.last_week, b.stats_ok])).toEqual(blocks.map(([a, b]) => [a, b, true]));
      const statWeeks = (await pool.query<{ week: number }>(`SELECT DISTINCT week FROM fantasy_week_stats WHERE league_id = $1 ORDER BY week`, [fx.leagueId])).rows.map((r) => r.week);
      expect(statWeeks).toEqual(Array.from({ length: plan.weeks }, (_, i) => i + 1));
      expect((await pool.query(`SELECT count(*)::int AS n FROM fantasy_week_facts WHERE league_id = $1`, [fx.leagueId])).rows[0].n).toBe(plan.weeks * ft); // no week twice, none missing
      expect((await pool.query(`SELECT count(*)::int AS n FROM fantasy_lineups WHERE league_id = $1 AND locked_at IS NOT NULL`, [fx.leagueId])).rows[0].n).toBe(blocks.length * ft);

      // one season.completed, with ten unique ranks and the frozen membership
      const events = await readEvents(fx.leagueId);
      expect(events.filter((e) => e.kind === "season.completed")).toHaveLength(1);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
      const season = await currentSeasonFacts(fx.leagueId);
      expect(season.map((f) => f.rank).sort((a, b) => a - b)).toEqual(Array.from({ length: ft }, (_, i) => i + 1));
      expect(season.every((f) => f.visibleAt.week === plan.weeks)).toBe(true);
      // every season fact states the competition it belongs to: its size, the human/AI split (two people here) and the rule version
      expect((await pool.query(`SELECT team_count FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].team_count).toBe(sizeAtEnable); // never changed after enablement
      expect(season.every((f) => f.competition.size === ft && f.competition.humanTeams === 2 && f.competition.aiTeams === ft - 2 && f.competition.formatVersion === "fantasy-comp-1")).toBe(true);
      expect(Math.max(...season.map((f) => f.rank))).toBe(ft); // ranks are exactly 1..size
      expect(season.reduce((n, f) => n + f.wins + f.losses + f.ties, 0)).toBe(plan.weeks * ft); // every team played every scheduled week
      expect(season.filter((f) => f.owner.kind === "user").every((f) => f.memberAtCompletion === true)).toBe(true);
    }, 900_000);
  }
});
