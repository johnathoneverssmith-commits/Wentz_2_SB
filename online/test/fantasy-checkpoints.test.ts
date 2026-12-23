import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { LeagueState } from "@/domain";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { pool, withLeague } from "../src/db.js";
import { claimTeam, createOnlineLeague, leaveLeague } from "../src/leagues.js";
import { readyUp } from "../src/phases.js";
import { runBlockJob } from "../src/blockJobs.js";
import { enableFantasy, enroll, fantasyView, humanPick, onNflCommit, processCheckpoints, reconcileBlock, setAutopilot, settleDraft, startDraft, submitLineup, withdraw } from "../src/fantasy/store.js";
import type { BlockJournal } from "../src/fantasy/journal.js";
import { REWARDS_APPROVED } from "../src/fantasy/rewards.js";
import { advanceCursor, currentSeasonFacts, currentWeekFacts, getCursor, leaguesWithUnread, readEvents, weekFactHistory } from "../src/fantasy/facts.js";
import { unavailableReason } from "../src/fantasy/lineup.js";
import { TOTAL_PICKS, countsOf, validateLineup } from "../src/fantasy/rules.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Fantasy football against a real PostgreSQL (CI's is 16; locally, native 16 too — not PGlite).
 * Real evidence: the league is created through the server's own functions, and the regular season is entered
 * and advanced through the real `readyUp`, which simulates real games with the real engine inside the real
 * league transaction (and so through the fantasy hook).
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const TEAMS = ["KC", "BUF", "GB", "DAL", "SF", "NE", "MIA", "NYJ", "DEN", "SEA", "LAR", "PHI"];
const madeLeagues: string[] = [];
const madeUsers: string[] = [];

interface Fixture { leagueId: string; users: string[]; gms: string[] }

async function makeLeague(tag: string, humans: number): Promise<Fixture> {
  const users = Array.from({ length: humans }, (_, i) => `fb_${tag}_${i}_${stamp}`);
  for (const u of users) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    madeUsers.push(u);
  }
  const { leagueId } = await createOnlineLeague(users[0]!, { name: `Fantasy ${tag}`, humanSlots: 12, config: { fantasyDraft: false } as never });
  madeLeagues.push(leagueId);
  const gms: string[] = [];
  for (let i = 0; i < humans; i++) gms.push((await claimTeam(leagueId, users[i]!, TEAMS[i]!)).gmId);
  return { leagueId, users, gms };
}

async function setStage(leagueId: string, stage: string) {
  await pool.query(`UPDATE league_state SET state = jsonb_set(state, '{stage}', to_jsonb($2::text)), stage = $2 WHERE league_id = $1`, [leagueId, stage]);
}
const journals = async (leagueId: string): Promise<Record<string, BlockJournal>> =>
  Object.fromEntries((await pool.query<{ block_first: number; entry: BlockJournal }>(`SELECT block_first, entry FROM fantasy_journal WHERE league_id = $1 ORDER BY block_first`, [leagueId])).rows.map((r) => [String(r.block_first), r.entry]));
const fantasyKeys = (s: object) => Object.keys(s).filter((k) => /^fantasy(Football|Journal|Capture)/.test(k));
const readState = async (leagueId: string) => (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state;
const versionOf = async (leagueId: string) => (await pool.query<{ version: string }>(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.version;

async function advance(fx: Fixture, expectStage: string) {
  const s = await readState(fx.leagueId);
  return readyUp(fx.leagueId, fx.gms[0]!, true, expectStage, { leagueId: fx.leagueId, userId: fx.users[0]!, teamCode: TEAMS[0]!, gmId: fx.gms[0]! }, checkpointToken(s) ?? undefined);
}
const revealThrough = async (fx: Fixture, i: number, week: number) => {
  // the reveal marker the real reveal action writes (`markRevealed`), set the way a GM watching weeks 1..week would
  const s = await readState(fx.leagueId);
  s.reveal ??= { preseasonWeek: {}, regularWeek: {}, playoffRounds: {}, step: {} };
  s.reveal.regularWeek[fx.gms[i]!] = week;
  await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [fx.leagueId, JSON.stringify(s)]);
};

type View = Record<string, any>;
const view = (fx: Fixture, i = 0, week?: number) => fantasyView(fx.leagueId, fx.users[i]!, week) as Promise<View>;

async function humanDraftTurn(fx: Fixture): Promise<boolean> {
  await settleDraft(fx.leagueId); // AI turns and an absent owner's turns are made first, as a real read would
  const v = await view(fx, 0);
  if (v.status !== "drafting") return false;
  // whoever is on the clock, if human, picks the best-looking legal player through the real pick path
  const idx = fx.users.findIndex((u) => `u-${u}` === v.draft.onClock?.teamId);
  if (idx < 0) return false;
  const mine = await view(fx, idx);
  const counts = countsOf(mine.draft.picks.filter((p: any) => p.teamId === mine.draft.onClock.teamId).map((p: any) => p.position));
  const { pickIsLegal } = await import("../src/fantasy/rules.js");
  const held = mine.draft.picks.filter((p: any) => p.teamId === mine.draft.onClock.teamId).length;
  const choice = [...mine.draft.available].sort((a: any, b: any) => b.projection - a.projection).find((p: any) => pickIsLegal(counts, held, p.position).ok)!;
  await humanPick(fx.leagueId, fx.users[idx]!, choice.id, v.draft.pickNo);
  return true;
}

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

const maybe = (name: string, fn: () => Promise<void>, timeout = 120_000) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  }, timeout);


const SUPPORTED = ["passYds", "passTd", "passInt", "rushYds", "rushTd", "rec", "recYds", "recTd"] as const;
const BLOCKS: [number, number][] = [[1, 4], [5, 9], [10, 13], [14, 18]];

/** What a real transaction that plays several blocks does: the jobs run one after another on one document, then it commits (and the hook runs). */
async function playBlocksInOneTransaction(fx: Fixture, blocks: [number, number][]) {
  await withLeague(fx.leagueId, async (loaded) => {
    for (const [from, to] of blocks) runBlockJob(loaded.state, { kind: "block", phase: "REG", from, to });
    return { result: null, state: loaded.state };
  }, { actorUserId: fx.users[0]! });
}
const supportedOf = (s: any) => Object.fromEntries(SUPPORTED.map((k) => [k, s?.[k] ?? 0]));
const weekRows = async (leagueId: string) => (await pool.query<{ week: number; player_id: string; stats: Record<string, number> }>(`SELECT week, player_id, stats FROM fantasy_week_stats WHERE league_id = $1 ORDER BY week, player_id`, [leagueId])).rows;

