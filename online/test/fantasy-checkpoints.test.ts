import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { LeagueState } from "@/domain";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { pool, withLeague } from "../src/db.js";
import { claimTeam, createOnlineLeague, leaveLeague } from "../src/leagues.js";
import { readyUp } from "../src/phases.js";
import { runBlockJob } from "../src/blockJobs.js";
import { enableFantasy, enroll, fantasyView, finalFacts, humanPick, onNflCommit, processCheckpoints, reconcileBlock, setAutopilot, settleDraft, startDraft, submitLineup, withdraw } from "../src/fantasy/store.js";
import { journalOf, stripFantasyJournal } from "../src/fantasy/journal.js";
import { REWARDS_APPROVED, settleRewards } from "../src/fantasy/rewards.js";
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
    expect((s0 as any).fantasyFootball).toMatchObject({ season: s0.season });
    for (const p of Object.values(s0.players)) before[p.id] = supportedOf((p as any).season_stats);
    await playBlocksInOneTransaction(fx, BLOCKS);

    const s1 = await readState(fx.leagueId);
    expect(Object.keys(journalOf(s1)!.blocks).sort()).toEqual(["1", "10", "14", "5"]);
    const blocks = (await pool.query(`SELECT first_week, last_week, stats_ok, source FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [fx.leagueId])).rows;
    expect(blocks.map((b: any) => [b.first_week, b.last_week, b.stats_ok, b.source])).toEqual(BLOCKS.map(([a, b]) => [a, b, true, "journal"]));
    const rows = await weekRows(fx.leagueId);
    expect([...new Set(rows.map((r) => r.week))]).toEqual(Array.from({ length: 18 }, (_, i) => i + 1)); // the EARLIER weeks are retained
    // independent oracle: the sum of a player's weekly rows is exactly what the engine's cumulative season total grew by
    const ambiguous = new Set(Object.values(journalOf(s1)!.blocks).flatMap((b) => b.ambiguous));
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

  maybe("finality is reveal-safe: nothing is visible or payable before the weeks are revealed", async () => {
    let v = await view(fx, 0);
    expect(v.seasonComplete).toBe(false);
    expect(v.matchups).toEqual([]);
    expect(v.standings.every((s: any) => s.wins === 0 && s.losses === 0)).toBe(true);
    const f0 = await finalFacts(fx.leagueId);
    expect(f0.payableThrough).toBe(0);
    expect(f0.weeks.length).toBe(180);
    expect(f0.weeks.every((w) => !w.payable)).toBe(true);
    expect(f0.seasons).toHaveLength(10);
    expect(new Set(f0.weeks.map((w) => w.key)).size).toBe(180); // a key per (league, season, week, team, revision)
    expect(f0.weeks.every((w) => w.human === (w.userId !== null))).toBe(true);
    expect(f0.weeks.filter((w) => !w.human)).toHaveLength(8 * 18); // AI teams: flagged, no wallet owner
    await revealThrough(fx, 0, 18); // only ONE of the two enrolled accounts has watched
    expect((await finalFacts(fx.leagueId)).payableThrough).toBe(0);
    v = await view(fx, 1);
    expect(v.seasonComplete).toBe(false); // the other account has watched nothing
    await revealThrough(fx, 1, 9);
    expect((await finalFacts(fx.leagueId)).payableThrough).toBe(9);
    await revealThrough(fx, 1, 18);
    const f1 = await finalFacts(fx.leagueId);
    expect(f1.payableThrough).toBe(18);
    expect(f1.weeks.every((w) => w.payable) && f1.seasons.every((s) => s.payable)).toBe(true);
    v = await view(fx, 0);
    expect(v.seasonComplete).toBe(true);
    expect(v.matchups.length).toBe(5);
    expect(v.matchups[0]).toMatchObject({ final: true, revision: 1 });
    expect(v.standings).toHaveLength(10);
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
  });

  maybe("an audited correction: commissioner only, re-derived from the committed block, revision bumped, new reward key", async () => {
    const wk = (await weekRows(fx.leagueId)).find((r) => r.week <= 4 && (r.stats.recYds ?? 0) > 0)!;
    const keys0 = new Set((await finalFacts(fx.leagueId)).weeks.map((w) => w.key));
    await expect(reconcileBlock(fx.leagueId, fx.users[1]!, 1, "not allowed")).rejects.toThrow(/Only the commissioner/);
    await expect(reconcileBlock(fx.leagueId, fx.users[0]!, 1, "x")).rejects.toThrow(/audited/);
    await expect(reconcileBlock(fx.leagueId, fx.users[0]!, 3, "no such block")).rejects.toThrow(/not been locked/);
    expect(await reconcileBlock(fx.leagueId, fx.users[0]!, 1, "nothing differs yet")).toMatchObject({ changed: 0, revision: 1 });
    await pool.query(`UPDATE fantasy_week_stats SET stats = jsonb_set(stats, '{recYds}', '9999') WHERE league_id = $1 AND week = $2 AND player_id = $3`, [fx.leagueId, wk.week, wk.player_id]); // damage
    expect(await reconcileBlock(fx.leagueId, fx.users[0]!, 1, "restore after a bad write")).toMatchObject({ changed: 1, revision: 2 });
    expect((await weekRows(fx.leagueId)).find((r) => r.week === wk.week && r.player_id === wk.player_id)!.stats).toEqual(wk.stats); // back to what the block produced
    const audit = (await pool.query(`SELECT old_stats, new_stats, revision, reason, actor FROM fantasy_corrections WHERE league_id = $1`, [fx.leagueId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ revision: 2, reason: "restore after a bad write", actor: fx.users[0] });
    expect(audit[0].old_stats.recYds).toBe(9999);
    const facts = await finalFacts(fx.leagueId);
    const w1 = facts.weeks.filter((w) => w.week <= 4);
    expect(w1.every((w) => w.revision === 2 && w.key.endsWith(":r2"))).toBe(true);
    expect(facts.weeks.filter((w) => w.week > 4).every((w) => w.revision === 1)).toBe(true);
    expect(w1.some((w) => keys0.has(w.key))).toBe(false); // a correction never reuses an old key
    expect(await reconcileBlock(fx.leagueId, fx.users[0]!, 1, "again, nothing differs")).toMatchObject({ changed: 0, revision: 2 });
  });

  maybe("rewards are off: the wallet port is never called, whatever it is handed", async () => {
    expect(REWARDS_APPROVED).toBe(false);
    const grants: unknown[] = [];
    const facts = await finalFacts(fx.leagueId);
    const out = await settleRewards({ grant: async (r) => { grants.push(r); return { applied: true }; } }, [...facts.weeks, ...facts.seasons], () => 100);
    expect(out.granted).toBe(0);
    expect(out.skipped).toMatch(/not enabled/);
    expect(grants).toEqual([]);
    expect(Object.keys(facts.seasons[0]!)).not.toContain("amount");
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
      const j0 = JSON.parse(JSON.stringify(journalOf(s1)!.blocks["1"]));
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
    const j = journalOf(await readState(fx.leagueId))!.blocks["1"]!;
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
    const j = journalOf(s3)!.blocks["1"]!;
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
  maybe("a league that never switches fantasy on carries no journal, and the client view drops it", async () => {
    const fx = await makeLeague("nojournal", 1);
    await setStage(fx.leagueId, "preseason");
    await playBlocksInOneTransaction(fx, [[1, 4]]);
    const s = await readState(fx.leagueId);
    expect((s as any).fantasyJournal).toBeUndefined();
    expect((s as any).fantasyFootball).toBeUndefined();
    const fx2 = await makeLeague("journal", 1);
    await enableFantasy(fx2.leagueId, fx2.users[0]!, true);
    await setStage(fx2.leagueId, "preseason");
    await playBlocksInOneTransaction(fx2, [[1, 4]]);
    const s2 = await readState(fx2.leagueId);
    expect(journalOf(s2)).not.toBeNull();
    stripFantasyJournal(s2);
    expect(JSON.stringify(s2)).not.toContain("fantasyJournal");
  }, 300_000);
});