// ------------------------------------------------------------------------------------------------
describe("several blocks in one NFL transaction, the whole season, finality, corrections, rewards", () => {
  let fx: Fixture;
  const before: Record<string, any> = {};
  maybe("every committed block is locked and scored, once, against an independent cumulative total", async () => {
    fx = await makeLeague("multi", 2);
    await setStage(fx.leagueId, "preseason");
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    const s0 = await readState(fx.leagueId);
    expect(fantasyKeys(s0)).toEqual([]); // fantasy's switch is its own row: the NFL document carries nothing of it
    for (const p of Object.values(s0.players)) before[p.id] = supportedOf((p as any).season_stats);
    await playBlocksInOneTransaction(fx, BLOCKS);

    const s1 = await readState(fx.leagueId);
    expect(fantasyKeys(s1)).toEqual([]);
    expect(Object.keys(await journals(fx.leagueId)).sort()).toEqual(["1", "10", "14", "5"]); // one journal row per block, in fantasy's own table
    const blocks = (await pool.query(`SELECT first_week, last_week, stats_ok, source FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [fx.leagueId])).rows;
    expect(blocks.map((b: any) => [b.first_week, b.last_week, b.stats_ok, b.source])).toEqual(BLOCKS.map(([a, b]) => [a, b, true, "journal"]));
    const rows = await weekRows(fx.leagueId);
    expect([...new Set(rows.map((r) => r.week))]).toEqual(Array.from({ length: 18 }, (_, i) => i + 1)); // the EARLIER weeks are retained
    // independent oracle: the sum of a player's weekly rows is exactly what the engine's cumulative season total grew by
    const ambiguous = new Set(Object.values(await journals(fx.leagueId)).flatMap((b) => b.ambiguous));
    const sums = new Map<string, Record<string, number>>();
    for (const r of rows) { const a = sums.get(r.player_id) ?? {}; for (const k of SUPPORTED) a[k] = (a[k] ?? 0) + (r.stats[k] ?? 0); sums.set(r.player_id, a); }
    let compared = 0;
    for (const [pid, sum] of sums) {
      if (ambiguous.has(pid)) continue;
      const after = supportedOf((s1.players[pid] as any)?.season_stats);
      for (const k of SUPPORTED) expect(sum[k] ?? 0, `${pid} ${k}`).toBe(after[k] - before[pid]![k]);
      compared++;
    }
    expect(compared).toBeGreaterThan(100);
    expect((await pool.query(`SELECT completed_at FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].completed_at).not.toBeNull();
  }, 600_000);

  maybe("re-running the hook and recovery any number of times changes nothing (exactly once)", async () => {
    const snap = async () => JSON.stringify([await weekRows(fx.leagueId), (await pool.query(`SELECT first_week, snapshot, revision FROM fantasy_blocks WHERE league_id = $1 ORDER BY 1`, [fx.leagueId])).rows, (await pool.query(`SELECT team_id, block_first, starters, bench, source, set_by FROM fantasy_lineups WHERE league_id = $1 ORDER BY 1,2`, [fx.leagueId])).rows]);
    const a = await snap();
    const state = await readState(fx.leagueId);
    const c = await pool.connect();
    try { for (let i = 0; i < 3; i++) { await c.query("BEGIN"); await onNflCommit(c, { leagueId: fx.leagueId, state }); await c.query("COMMIT"); } } finally { c.release(); }
    expect(await snap()).toBe(a);
  });

  maybe("finality: facts exist from the checkpoint; the client sees nothing until its own reveal", async () => {
    let v = await view(fx, 0);
    expect(v.seasonComplete).toBe(false);
    expect(v.matchups).toEqual([]);
    expect(v.standings.every((s: any) => s.wins === 0 && s.losses === 0)).toBe(true);
    // server-side facts are final at the checkpoint, before anyone has watched
    const weeks = await currentWeekFacts(fx.leagueId);
    expect(weeks).toHaveLength(180);
    expect(new Set(weeks.map((w) => w.key)).size).toBe(180);
    expect(weeks.every((w) => w.revision === 1 && w.supersedes === null && w.visibleAt.week === w.week && w.visibleAt.phase === "REG")).toBe(true);
    expect(weeks.filter((w) => w.owner.kind === "ai")).toHaveLength(8 * 18);
    expect(weeks.filter((w) => w.owner.kind === "ai").every((w) => !("userId" in w.owner))).toBe(true); // no wallet-addressable owner for an AI team
    expect(weeks.filter((w) => w.owner.kind === "user")).toHaveLength(2 * 18);
    expect(weeks.every((w) => !("amount" in w) && !("entitlement" in w))).toBe(true);
    for (const wk of new Set(weeks.map((w) => w.week))) {
      const ofWeek = weeks.filter((w) => w.week === wk);
      expect(ofWeek.every((w) => w.highScoreHolders === ofWeek.filter((x) => x.highScore).length && w.highScoreHolders >= 1)).toBe(true); // holder count = every flagged holder
    }
    const seasonR1 = await currentSeasonFacts(fx.leagueId);
    expect(seasonR1.map((f) => f.rank).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]); // unique, no shared places
    expect(seasonR1.find((f) => f.rank === 1)!.decidedBy).toBe("none");
    expect(seasonR1.filter((f) => f.rank > 1).every((f) => ["win_pct", "points", "head_to_head", "slot"].includes(f.decidedBy))).toBe(true);
    expect(seasonR1.every((f) => f.completionCheckpoint.startsWith(`${fx.leagueId}:`))).toBe(true);
    expect(seasonR1.filter((f) => f.owner.kind === "user").every((f) => f.memberAtCompletion === true)).toBe(true);
    expect(seasonR1.filter((f) => f.owner.kind === "ai").every((f) => f.memberAtCompletion === null)).toBe(true);
    const events = await readEvents(fx.leagueId);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1)); // gapless
    expect(events.filter((e) => e.kind === "week.finalized")).toHaveLength(18); // one batch per week, all ten teams in it
    expect(events.every((e) => e.kind !== "week.finalized" || e.facts.length === 10)).toBe(true);
    expect(events.filter((e) => e.kind === "season.completed")).toHaveLength(1);
    expect(new Set(events.map((e) => e.eventId)).size).toBe(events.length);
    expect(new Set(events.map((e) => e.batchId)).size).toBe(events.length);
    // and nothing of it reaches a client: not through the view, whatever has been revealed
    expect(JSON.stringify(v)).not.toMatch(/batchId|finalisedAt|visibleAt|fantasy_events/);
    await revealThrough(fx, 0, 18);
    v = await view(fx, 1);
    expect(v.seasonComplete).toBe(false); // the other account has watched nothing
    await revealThrough(fx, 1, 18);
    v = await view(fx, 0);
    expect(v.seasonComplete).toBe(true);
    expect(v.matchups.length).toBe(5);
    expect(v.matchups[0]).toMatchObject({ final: true, revision: 1 });
    expect(v.standings).toHaveLength(10);
    expect(JSON.stringify(v)).not.toMatch(/batchId|finalisedAt|visibleAt/);
  });

  maybe("the consumer cursor: reads are idempotent, a cursor only moves forward, and a hole is detectable", async () => {
    const all = await readEvents(fx.leagueId);
    const first = await readEvents(fx.leagueId, 0, 5);
    expect(first.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(await getCursor("c1", fx.leagueId)).toBe(0);
    expect(await advanceCursor("c1", fx.leagueId, 5)).toBe(5);
    expect(await advanceCursor("c1", fx.leagueId, 3)).toBe(5); // never backwards
    expect(await advanceCursor("c1", fx.leagueId, 5)).toBe(5); // repeating is a no-op
    expect(await advanceCursor("c1", fx.leagueId, 9999)).toBe(all.length); // never past the last event
    expect(await getCursor("c2", fx.leagueId)).toBe(0); // another consumer is independent
    expect((await leaguesWithUnread("c2")).some((x) => x.leagueId === fx.leagueId)).toBe(true);
    expect((await leaguesWithUnread("c1")).some((x) => x.leagueId === fx.leagueId)).toBe(false);
    await expect(pool.query(`UPDATE fantasy_events SET kind = 'week.revised' WHERE league_id = $1`, [fx.leagueId])).rejects.toThrow(/append-only/);
    await expect(pool.query(`UPDATE fantasy_week_facts SET hundredths = 1 WHERE league_id = $1`, [fx.leagueId])).rejects.toThrow(/append-only/);
    await expect(pool.query(`INSERT INTO fantasy_week_facts (league_id, season, week, team_id, revision, batch_id, owner_kind, owner_user_id, hundredths, opponent_team_id, result, high_score, lineup_provenance, lineup_actor)
      SELECT league_id, season, 99, team_id, 1, 'x', 'ai', 'someone', 0, team_id, 'T', false, 'automatic_fallback', 'system' FROM fantasy_week_facts WHERE league_id = $1 LIMIT 1`, [fx.leagueId])).rejects.toThrow(); // a user id on an AI row is refused by the database
  });

  maybe("lineup provenance: who set each lineup and when it locked", async () => {
    const rows = (await pool.query(`SELECT team_id, source, set_by, locked_at, lock_version FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1`, [fx.leagueId])).rows;
    expect(rows).toHaveLength(10);
    expect(rows.every((r: any) => r.locked_at && r.lock_version)).toBe(true);
    expect(rows.filter((r: any) => r.set_by === "system:ai")).toHaveLength(8);
    expect(rows.filter((r: any) => r.set_by === "system:default" || r.set_by === "system:carried")).toHaveLength(2);
    const v = await view(fx, 0, 1);
    expect(v.matchups.every((m: any) => ["ai", "default", "carried-over", "owner"].includes(m.home.lineup.by) && m.home.lineup.lockedAt)).toBe(true);
    expect(JSON.stringify(v.matchups.map((m: any) => [m.home.lineup, m.away.lineup]))).not.toContain(fx.users[1]!); // provenance never names an account
    const facts = await currentWeekFacts(fx.leagueId);
    expect(facts.every((w) => ["human_submitted", "human_delegated", "automatic_fallback"].includes(w.lineup.provenance))).toBe(true);
    expect(facts.filter((w) => w.owner.kind === "ai").every((w) => w.lineup.provenance === "automatic_fallback" && w.lineup.actor === "system")).toBe(true);
    await expect(pool.query(`UPDATE fantasy_lineups SET starters = '{}' WHERE league_id = $1`, [fx.leagueId])).rejects.toThrow(/immutable/); // a locked lineup is immutable
  });

  maybe("an audited repair: one batch, complete restated facts, original kept, idempotent, season restated", async () => {
    const wk = (await weekRows(fx.leagueId)).find((r) => r.week <= 4 && (r.stats.recYds ?? 0) > 0)!;
    // a past defect: one stored fact disagrees with what the committed block produces (facts are immutable, so the trigger is skipped for this setup only)
    const victim = (await currentWeekFacts(fx.leagueId)).find((w) => w.week === wk.week)!;
    const tc = await pool.connect();
    try {
      await tc.query("BEGIN");
      await tc.query("SET LOCAL session_replication_role = replica"); // skips the append-only trigger for this setup transaction only
      await tc.query(`UPDATE fantasy_week_facts SET hundredths = hundredths + 700 WHERE league_id = $1 AND week = $2 AND team_id = $3`, [fx.leagueId, victim.week, victim.teamId]);
      await tc.query("COMMIT");
    } finally { tc.release(); }
    const before = await currentWeekFacts(fx.leagueId);
    const eventsBefore = (await readEvents(fx.leagueId)).length;
    await expect(reconcileBlock(fx.leagueId, fx.users[1]!, 1, "not allowed")).rejects.toThrow(/Only the commissioner/);
    await expect(reconcileBlock(fx.leagueId, fx.users[0]!, 1, "x")).rejects.toThrow(/audited/);
    await expect(reconcileBlock(fx.leagueId, fx.users[0]!, 3, "no such block")).rejects.toThrow(/not been locked/);
    expect(await reconcileBlock(fx.leagueId, fx.users[0]!, 1, "nothing differs yet", "req-0")).toMatchObject({ changed: 0, revision: 1 });
    expect((await readEvents(fx.leagueId)).length).toBe(eventsBefore); // nothing written for a no-op
    await pool.query(`UPDATE fantasy_week_stats SET stats = jsonb_set(stats, '{recYds}', '9999') WHERE league_id = $1 AND week = $2 AND player_id = $3`, [fx.leagueId, wk.week, wk.player_id]); // damage
    const damagedFacts = await currentWeekFacts(fx.leagueId);
    const r1 = await reconcileBlock(fx.leagueId, fx.users[0]!, 1, "restore after a bad write", "req-1");
    expect(r1).toMatchObject({ changed: 1, revision: 2, seasonRevised: true });
    expect(r1.weeksRevised.length).toBeGreaterThan(0);
    expect((await weekRows(fx.leagueId)).find((r) => r.week === wk.week && r.player_id === wk.player_id)!.stats).toEqual(wk.stats);
    // the same request again returns the first answer and writes nothing
    const countAfter = (await readEvents(fx.leagueId)).length;
    expect(await reconcileBlock(fx.leagueId, fx.users[0]!, 1, "restore after a bad write", "req-1")).toMatchObject({ repeated: true, repairId: r1.repairId, revision: 2 });
    expect((await readEvents(fx.leagueId)).length).toBe(countAfter);
    const audit = (await pool.query(`SELECT old_stats, new_stats, revision, reason, actor, repair_id FROM fantasy_corrections WHERE league_id = $1`, [fx.leagueId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ revision: 2, reason: "restore after a bad write", actor: fx.users[0], repair_id: r1.repairId });
    expect(audit[0].old_stats.recYds).toBe(9999);
    // facts: the original is preserved, the new revision supersedes it, and a week's revision is ONE outbox row
    const events = (await readEvents(fx.leagueId)).slice(eventsBefore);
    const revised = events.filter((e) => e.kind === "week.revised");
    expect(revised.length).toBe(r1.weeksRevised.length);
    expect(events.filter((e) => e.kind === "season.revised")).toHaveLength(1);
    const season = events.find((e) => e.kind === "season.revised")!;
    expect(season.facts).toHaveLength(10); // every team restated, complete
    expect(season.facts.every((f: any) => f.revision === 2 && f.supersedes === 1)).toBe(true);
    const firstSeason = (await readEvents(fx.leagueId)).find((e) => e.kind === "season.completed")!.facts as any[];
    for (const f of season.facts as any[]) { // frozen eligibility and checkpoint are carried unchanged; ranks stay unique
      const o = firstSeason.find((x) => x.teamId === f.teamId);
      expect([f.memberAtCompletion, f.completionCheckpoint, f.competition]).toEqual([o.memberAtCompletion, o.completionCheckpoint, o.competition]);
      expect(f.competition).toEqual({ size: 10, humanTeams: 2, aiTeams: 8, formatVersion: "fantasy-comp-1" }); // restated whole, unchanged
    }
    expect((season.facts as any[]).map((f) => f.rank).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const e of revised) {
      expect(e.facts.length).toBeGreaterThanOrEqual(1);
      for (const f of e.facts as any[]) {
        expect(f.revision).toBe(2);
        expect(f.supersedes).toBe(1);
        expect(f.key.endsWith(":r2")).toBe(true);
        expect(f.batchId).toBe(e.batchId);
        const orig = (await weekFactHistory(fx.leagueId, f.week, f.teamId)).find((h) => h.revision === 1)!;
        expect(orig.hundredths).toBe(before.find((b) => b.week === f.week && b.teamId === f.teamId)!.hundredths); // original kept verbatim
      }
    }
    const touched = new Set(revised.flatMap((e) => (e.facts as any[]).map((f) => `${f.week}|${f.teamId}`)));
    const now = await currentWeekFacts(fx.leagueId);
    expect(now.filter((w) => w.revision === 2).every((w) => touched.has(`${w.week}|${w.teamId}`))).toBe(true);
    expect(now.length).toBe(before.length);
    void damagedFacts;
    expect(await reconcileBlock(fx.leagueId, fx.users[0]!, 1, "again, nothing differs", "req-2")).toMatchObject({ changed: 0, revision: 2 });
  });

  maybe("a fantasy row enrolled in the offseason follows the league into the season that is played (the season number rolls over after enrollment opens)", async () => {
    const f2 = await makeLeague("rollover", 2);
    await setStage(f2.leagueId, "coachingDraft");
    await enableFantasy(f2.leagueId, f2.users[0]!, true);
    for (const u of f2.users) await enroll(f2.leagueId, u);
    const s0 = await readState(f2.leagueId);
    const seasonOf = async () => (await pool.query(`SELECT season, status FROM fantasy_leagues WHERE league_id = $1`, [f2.leagueId])).rows[0];
    expect((await seasonOf()).season).toBe(s0.season);
    // the next NFL commit after the league's season rolls over (what the offseason does) re-binds the still-enrolling row
    await withLeague(f2.leagueId, async (loaded) => {
      (loaded.state as { season: number }).season = s0.season + 1;
      (loaded.state as { stage: string }).stage = "preseason";
      return { result: null, state: loaded.state };
    }, { actorUserId: f2.users[0]! });
    expect(await seasonOf()).toMatchObject({ season: s0.season + 1, status: "enrollment" });
  });

  maybe("a consumer that uses only the read interface: duplicates, out-of-order revisions and restarts all converge on the facts tables", async () => {
    // A stand-in for the wallet-side reader (which does not exist yet in #156): it sees ONLY readEvents and a cursor, keys every
    // fact by its logical id (league, season, kind, week, team), and keeps the highest revision. It computes no amount.
    type AnyFact = { kind: string; leagueId: string; season: number; week?: number; teamId: string; key: string; revision: number; supersedes: number | null; batchId: string; hundredths?: number; rank?: number; owner: { kind: string; userId?: string } };
    class Consumer {
      latest = new Map<string, AnyFact>();
      seen = new Set<string>();
      applied = 0;
      apply(facts: AnyFact[]) {
        for (const f of facts) {
          if (this.seen.has(f.key)) continue; // duplicate delivery
          this.seen.add(f.key);
          const logical = `${f.kind}|${f.leagueId}|${f.season}|${f.week ?? "-"}|${f.teamId}`;
          const cur = this.latest.get(logical);
          if (!cur || f.revision > cur.revision) this.latest.set(logical, f);
          this.applied++;
        }
      }
    }
    const all = await readEvents(fx.leagueId, 0, 500);
    const truth = new Map<string, AnyFact>();
    for (const f of await currentWeekFacts(fx.leagueId)) truth.set(`${f.kind}|${f.leagueId}|${f.season}|${f.week}|${f.teamId}`, f as never);
    for (const f of await currentSeasonFacts(fx.leagueId)) truth.set(`${f.kind}|${f.leagueId}|${f.season}|-|${f.teamId}`, f as never);
    const snapshot = (m: Map<string, AnyFact>) => [...m.entries()].map(([k, f]) => [k, f.key, f.revision]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

    const once = new Consumer();
    for (const e of all) once.apply(e.facts as never);
    expect(snapshot(once.latest)).toEqual(snapshot(truth)); // the outbox says exactly what the facts tables say

    const twice = new Consumer();
    for (const e of all) { twice.apply(e.facts as never); twice.apply(e.facts as never); } // every event delivered twice
    expect(snapshot(twice.latest)).toEqual(snapshot(once.latest));
    expect(twice.applied).toBe(once.applied);

    const reversed = new Consumer();
    for (const e of [...all].reverse()) reversed.apply(e.facts as never); // a revision arriving before its original
    expect(snapshot(reversed.latest)).toEqual(snapshot(once.latest));

    // restart recovery: read in pages, persist the cursor after each page, "crash" between pages, resume from the stored cursor only
    const crashy = new Consumer();
    let cursor = await getCursor("contract-consumer", fx.leagueId);
    expect(cursor).toBe(0);
    for (let round = 0; round < 100; round++) {
      const page = await readEvents(fx.leagueId, cursor, 7);
      if (page.length === 0) break;
      for (const e of page) crashy.apply(e.facts as never);
      if (round % 2 === 0) { // the cursor is saved only on even pages: the next odd page is re-read after the "restart" (duplicates)
        cursor = await advanceCursor("contract-consumer", fx.leagueId, page[page.length - 1]!.seq);
      } else {
        cursor = await getCursor("contract-consumer", fx.leagueId); // restart: forget everything but the stored cursor
      }
    }
    expect(snapshot(crashy.latest)).toEqual(snapshot(once.latest));
    expect(await getCursor("contract-consumer", fx.leagueId)).toBeLessThanOrEqual(all.length);

    // identities and AI exclusion hold in what a consumer receives
    for (const f of once.latest.values()) {
      expect(f.leagueId).toBe(fx.leagueId);
      if (f.owner.kind === "ai") expect("userId" in f.owner).toBe(false);
      if (f.owner.kind === "user") expect(typeof f.owner.userId).toBe("string");
    }
    // a superseded revision stays readable and is referenced
    const sample = all.flatMap((e) => e.facts as never as AnyFact[]).find((f) => f.revision === 2)!;
    expect(sample.supersedes).toBe(1);
    // reveal privacy: nothing from this interface is served to a client by any route
    const routes = (await import("node:fs")).readFileSync(new URL("../src/fantasy/routes.ts", import.meta.url), "utf8");
    expect(routes).not.toMatch(/facts\.js|readEvents|fantasy_events|fantasy_week_facts|fantasy_season_facts/);
  });

  maybe("rewards are off: no amount, wallet or grant exists anywhere in fantasy", async () => {
    expect(REWARDS_APPROVED).toBe(false);
    const f = (await currentSeasonFacts(fx.leagueId))[0]!;
    expect(Object.keys(f)).not.toContain("amount");
    expect(Object.keys(f)).not.toContain("entitlement");
  });

  maybe("account permissions", async () => {
    const outsider = `fb_perm_${stamp}`;
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1,$1,$1,'x','y')`, [outsider]);
    madeUsers.push(outsider);
    await expect(fantasyView(fx.leagueId, outsider)).rejects.toThrow(/not a member/);
    await expect(submitLineup(fx.leagueId, outsider, { blockFirst: 1, rev: 0, starters: {}, bench: [] })).rejects.toThrow(/not a member/);
    await expect(startDraft(fx.leagueId, fx.users[1]!)).rejects.toThrow(/Only the commissioner/);
    await expect(enableFantasy(fx.leagueId, fx.users[1]!, false)).rejects.toThrow(/Only the commissioner/);
    await expect(reconcileBlock(fx.leagueId, outsider, 1, "an outsider tries")).rejects.toThrow(/Only the commissioner/);
    const v = await view(fx, 1);
    expect(v.isCommissioner).toBe(false);
    // a submit for a locked block is refused for everybody, owner included
    await expect(submitLineup(fx.leagueId, fx.users[1]!, { blockFirst: 1, rev: 1, starters: {}, bench: [] })).rejects.toThrow();
  });

  maybe("ownership vs access: the account keeps its team across a leave, but every read and write needs a current seat", async () => {
    const u = fx.users[1]!;
    const teamBefore = (await pool.query(`SELECT team_id, user_id FROM fantasy_teams WHERE league_id = $1 AND user_id = $2`, [fx.leagueId, u])).rows[0];
    expect(teamBefore).toBeTruthy();
    await leaveLeague(fx.leagueId, u);
    await expect(fantasyView(fx.leagueId, u)).rejects.toThrow(/not a member/);
    await expect(submitLineup(fx.leagueId, u, { blockFirst: 1, rev: 0, starters: {}, bench: [] })).rejects.toThrow(/not a member/);
    await expect(setAutopilot(fx.leagueId, u, true)).rejects.toThrow(/not a member/);
    expect((await pool.query(`SELECT user_id FROM fantasy_teams WHERE league_id = $1 AND team_id = $2`, [fx.leagueId, teamBefore.team_id])).rows[0].user_id).toBe(u); // ownership kept
    const owned = (await currentWeekFacts(fx.leagueId)).filter((w) => w.teamId === teamBefore.team_id);
    expect(owned.length).toBe(18);
    expect(owned.every((w) => w.owner.kind === "user" && (w.owner as { userId: string }).userId === u)).toBe(true); // facts still name the account
    const back = await claimTeam(fx.leagueId, u, TEAMS[1]!);
    fx.gms[1] = back.gmId;
    expect((await fantasyView(fx.leagueId, u) as View).team?.id ?? teamBefore.team_id).toBeTruthy(); // access restored
  });

  maybe("season completion follows the league's own schedule length, not 18", async () => {
    const state = await readState(fx.leagueId);
    const run = async () => { const c = await pool.connect(); try { await c.query("BEGIN"); await onNflCommit(c, { leagueId: fx.leagueId, state }); await c.query("COMMIT"); } finally { c.release(); } };
    const wipe = async () => {
      await pool.query(`DELETE FROM fantasy_events WHERE league_id = $1 AND kind IN ('season.completed','season.revised')`, [fx.leagueId]);
      await pool.query(`DELETE FROM fantasy_season_facts WHERE league_id = $1`, [fx.leagueId]);
      await pool.query(`UPDATE fantasy_leagues SET completed_at = NULL, season_revision = 0 WHERE league_id = $1`, [fx.leagueId]);
    };
    await leaveLeague(fx.leagueId, fx.users[1]!); // a member who has left by the completing checkpoint
    await wipe();
    await pool.query(`DELETE FROM fantasy_week_facts WHERE league_id = $1 AND week >= 12`, [fx.leagueId]);
    await pool.query(`UPDATE fantasy_leagues SET plan = jsonb_set(plan, '{weeks}', '12') WHERE league_id = $1`, [fx.leagueId]);
    await run();
    expect((await pool.query(`SELECT completed_at FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].completed_at).toBeNull(); // week 12 has no facts: not complete
    await pool.query(`UPDATE fantasy_leagues SET plan = jsonb_set(plan, '{weeks}', '11') WHERE league_id = $1`, [fx.leagueId]);
    await run();
    await run(); // restart-safe
    expect((await pool.query(`SELECT completed_at FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].completed_at).not.toBeNull();
    const done = (await readEvents(fx.leagueId)).filter((e) => e.kind === "season.completed");
    expect(done).toHaveLength(1);
    expect(done[0]!.facts).toHaveLength(10);
    expect((done[0]!.facts as any[]).every((f) => f.visibleAt.week === 11)).toBe(true);
    const games = (done[0]!.facts as any[]).reduce((n, f) => n + f.wins + f.losses + f.ties, 0);
    expect(games).toBe(11 * 10); // 11 weeks of 5 matchups, two teams each: only the schedule's own weeks count
    const frozen = done[0]!.facts as any[];
    expect(frozen.find((f) => f.owner.userId === fx.users[0])!.memberAtCompletion).toBe(true);
    expect(frozen.find((f) => f.owner.userId === fx.users[1])!.memberAtCompletion).toBe(false); // left: resolved in the completing checkpoint and frozen
    expect(frozen.filter((f) => f.owner.kind === "ai").every((f) => f.memberAtCompletion === null)).toBe(true);
    await claimTeam(fx.leagueId, fx.users[1]!, TEAMS[1]!); // readmission later creates nothing: the stored fact is not touched
    expect((await currentSeasonFacts(fx.leagueId)).find((f) => f.owner.kind === "user" && f.owner.userId === fx.users[1])!.memberAtCompletion).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------
describe("a failed fantasy hook never loses a lock or a statistic, and recovery uses only checkpoint-time facts", () => {
  // Fault injection must be scoped to ONE league: CI runs test files in parallel against one database, and a table-wide trigger
  // would fail every other suite's fantasy hook while it is on. The league id is a trigger argument, so only its rows fail.
  const FAIL = `CREATE OR REPLACE FUNCTION fantasy_test_fail() RETURNS trigger AS $$ BEGIN IF NEW.league_id = TG_ARGV[0] THEN RAISE EXCEPTION 'injected fantasy failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`;
  const armed = new Set<string>();
  const trig = (leagueId: string) => `fantasy_test_fail_${leagueId.replace(/[^a-z0-9]/gi, "").slice(0, 24)}`;
  const failOn = async (leagueId: string) => { await pool.query(FAIL); armed.add(leagueId); await pool.query(`DROP TRIGGER IF EXISTS ${trig(leagueId)} ON fantasy_blocks`); await pool.query(`CREATE TRIGGER ${trig(leagueId)} BEFORE INSERT ON fantasy_blocks FOR EACH ROW EXECUTE FUNCTION fantasy_test_fail('${leagueId}')`); };
  const failOff = async (leagueId: string) => { await pool.query(`DROP TRIGGER IF EXISTS ${trig(leagueId)} ON fantasy_blocks`); armed.delete(leagueId); };
  afterAll(async () => { if (reachable) for (const id of [...armed]) await failOff(id).catch(() => {}); });

  maybe("the NFL commit lands; a lineup is refused while lock status is unknown; recovery locks from the journal, not from later facts", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fx = await makeLeague("fail", 2);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    await setStage(fx.leagueId, "preseason");
    await startDraft(fx.leagueId, fx.users[0]!);
    let guard = 0;
    while (await humanDraftTurn(fx)) if (++guard > 80) throw new Error("did not finish");
    expect((await view(fx, 0)).status).toBe("active");
    const open = await view(fx, 0);
    const lineup = open.lineup;
    let tamperedId = "";

    await failOn(fx.leagueId);
    try {
      const vBefore = await versionOf(fx.leagueId);
      await advance(fx, "preseason"); // plays block 1; the fantasy hook throws inside its savepoint
      expect(await versionOf(fx.leagueId)).not.toBe(vBefore);
      const s1 = await readState(fx.leagueId);
      expect(s1.games.filter((g) => g.phase === "REG" && g.played).length).toBeGreaterThan(30); // advancement was independent of fantasy
      expect((await pool.query(`SELECT 1 FROM fantasy_blocks WHERE league_id = $1`, [fx.leagueId])).rowCount).toBe(0);
      expect((await pool.query(`SELECT hook_version FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].hook_version).not.toBe(await versionOf(fx.leagueId));
      // the NFL block is committed but fantasy cannot confirm it: it must not accept a lineup it cannot place
      await expect(submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 1, rev: lineup.rev, starters: lineup.starters, bench: lineup.bench })).rejects.toThrow(/could not confirm/);

      // hindsight attempt: facts that came AFTER the checkpoint (a trade, a new injury, rewritten box-score totals)
      const j0 = JSON.parse(JSON.stringify((await journals(fx.leagueId))["1"]));
      const drafted = (await pool.query<{ player_id: string }>(`SELECT player_id FROM fantasy_picks WHERE league_id = $1`, [fx.leagueId])).rows.map((r) => r.player_id);
      const victim = drafted.find((id) => j0.teamOf[id] && s1.players[id]!.position === "WR")!;
      tamperedId = victim;
      const s2 = await readState(fx.leagueId);
      s2.players[victim]!.nfl_team = "NYG";
      s2.injuryLedger = { phase: "REG", fromWeek: 1, start: { [victim]: { status: { status: "out", weeks_out_est: [9, 9] } } } } as never;
      for (const w of Object.keys(s2.statLedger ?? {})) for (const pid of Object.keys(s2.statLedger![Number(w)]!)) (s2.statLedger![Number(w)]![pid] as any).recYds = 5000;
      await pool.query(`UPDATE league_state SET state = $2, version = version + 1 WHERE league_id = $1`, [fx.leagueId, JSON.stringify(s2)]);
    } finally { await failOff(fx.leagueId); }

    // the first fantasy call that can, catches up: the block is locked and the late lineup is refused as late
    await expect(submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 1, rev: lineup.rev, starters: lineup.starters, bench: lineup.bench })).rejects.toThrow(/has locked/);
    const blk = (await pool.query(`SELECT first_week, stats_ok, source, snapshot FROM fantasy_blocks WHERE league_id = $1`, [fx.leagueId])).rows;
    expect(blk).toHaveLength(1);
    expect(blk[0]).toMatchObject({ first_week: 1, stats_ok: true, source: "journal" });
    const j = (await journals(fx.leagueId))["1"]!;
    expect(tamperedId).toBeTruthy();
    expect(blk[0].snapshot.teamOf[tamperedId]).not.toBe("NYG"); // the trade came after the checkpoint
    expect(blk[0].snapshot.teamOf[tamperedId]).toBe(j.teamOf[tamperedId]);
    for (const [id, team] of Object.entries(blk[0].snapshot.teamOf)) expect(j.teamOf[id]).toBe(team); // teams as they stood at the checkpoint
    expect(blk[0].snapshot.out[tamperedId]).toBeUndefined(); // the later injury report is not the lock-point one
    for (const [id, weeks] of Object.entries(blk[0].snapshot.out)) expect(j.out[id]).toBe(weeks);
    const stats = await weekRows(fx.leagueId);
    expect(stats.length).toBeGreaterThan(20);
    expect(stats.every((r) => (r.stats.recYds ?? 0) < 400)).toBe(true); // never the rewritten totals
    for (const r of stats) expect(j.stats[String(r.week)]![r.player_id]).toEqual(r.stats); // exactly the journal
    expect((await pool.query(`SELECT count(*) AS n FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1`, [fx.leagueId])).rows[0].n).toBe("10");
    expect((await pool.query(`SELECT hook_version FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].hook_version).toBe(await versionOf(fx.leagueId));
    log.mockRestore();
  }, 600_000);

  maybe("the next NFL commit also repairs it, in block order, with nothing lost", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fx = await makeLeague("fail2", 2);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    await setStage(fx.leagueId, "preseason");
    await failOn(fx.leagueId);
    try { await playBlocksInOneTransaction(fx, [[1, 4]]); } finally { await failOff(fx.leagueId); }
    expect((await pool.query(`SELECT 1 FROM fantasy_blocks WHERE league_id = $1`, [fx.leagueId])).rowCount).toBe(0);
    await playBlocksInOneTransaction(fx, [[5, 9]]); // an ordinary later commit, hook healthy again
    const blocks = (await pool.query(`SELECT first_week, stats_ok FROM fantasy_blocks WHERE league_id = $1 ORDER BY 1`, [fx.leagueId])).rows;
    expect(blocks.map((b: any) => [b.first_week, b.stats_ok])).toEqual([[1, true], [5, true]]);
    expect([...new Set((await weekRows(fx.leagueId)).map((r) => r.week))]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    log.mockRestore();
  }, 600_000);
});

// ------------------------------------------------------------------------------------------------
describe("two players with one name on one team", () => {
  maybe("are not drafted, are never credited with each other's statistics, and are unavailable at lock", async () => {
    const fx = await makeLeague("same", 2);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    await setStage(fx.leagueId, "preseason");
    const s = await readState(fx.leagueId);
    const onTeam = (team: string, pos: string) => Object.values(s.players).filter((p) => p.nfl_team === team && !p.free_agent && !p.retired && p.position === pos).sort((a, b) => b.overall - a.overall);
    const [wrA, wrB] = onTeam("KC", "WR");
    wrB!.name = wrA!.name; // two WRs, one name
    await pool.query(`UPDATE league_state SET state = $2, version = version + 1 WHERE league_id = $1`, [fx.leagueId, JSON.stringify(s)]);
    await startDraft(fx.leagueId, fx.users[0]!);
    const poolIds = (await pool.query<{ player_id: string }>(`SELECT player_id FROM fantasy_players WHERE league_id = $1`, [fx.leagueId])).rows.map((r) => r.player_id);
    expect(poolIds).not.toContain(wrA!.id);
    expect(poolIds).not.toContain(wrB!.id);
    let guard = 0;
    while (await humanDraftTurn(fx)) if (++guard > 80) throw new Error("did not finish");

    // after the draft, a teammate who shares a DRAFTED quarterback's name appears (a signing, a rename)
    const s2 = await readState(fx.leagueId);
    const drafted = (await pool.query<{ player_id: string }>(`SELECT player_id FROM fantasy_picks WHERE league_id = $1`, [fx.leagueId])).rows.map((r) => r.player_id);
    const qb = drafted.map((id) => s2.players[id]!).filter((p) => p.position === "QB" && p.nfl_team && !p.nfl_team.startsWith("PS:") && (s2.depthChart[p.nfl_team]?.QB?.[0] ?? p.id) === p.id).sort((a, b) => b.overall - a.overall)[0]!; // a starter, so he certainly throws
    const twin = Object.values(s2.players).find((p) => p.nfl_team === qb.nfl_team && p.id !== qb.id && !p.free_agent && !p.retired && !drafted.includes(p.id) && p.position !== "QB")!;
    twin.name = qb.name;
    await pool.query(`UPDATE league_state SET state = $2, version = version + 1 WHERE league_id = $1`, [fx.leagueId, JSON.stringify(s2)]);
    await advance(fx, "preseason");

    const s3 = await readState(fx.leagueId);
    const ledgerSaw = Object.values(s3.statLedger!).some((w) => (w[qb.id]?.passYds ?? 0) > 0 || (w[twin.id]?.passYds ?? 0) > 0);
    expect(ledgerSaw).toBe(true); // the box score did produce a line under that name...
    const j = (await journals(fx.leagueId))["1"]!;
    expect(j.ambiguous).toContain(qb.id);
    const rows = await weekRows(fx.leagueId);
    expect(rows.filter((r) => r.player_id === qb.id || r.player_id === twin.id)).toEqual([]); // ...and fantasy credited it to nobody
    const snap = (await pool.query(`SELECT snapshot FROM fantasy_blocks WHERE league_id = $1 AND first_week = 1`, [fx.leagueId])).rows[0].snapshot;
    expect(snap.ambiguous).toContain(qb.id);
    expect(unavailableReason(snap, qb.id, 1)).toBe("ambiguous");
    // the owner's own roster view carries the flag (an AI manager's roster is not shown to anyone's roster tab)
    const owner = (await pool.query<{ team_id: string }>(`SELECT team_id FROM fantasy_picks WHERE league_id = $1 AND player_id = $2`, [fx.leagueId, qb.id])).rows[0]!.team_id;
    const ownerIdx = fx.users.findIndex((u) => `u-${u}` === owner);
    if (ownerIdx >= 0) expect((await view(fx, ownerIdx)).roster.find((r: any) => r.id === qb.id)?.ambiguous).toBe(true);
  }, 600_000);
});

// ------------------------------------------------------------------------------------------------
describe("the checkpoint journal is private and optional", () => {
  maybe("a league that never switches fantasy on stores no journal; one that does keeps it out of the NFL document", async () => {
    const fx = await makeLeague("nojournal", 1);
    await setStage(fx.leagueId, "preseason");
    await playBlocksInOneTransaction(fx, [[1, 4]]);
    const s = await readState(fx.leagueId);
    expect(fantasyKeys(s)).toEqual([]);
    expect(Object.keys(await journals(fx.leagueId))).toEqual([]);
    const fx2 = await makeLeague("journal", 1);
    await enableFantasy(fx2.leagueId, fx2.users[0]!, true);
    await setStage(fx2.leagueId, "preseason");
    await playBlocksInOneTransaction(fx2, [[1, 4]]);
    const s2 = await readState(fx2.leagueId);
    expect(Object.keys(await journals(fx2.leagueId))).toEqual(["1"]);
    expect(fantasyKeys(s2)).toEqual([]); // the capture is taken off the state before it is written
    expect(JSON.stringify(s2)).not.toMatch(/fantasyCapture|fantasyJournal|fantasyFootball/);
    expect((await journals(fx2.leagueId))["1"]!.weeks).toEqual([1, 2, 3, 4]);
  }, 300_000);

  maybe("fantasy's own actions never write the NFL document: enable, enroll, autopilot, lineup edits, corrections", async () => {
    const fx = await makeLeague("inert", 2);
    await setStage(fx.leagueId, "preseason");
    const snapNfl = async () => (await pool.query<{ v: string; h: string }>(`SELECT version::text AS v, md5(state::text) AS h FROM league_state WHERE league_id = $1`, [fx.leagueId])).rows[0]!;
    const a = await snapNfl();
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    await expect(enableFantasy(fx.leagueId, fx.users[1]!, true)).rejects.toThrow(/Only the commissioner/);
    await enableFantasy(fx.leagueId, fx.users[0]!, false);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    await setAutopilot(fx.leagueId, fx.users[1]!, true);
    await setAutopilot(fx.leagueId, fx.users[1]!, false);
    const b = await snapNfl();
    expect(b).toEqual(a); // not one byte of the document, and not the version (which is what a prepared block is checked against)
    expect((await pool.query(`SELECT hook_version FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].hook_version).toBe(a.v);
  }, 120_000);


});

// ------------------------------------------------------------------------------------------------
describe("a draft that cannot finish, and a competition that can no longer be the size it was set up as", () => {
  const rows = async (q: string, leagueId: string) => (await pool.query(q, [leagueId])).rows;

  maybe("a draft that runs out of legal picks is closed with its reason: picks kept, no rollback, the NFL advance lands, and nothing later re-drives it", async () => {
    const f = await makeLeague("stuck", 2);
    await setStage(f.leagueId, "preseason");
    await enableFantasy(f.leagueId, f.users[0]!, true);
    for (const u of f.users) await enroll(f.leagueId, u);
    expect((await startDraft(f.leagueId, f.users[0]!)).started).toBe(true);
    const picksBefore = await rows(`SELECT pick_no, team_id, player_id, source FROM fantasy_picks WHERE league_id = $1 ORDER BY pick_no`, f.leagueId);
    // sabotage the pool the draft reads (its own copy): no receivers or tight ends left, so the rosters that still need them cannot be filled
    const removedRows = (await pool.query(`DELETE FROM fantasy_players WHERE league_id = $1 AND position IN ('WR','TE') AND player_id NOT IN (SELECT player_id FROM fantasy_picks WHERE league_id = $1) RETURNING *`, [f.leagueId])).rows;
    expect(removedRows.length).toBeGreaterThan(0);
    const v0 = Number(await versionOf(f.leagueId));
    await playBlocksInOneTransaction(f, [[1, 4]]); // the NFL advance whose hook finishes the draft by rule, and gets stuck

    const league = (await rows(`SELECT status, note, team_count, hook_version FROM fantasy_leagues WHERE league_id = $1`, f.leagueId))[0];
    expect(league.status).toBe("closed");
    expect(league.note).toMatch(/could not be completed \(no legal pick for .* at pick \d+\) after \d+ of 120 picks/);
    expect(league.team_count).toBe(10); // closed, never shrunk
    const picksAfter = await rows(`SELECT pick_no, team_id, player_id, source FROM fantasy_picks WHERE league_id = $1 ORDER BY pick_no`, f.leagueId);
    expect(picksAfter.length).toBeGreaterThanOrEqual(picksBefore.length);
    expect(picksAfter.length).toBeLessThan(120);
    expect(picksAfter.slice(0, picksBefore.length)).toEqual(picksBefore); // the picks that were made are exactly as they were
    // the NFL side advanced regardless, and the hook is not left failing: its version is the live one
    const s1 = await readState(f.leagueId);
    expect([...new Set(s1.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week))].sort()).toEqual([1, 2, 3, 4]);
    expect(Number(await versionOf(f.leagueId))).toBeGreaterThan(v0);
    expect(league.hook_version).toBe(await versionOf(f.leagueId));
    for (const t of ["fantasy_blocks", "fantasy_lineups", "fantasy_week_facts", "fantasy_season_facts", "fantasy_events"]) {
      expect((await rows(`SELECT 1 FROM ${t} WHERE league_id = $1`, f.leagueId)).length, t).toBe(0); // nothing was locked, scored or published
    }
    // the checkpoint journal is written with the NFL commit, before any hook: block 1's inputs were kept as they were at that checkpoint
    const journalBefore = await rows(`SELECT block_first, entry FROM fantasy_journal WHERE league_id = $1 ORDER BY block_first`, f.leagueId);
    expect(journalBefore.map((r: any) => r.block_first)).toEqual([1]);
    // the screen reads it without throwing
    const view: any = await fantasyView(f.leagueId, f.users[0]!);
    expect(view.status).toBe("closed");
    expect(view.note).toBe(league.note);

    // RECOVERY USES NO LATER INPUT: the missing players come back, then advance again and settle the draft: it stays closed with the same picks
    for (const r of removedRows) { // the missing players come back: a later input that must NOT be used to redo or complete the closed draft
      await pool.query(`INSERT INTO fantasy_players (league_id, player_id, name, position, age, team, overall, career_ppg) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [r.league_id, r.player_id, r.name, r.position, r.age, r.team, r.overall, r.career_ppg]);
    }
    await playBlocksInOneTransaction(f, [[5, 9]]);
    await settleDraft(f.leagueId);
    const again = (await rows(`SELECT status, note FROM fantasy_leagues WHERE league_id = $1`, f.leagueId))[0];
    expect(again).toEqual({ status: "closed", note: league.note });
    expect(await rows(`SELECT pick_no, team_id, player_id, source FROM fantasy_picks WHERE league_id = $1 ORDER BY pick_no`, f.leagueId)).toEqual(picksAfter);
    expect((await rows(`SELECT 1 FROM fantasy_blocks WHERE league_id = $1`, f.leagueId)).length).toBe(0);
    // block 1's journal row is exactly what was captured at its own checkpoint (a later block adds its own row; it never rewrites an earlier one)
    expect((await rows(`SELECT block_first, entry FROM fantasy_journal WHERE league_id = $1 AND block_first = 1`, f.leagueId))).toEqual(journalBefore);
  });

  maybe("a league that can no longer support its competition size closes at the draft instead of shrinking it", async () => {
    const f = await makeLeague("shrink", 2);
    await setStage(f.leagueId, "preseason");
    await enableFantasy(f.leagueId, f.users[0]!, true);
    for (const u of f.users) await enroll(f.leagueId, u);
    expect((await rows(`SELECT team_count FROM fantasy_leagues WHERE league_id = $1`, f.leagueId))[0].team_count).toBe(10);
    // before the draft starts, the NFL teams lose their players (all but six teams' worth): the pool can now support only six fantasy teams
    const s = await readState(f.leagueId);
    const keep = new Set(Object.keys(s.teams).slice(0, 6));
    for (const p of Object.values(s.players)) if (p.nfl_team && !keep.has(p.nfl_team)) { p.nfl_team = "FA"; p.free_agent = true; }
    await pool.query(`UPDATE league_state SET state = $2, version = version + 1 WHERE league_id = $1`, [f.leagueId, JSON.stringify(s)]);
    await playBlocksInOneTransaction(f, [[1, 4]]);
    const league = (await rows(`SELECT status, note, team_count FROM fantasy_leagues WHERE league_id = $1`, f.leagueId))[0];
    expect(league.status).toBe("closed");
    expect(league.note).toMatch(/can now support only 6 fantasy teams, fewer than the 10 it was set up for/);
    expect(league.team_count).toBe(10); // the stored size is never rewritten
    expect((await rows(`SELECT 1 FROM fantasy_teams WHERE league_id = $1 AND kind = 'ai'`, f.leagueId)).length).toBe(0); // no AI fillers, no draft, no picks
    expect((await rows(`SELECT 1 FROM fantasy_picks WHERE league_id = $1`, f.leagueId)).length).toBe(0);
  });
});
