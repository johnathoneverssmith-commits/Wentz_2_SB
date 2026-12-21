/**
 * Fantasy football (prototype): persistence, authority and the NFL-checkpoint hook.
 *
 * Concurrency model. Fantasy lives in its own tables and never writes `league_state`, so it cannot bump
 * a league version, invalidate a prepared block, or wake every open tab. A fantasy WRITE takes
 *   1. `league_state ... FOR SHARE`   (blocks while NFL advancement holds its FOR UPDATE, and makes the
 *      advancement wait for an in-flight fantasy write: that is what orders a lineup against a lock), then
 *   2. `fantasy_leagues ... FOR UPDATE` (serialises fantasy writers against each other).
 * The NFL-transaction hook takes the same two in the same order (it already holds the first), so there is
 * no deadlock. A lineup is therefore either committed before the block's commit, or refused after it:
 * never half of each.
 *
 * Reads take no lock.
 */
import { randomInt } from "node:crypto";
import type pg from "pg";

import type { LeagueState } from "@/domain";
import { seasonShape } from "@/state/leagueFormat.ts";
import { segmentEndsFor } from "@/state/seasonSegments.ts";

import { ActionError, onLeagueTransaction, pool } from "../db.js";
import {
  AI_MANAGERS,
  NEUTRAL_STYLE,
  chooseDraftPick,
  managerByKey,
  projection,
  publicPlayerOf,
  replacementLevels,
  type PublicPlayer,
} from "./ai.js";
import { carriedLineup, defaultLineup, type LockSnapshot } from "./lineup.js";
import {
  FANTASY_TEAMS,
  MAX_HUMANS,
  ROSTER_SIZE,
  TOTAL_PICKS,
  countsOf,
  pickIsLegal,
  rosterNeeds,
  seededShuffle,
  snakeSlot,
  validateLineup,
  type FantasyPos,
  type Lineup,
  type PosCounts,
} from "./rules.js";
import { buildSchedule, computeStandings } from "./schedule.js";
import { SCORING, SUPPORTED_STAT_KEYS, UNSUPPORTED_CATEGORIES, pickSupported, type FantasyStatLine } from "./scoring.js";
import { lineupKey, scoreSeason, type BlockInput } from "./season.js";

// ---------------------------------------------------------------------------------------------
// stages

/** Enrollment may be opened any time before the regular season. */
const ENROLL_STAGES = new Set([
  "setup", "fantasyDraft", "fantasyDraftSummary", "coachingDraft", "coachingDraftSummary", "freeAgency",
  "freeAgencySummary", "trainingCamp", "trainingCampResults", "hoodedFigureEncounter", "coachingHiring",
  "preseason", "leagueDevelopments",
]);
/** The fantasy draft may start once NFL rosters are reconciled (the free-agency summary is the check) and the pool is set. */
const DRAFT_STAGES = new Set(["trainingCamp", "trainingCampResults", "hoodedFigureEncounter", "coachingHiring", "preseason", "leagueDevelopments"]);

/** Pool caps keep the stored pool, and every response that carries it, bounded. */
const POOL_CAPS: Record<FantasyPos, number> = { QB: 36, RB: 72, WR: 96, TE: 40 };

export const RULES_TEXT = {
  teams: `Ten fantasy teams: every enrolled participant (up to ${MAX_HUMANS}, one team per account) plus named AI managers filling the rest.`,
  limit: `A league can hold at most ${MAX_HUMANS} human fantasy teams. Enrollment is first come, first served; the ${MAX_HUMANS + 1}th person is told so, never silently left out.`,
  roster: `12 players: QB, 2 RB, 2 WR, TE and a FLEX (RB/WR/TE) start; 5 sit on the bench. No kickers or defenses. Each NFL player is on one fantasy roster.`,
  scoring: `Half-PPR. 1 pt / 25 pass yds, 4 per pass TD, -2 per INT; 1 pt / 10 rush or receiving yds, 6 per TD; 0.5 per catch. Fractions are kept. Regular-season games only.`,
  unsupported: UNSUPPORTED_CATEGORIES.map((u) => `${u.label}: ${u.why}`),
  lineup: `You set one lineup per simulation block; it applies to every NFL week of that block. It locks when the block's games are committed (the same checkpoint as the NFL advance). Until then you may change it freely; after it, a submission is refused.`,
  substitution: `For a bye, or a starter officially OUT at that lock, the first bench player (in your priority order) who is available and eligible for that slot steps in. Nothing is decided from results: a starter who is healthy at lock stays in even if he is hurt or scores 0 later. No eligible substitute: the slot scores 0.`,
  autopilot: `If you submit nothing before a lock, your last lineup is carried over (or a default one is built) and the team shows "autopilot". Submit before the next lock, or press Resume, to take control again. You may also switch autopilot on yourself. A team whose owner leaves the league is run by autopilot and stays theirs: it is never given to someone else, and they get it back if they rejoin.`,
  draftCompletion: `The draft runs as a separate activity and never holds up the NFL season. If it is unfinished when the regular season is advanced into, the server finishes it at that moment: every remaining pick is made by autopick (best legal player by public value) so every team has a complete, usable roster before the first lock.`,
  standings: `Ranked by win percentage (a tie is half a win), then points scored, then head-to-head when exactly two teams are still level and have met, then the lower draft slot.`,
  privacy: `Scores for a week appear only after you have revealed that NFL week, exactly like game results.`,
};

// ---------------------------------------------------------------------------------------------
// types

interface FantasyRow {
  league_id: string;
  season: number;
  status: "enrollment" | "drafting" | "active" | "closed";
  draft_seed: string | null;
  draft_completion: string | null;
  pick_no: number;
  pick_deadline: Date | null;
  plan: { ends: number[]; weeks: number } | null;
  note: string | null;
}

interface TeamRow {
  team_id: string;
  kind: "human" | "ai";
  user_id: string | null;
  manager_key: string | null;
  name: string;
  slot: number | null;
  autopilot: boolean;
  autopilot_note: string | null;
}

interface PoolRow {
  player_id: string;
  name: string;
  position: FantasyPos;
  age: number;
  team: string;
  overall: number;
  career_ppg: number | null;
}

const toPublic = (r: PoolRow): PublicPlayer => ({ id: r.player_id, name: r.name, position: r.position, age: r.age, team: r.team, overall: r.overall, careerPpg: r.career_ppg });

interface LeagueInfo {
  season: number;
  stage: string;
  paused: boolean;
  pickTimeoutHours: number;
}

// ---------------------------------------------------------------------------------------------
// transactions

/** One fantasy write: league_state FOR SHARE, then the fantasy row FOR UPDATE. */
export async function fantasyTx<T>(leagueId: string, fn: (c: pg.PoolClient, info: LeagueInfo, f: FantasyRow | null) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = 20000");
    const r = await c.query<{ season: number; stage: string; paused: boolean; pick_timeout_hours: number }>(
      `SELECT s.season, s.stage, (s.state->'pause') IS NOT NULL AND (s.state->'pause') <> 'null'::jsonb AS paused, l.pick_timeout_hours
         FROM league_state s JOIN leagues l ON l.id = s.league_id WHERE s.league_id = $1 FOR SHARE OF s`,
      [leagueId],
    );
    const row = r.rows[0];
    if (!row) throw new ActionError("No such league.", 404);
    const f = await c.query<FantasyRow>(`SELECT * FROM fantasy_leagues WHERE league_id = $1 FOR UPDATE`, [leagueId]);
    const out = await fn(c, { season: row.season, stage: row.stage, paused: row.paused, pickTimeoutHours: row.pick_timeout_hours }, f.rows[0] ?? null);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    if (err instanceof Error && /lock timeout|canceling statement/i.test(err.message)) {
      throw new ActionError("The league is busy right now (a block may be playing). Nothing was saved; try again in a moment.", 503);
    }
    throw err;
  } finally {
    c.release();
  }
}

async function membership(c: Pick<pg.Pool, "query">, leagueId: string, userId: string): Promise<{ member: boolean; gmId: string | null }> {
  const r = await c.query<{ gm_id: string | null; commissioner: string }>(
    `SELECT f.gm_id, l.commissioner FROM leagues l
       LEFT JOIN franchises f ON f.league_id = l.id AND f.user_id = $2 AND f.team_code NOT LIKE 'unclaimed:%'
      WHERE l.id = $1 AND l.archived_at IS NULL`,
    [leagueId, userId],
  );
  const row = r.rows[0];
  if (!row) return { member: false, gmId: null };
  return { member: !!row.gm_id || row.commissioner === userId, gmId: row.gm_id };
}

async function requireMember(c: Pick<pg.Pool, "query">, leagueId: string, userId: string): Promise<{ gmId: string | null }> {
  const m = await membership(c, leagueId, userId);
  if (!m.member) throw new ActionError("You are not a member of this league.", 403);
  return { gmId: m.gmId };
}

async function currentMemberIds(c: Pick<pg.Pool, "query">, leagueId: string): Promise<Set<string>> {
  const r = await c.query<{ user_id: string }>(
    `SELECT user_id FROM franchises WHERE league_id = $1 AND user_id IS NOT NULL AND team_code NOT LIKE 'unclaimed:%'
     UNION SELECT commissioner FROM leagues WHERE id = $1`,
    [leagueId],
  );
  return new Set(r.rows.map((x) => x.user_id));
}

const refusePaused = (info: LeagueInfo) => {
  if (info.paused) throw new ActionError("The commissioner has paused this league, so nothing was changed. It resumes when they do.", 423);
};

// ---------------------------------------------------------------------------------------------
// enable / enroll

export async function enableFantasy(leagueId: string, userId: string, on: boolean): Promise<{ ok: true }> {
  return fantasyTx(leagueId, async (c, info, f) => {
    const lg = await c.query<{ commissioner: string }>(`SELECT commissioner FROM leagues WHERE id = $1`, [leagueId]);
    if (lg.rows[0]?.commissioner !== userId) throw new ActionError("Only the commissioner can turn fantasy football on or off.", 403);
    refusePaused(info);
    if (!on) {
      if (f && f.status !== "enrollment") throw new ActionError("The fantasy draft has started, so it can no longer be switched off this season. It simply ends with the season.", 409);
      if (f) await c.query(`DELETE FROM fantasy_leagues WHERE league_id = $1`, [leagueId]);
      return { ok: true } as const;
    }
    if (f && f.season === info.season) return { ok: true } as const; // idempotent
    if (!ENROLL_STAGES.has(info.stage)) {
      throw new ActionError("Fantasy football can only be switched on before the regular season starts. Try again in the next preseason.", 409);
    }
    if (f) await c.query(`DELETE FROM fantasy_leagues WHERE league_id = $1`, [leagueId]); // last season's, finished
    await c.query(`INSERT INTO fantasy_leagues (league_id, season, status) VALUES ($1, $2, 'enrollment')`, [leagueId, info.season]);
    return { ok: true } as const;
  });
}

export async function enroll(leagueId: string, userId: string): Promise<{ ok: true; teamId: string }> {
  return fantasyTx(leagueId, async (c, info, f) => {
    if (!f) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    refusePaused(info);
    await requireMember(c, leagueId, userId);
    const teamId = `u-${userId}`;
    const mine = await c.query(`SELECT 1 FROM fantasy_teams WHERE league_id = $1 AND user_id = $2`, [leagueId, userId]);
    if (mine.rowCount) return { ok: true, teamId } as const;
    if (f.status !== "enrollment") {
      throw new ActionError("Enrollment closed when the fantasy draft started. Participation is frozen for the season.", 409);
    }
    const n = await c.query<{ n: string }>(`SELECT count(*) AS n FROM fantasy_teams WHERE league_id = $1 AND kind = 'human'`, [leagueId]);
    if (Number(n.rows[0]!.n) >= MAX_HUMANS) {
      throw new ActionError(
        `This competition already has ${MAX_HUMANS} human fantasy teams, the most it can hold (it is a ${FANTASY_TEAMS}-team league). You were not enrolled.`,
        409,
      );
    }
    const u = await c.query<{ name: string }>(`SELECT name FROM users WHERE id = $1`, [userId]);
    await c.query(`INSERT INTO fantasy_teams (league_id, team_id, kind, user_id, name) VALUES ($1, $2, 'human', $3, $4)`, [
      leagueId, teamId, userId, `${u.rows[0]?.name ?? "Manager"}'s team`,
    ]);
    return { ok: true, teamId } as const;
  });
}

export async function withdraw(leagueId: string, userId: string): Promise<{ ok: true }> {
  return fantasyTx(leagueId, async (c, _info, f) => {
    if (!f) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    if (f.status !== "enrollment") throw new ActionError("The draft has started, so participation is frozen. Switch your team to autopilot instead.", 409);
    await c.query(`DELETE FROM fantasy_teams WHERE league_id = $1 AND user_id = $2`, [leagueId, userId]);
    return { ok: true } as const;
  });
}

export async function setAutopilot(leagueId: string, userId: string, on: boolean): Promise<{ ok: true }> {
  return fantasyTx(leagueId, async (c, info, f) => {
    if (!f) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    refusePaused(info);
    await requireMember(c, leagueId, userId);
    const r = await c.query(
      `UPDATE fantasy_teams SET autopilot = $3, autopilot_note = $4 WHERE league_id = $1 AND user_id = $2`,
      [leagueId, userId, on, on ? "You switched autopilot on." : null],
    );
    if (!r.rowCount) throw new ActionError("You are not enrolled in this league's fantasy football.", 404);
    return { ok: true } as const;
  });
}

// ---------------------------------------------------------------------------------------------
// the plan and the pool

export function blockPlan(state: Pick<LeagueState, "config" | "teams">): { ends: number[]; weeks: number } {
  const shape = seasonShape(state);
  const ends = segmentEndsFor(shape) ?? [shape.deadlineWeek, shape.regularSeasonWeeks];
  return { ends: [...new Set(ends)].sort((a, b) => a - b), weeks: shape.regularSeasonWeeks };
}

export function planBlocks(plan: { ends: number[] }): { first: number; last: number }[] {
  let first = 1;
  return plan.ends.map((last) => {
    const b = { first, last };
    first = last + 1;
    return b;
  });
}

/** The league's fantasy-eligible players as the public sees them, bounded per position. */
export function buildPool(state: LeagueState): PublicPlayer[] {
  const out: PublicPlayer[] = [];
  for (const p of Object.values(state.players)) {
    if (p.retired || p.free_agent || !p.nfl_team || p.nfl_team.startsWith("PS:")) continue;
    const pub = publicPlayerOf(p as Parameters<typeof publicPlayerOf>[0]);
    if (pub) out.push(pub);
  }
  const byPos = new Map<string, PublicPlayer[]>();
  for (const p of out) (byPos.get(p.position) ?? byPos.set(p.position, []).get(p.position)!).push(p);
  const kept: PublicPlayer[] = [];
  for (const [pos, list] of byPos) {
    list.sort((a, b) => projection(b) - projection(a) || a.id.localeCompare(b.id));
    kept.push(...list.slice(0, POOL_CAPS[pos as FantasyPos]));
  }
  return kept;
}

// ---------------------------------------------------------------------------------------------
// the draft

interface DraftCtx {
  c: pg.PoolClient;
  leagueId: string;
  f: FantasyRow;
  teams: TeamRow[];
  bySlot: Map<number, TeamRow>;
  pool: Map<string, PublicPlayer>;
  picked: Set<string>;
  roster: Map<string, { ids: string[]; counts: PosCounts }>;
  repl: Record<FantasyPos, number>;
}

async function loadDraft(c: pg.PoolClient, leagueId: string, f: FantasyRow): Promise<DraftCtx> {
  const teams = (await c.query<TeamRow>(`SELECT team_id, kind, user_id, manager_key, name, slot, autopilot, autopilot_note FROM fantasy_teams WHERE league_id = $1 ORDER BY slot NULLS LAST, team_id`, [leagueId])).rows;
  const pool_ = (await c.query<PoolRow>(`SELECT player_id, name, position, age, team, overall, career_ppg FROM fantasy_players WHERE league_id = $1`, [leagueId])).rows.map(toPublic);
  const picks = (await c.query<{ team_id: string; player_id: string }>(`SELECT team_id, player_id FROM fantasy_picks WHERE league_id = $1 ORDER BY pick_no`, [leagueId])).rows;
  const pool = new Map(pool_.map((p) => [p.id, p]));
  const roster = new Map<string, { ids: string[]; counts: PosCounts }>();
  for (const t of teams) roster.set(t.team_id, { ids: [], counts: countsOf([]) });
  const picked = new Set<string>();
  for (const pk of picks) {
    picked.add(pk.player_id);
    const r = roster.get(pk.team_id)!;
    r.ids.push(pk.player_id);
    const pos = pool.get(pk.player_id)?.position;
    if (pos) r.counts[pos]++;
  }
  return { c, leagueId, f, teams, bySlot: new Map(teams.filter((t) => t.slot !== null).map((t) => [t.slot!, t])), pool, picked, roster, repl: replacementLevels(pool_) };
}

/**
 * THE one validation and write path for a draft pick: human picks, AI picks, autopicks and the
 * regular-season completion rule all end here. Refuses out-of-turn, taken, unknown and positionally
 * unusable picks; the UNIQUE constraints on (league, pick_no) and (league, player) are the backstop.
 */
async function applyPick(d: DraftCtx, teamId: string, playerId: string, source: "human" | "ai" | "autopick" | "rule", pickHours: number): Promise<void> {
  const f = d.f;
  if (f.status !== "drafting") throw new ActionError("The fantasy draft is not running.", 409);
  if (f.pick_no >= TOTAL_PICKS) throw new ActionError("The fantasy draft is complete.", 409);
  const onClock = d.bySlot.get(snakeSlot(f.pick_no).slot);
  if (!onClock || onClock.team_id !== teamId) throw new ActionError("It is not that team's turn to pick.", 409);
  const player = d.pool.get(playerId);
  if (!player) throw new ActionError("That player is not in this draft's pool.", 404);
  if (d.picked.has(playerId)) throw new ActionError("That player has already been drafted.", 409);
  const r = d.roster.get(teamId)!;
  const legal = pickIsLegal(r.counts, r.ids.length, player.position);
  if (!legal.ok) throw new ActionError(legal.reason, 409);
  await d.c.query(`INSERT INTO fantasy_picks (league_id, pick_no, team_id, player_id, source) VALUES ($1, $2, $3, $4, $5)`, [d.leagueId, f.pick_no, teamId, playerId, source]);
  d.picked.add(playerId);
  r.ids.push(playerId);
  r.counts[player.position]++;
  f.pick_no++;
  const done = f.pick_no >= TOTAL_PICKS;
  if (done) f.status = "active";
  f.pick_deadline = done ? null : new Date(Date.now() + pickHours * 3600_000);
  await d.c.query(`UPDATE fantasy_leagues SET pick_no = $2, status = $3, pick_deadline = $4 WHERE league_id = $1`, [d.leagueId, f.pick_no, f.status, f.pick_deadline]);
}

/** The best legal available player for whoever is on the clock, by manager style. Never mutates. */
function chooseFor(d: DraftCtx, team: TeamRow): PublicPlayer | null {
  const r = d.roster.get(team.team_id)!;
  const style = team.kind === "ai" ? managerByKey(team.manager_key) : NEUTRAL_STYLE;
  const available = [...d.pool.values()].filter((p) => !d.picked.has(p.id));
  return chooseDraftPick(available, style, r.counts, r.ids.length, { leagueId: d.leagueId, season: d.f.season, pickNo: d.f.pick_no }, d.repl);
}

/**
 * Make every pick that is due. AI teams (and human teams on autopilot, or whose owner has left the league)
 * pick at once; a human team on the clock picks when its deadline passes; `force` (the regular-season
 * completion rule) finishes everything.
 */
async function advanceDraft(d: DraftCtx, members: Set<string>, opts: { now: Date; force: boolean; pickHours: number }): Promise<number> {
  let made = 0;
  while (d.f.status === "drafting" && d.f.pick_no < TOTAL_PICKS) {
    const team = d.bySlot.get(snakeSlot(d.f.pick_no).slot);
    if (!team) throw new Error("draft slot has no team");
    const humanControls = team.kind === "human" && !team.autopilot && !!team.user_id && members.has(team.user_id);
    let source: "ai" | "autopick" | "rule";
    if (!humanControls) source = team.kind === "ai" ? "ai" : "autopick";
    else if (opts.force) source = "rule";
    else if (d.f.pick_deadline && d.f.pick_deadline <= opts.now) {
      source = "autopick";
      await d.c.query(
        `UPDATE fantasy_teams SET autopilot = TRUE, autopilot_note = $3 WHERE league_id = $1 AND team_id = $2`,
        [d.leagueId, team.team_id, "Missed the draft clock, so autopick took over. Press Resume to take your picks back."],
      );
      team.autopilot = true;
    } else break;
    const pick = chooseFor(d, team);
    if (!pick) throw new Error(`no legal pick for ${team.team_id} at ${d.f.pick_no}`);
    await applyPick(d, team.team_id, pick.id, source, opts.pickHours);
    made++;
  }
  if (d.f.status === "active" && !d.f.draft_completion) {
    d.f.draft_completion = opts.force ? "rule" : "draft";
    await d.c.query(`UPDATE fantasy_leagues SET draft_completion = $2 WHERE league_id = $1`, [d.leagueId, d.f.draft_completion]);
  }
  return made;
}

/** Freeze participation, fill with AI managers, set the seeded order, snapshot the pool, and run due picks. */
async function beginDraft(c: pg.PoolClient, leagueId: string, f: FantasyRow, state: LeagueState, pickHours: number): Promise<"started" | "no-humans"> {
  const humans = (await c.query<{ team_id: string }>(`SELECT team_id FROM fantasy_teams WHERE league_id = $1 AND kind = 'human' ORDER BY enrolled_at, team_id`, [leagueId])).rows;
  if (humans.length === 0) {
    await c.query(`UPDATE fantasy_leagues SET status = 'closed', note = 'Nobody enrolled before the draft, so there is no fantasy competition this season.' WHERE league_id = $1`, [leagueId]);
    f.status = "closed";
    return "no-humans";
  }
  for (let i = 0; i < FANTASY_TEAMS - humans.length; i++) {
    const m = AI_MANAGERS[i]!;
    await c.query(`INSERT INTO fantasy_teams (league_id, team_id, kind, manager_key, name) VALUES ($1, $2, 'ai', $3, $4)`, [leagueId, `ai-${i + 1}`, m.key, m.name]);
  }
  const ids = [...humans.map((h) => h.team_id), ...Array.from({ length: FANTASY_TEAMS - humans.length }, (_, i) => `ai-${i + 1}`)];
  // the order is drawn ONCE, here, from a private seed that is stored and never sent; a retry reads it back
  const seed = randomInt(1, 2 ** 31 - 1);
  const order = seededShuffle(ids, seed);
  for (let slot = 0; slot < order.length; slot++) {
    await c.query(`UPDATE fantasy_teams SET slot = $3 WHERE league_id = $1 AND team_id = $2`, [leagueId, order[slot], slot]);
  }
  for (const p of buildPool(state)) {
    await c.query(
      `INSERT INTO fantasy_players (league_id, player_id, name, position, age, team, overall, career_ppg) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [leagueId, p.id, p.name, p.position, p.age, p.team, p.overall, p.careerPpg],
    );
  }
  const plan = blockPlan(state);
  const deadline = new Date(Date.now() + pickHours * 3600_000);
  await c.query(`UPDATE fantasy_leagues SET status = 'drafting', draft_seed = $2, plan = $3, pick_no = 0, pick_deadline = $4 WHERE league_id = $1`, [leagueId, seed, plan, deadline]);
  f.status = "drafting";
  f.pick_no = 0;
  f.pick_deadline = deadline;
  f.plan = plan;
  return "started";
}

async function loadLeagueState(c: Pick<pg.Pool, "query">, leagueId: string): Promise<LeagueState> {
  const r = await c.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId]);
  return r.rows[0]!.state;
}

export async function startDraft(leagueId: string, userId: string): Promise<{ ok: true; started: boolean }> {
  return fantasyTx(leagueId, async (c, info, f) => {
    if (!f) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    const lg = await c.query<{ commissioner: string }>(`SELECT commissioner FROM leagues WHERE id = $1`, [leagueId]);
    if (lg.rows[0]?.commissioner !== userId) throw new ActionError("Only the commissioner can start the fantasy draft.", 403);
    refusePaused(info);
    if (f.status !== "enrollment") return { ok: true, started: false } as const; // idempotent
    if (!DRAFT_STAGES.has(info.stage)) {
      throw new ActionError("The fantasy draft starts after NFL rosters are set (training camp or later), so every player is already on his team.", 409);
    }
    const state = await loadLeagueState(c, leagueId);
    const result = await beginDraft(c, leagueId, f, state, info.pickTimeoutHours);
    if (result === "started") {
      const d = await loadDraft(c, leagueId, f);
      await advanceDraft(d, await currentMemberIds(c, leagueId), { now: new Date(), force: false, pickHours: info.pickTimeoutHours });
    }
    return { ok: true, started: result === "started" } as const;
  });
}

/** A human's pick. `pickNo` is the turn token they saw; a stale or repeated one is refused (or, if it is exactly what was already done, acknowledged). */
export async function humanPick(leagueId: string, userId: string, playerId: string, pickNo: number): Promise<{ ok: true; duplicate?: boolean }> {
  return fantasyTx(leagueId, async (c, info, f) => {
    if (!f) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    refusePaused(info);
    await requireMember(c, leagueId, userId);
    const me = (await c.query<TeamRow>(`SELECT team_id, kind, user_id, manager_key, name, slot, autopilot, autopilot_note FROM fantasy_teams WHERE league_id = $1 AND user_id = $2`, [leagueId, userId])).rows[0];
    if (!me) throw new ActionError("You are not enrolled in this league's fantasy football.", 404);
    if (f.status !== "drafting") {
      const prior = await c.query(`SELECT 1 FROM fantasy_picks WHERE league_id = $1 AND pick_no = $2 AND team_id = $3 AND player_id = $4`, [leagueId, pickNo, me.team_id, playerId]);
      if (prior.rowCount) return { ok: true, duplicate: true } as const;
      throw new ActionError("The fantasy draft is not running.", 409);
    }
    // first make any pick that was already due, so "whose turn is it" is answered from a settled draft
    const d = await loadDraft(c, leagueId, f);
    await advanceDraft(d, await currentMemberIds(c, leagueId), { now: new Date(), force: false, pickHours: info.pickTimeoutHours });
    if (f.pick_no !== pickNo) {
      const prior = await c.query(`SELECT 1 FROM fantasy_picks WHERE league_id = $1 AND pick_no = $2 AND team_id = $3 AND player_id = $4`, [leagueId, pickNo, me.team_id, playerId]);
      if (prior.rowCount) return { ok: true, duplicate: true } as const;
      throw new ActionError("The draft moved on while you were deciding — reload to see the current turn.", 409);
    }
    await applyPick(d, me.team_id, playerId, "human", info.pickTimeoutHours);
    // the AI teams that follow pick immediately
    await advanceDraft(d, await currentMemberIds(c, leagueId), { now: new Date(), force: false, pickHours: info.pickTimeoutHours });
    return { ok: true } as const;
  });
}

/** Make due picks (AI turns, expired human clocks) on demand; called lazily by reads' write companion and by the sweep route. */
export async function settleDraft(leagueId: string): Promise<number> {
  return fantasyTx(leagueId, async (c, info, f) => {
    if (!f || f.status !== "drafting" || info.paused) return 0;
    const d = await loadDraft(c, leagueId, f);
    return advanceDraft(d, await currentMemberIds(c, leagueId), { now: new Date(), force: false, pickHours: info.pickTimeoutHours });
  });
}

// ---------------------------------------------------------------------------------------------
// the NFL checkpoint hook: lock blocks, capture statistics, finish the draft by rule

function regSeasonStarted(state: LeagueState): boolean {
  return state.games.some((g) => g.phase === "REG" && g.played);
}

export function buildLockSnapshot(state: LeagueState, block: { first: number; last: number }, poolIds: readonly string[]): { snapshot: LockSnapshot; injuriesKnown: boolean } {
  const teamOf: Record<string, string> = {};
  for (const id of poolIds) {
    const p = state.players[id];
    if (p && !p.retired && !p.free_agent && p.nfl_team && !p.nfl_team.startsWith("PS:")) teamOf[id] = p.nfl_team;
  }
  const byes: Record<string, number[]> = {};
  for (let w = block.first; w <= block.last; w++) {
    const playing = new Set<string>();
    for (const g of state.schedule) if (g.phase === "REG" && g.week === w) { playing.add(g.homeTeam); playing.add(g.awayTeam); }
    for (const code of Object.keys(state.teams)) if (!playing.has(code)) (byes[code] ??= []).push(w);
  }
  // The injury report at the START of this block (`snapshotInjuries` ran before any of its games): the lock point.
  const ledger = state.injuryLedger;
  const injuriesKnown = !!ledger && ledger.phase === "REG" && ledger.fromWeek === block.first;
  const out: Record<string, number> = {};
  if (injuriesKnown) {
    for (const id of poolIds) {
      const st = ledger!.start[id]?.status;
      if (st && st.status === "out") out[id] = Math.max(1, st.weeks_out_est?.[1] ?? 1);
    }
  }
  return { snapshot: { first: block.first, last: block.last, teamOf, byes, out }, injuriesKnown };
}

async function captureBlock(c: pg.PoolClient, leagueId: string, state: LeagueState, block: { first: number; last: number }, poolIds: string[]): Promise<boolean> {
  const { snapshot } = buildLockSnapshot(state, block, poolIds);
  const ledger = state.statLedger ?? {};
  const weeksPresent = Object.keys(ledger).map(Number).filter((w) => w >= block.first && w <= block.last);
  const statsOk = weeksPresent.length > 0;
  const ids = new Set(poolIds);
  if (statsOk) {
    for (const w of weeksPresent) {
      for (const [pid, line] of Object.entries(ledger[w]!)) {
        if (!ids.has(pid)) continue;
        const stats = pickSupported(line as unknown as Record<string, unknown>);
        if (Object.keys(stats).length === 0) continue;
        // first write wins: a replayed snapshot cannot change a score
        await c.query(`INSERT INTO fantasy_week_stats (league_id, week, player_id, stats) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [leagueId, w, pid, stats]);
      }
    }
  }
  await c.query(
    `INSERT INTO fantasy_blocks (league_id, first_week, last_week, snapshot, stats_ok) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [leagueId, block.first, block.last, snapshot, statsOk],
  );
  await finalizeLineups(c, leagueId, block.first, snapshot);
  return statsOk;
}

/** At the lock, every team gets a lineup: its owner's if submitted, else carried over / built by the default rule. */
async function finalizeLineups(c: pg.PoolClient, leagueId: string, blockFirst: number, snapshot: LockSnapshot): Promise<void> {
  const teams = (await c.query<TeamRow>(`SELECT team_id, kind, user_id, manager_key, name, slot, autopilot, autopilot_note FROM fantasy_teams WHERE league_id = $1`, [leagueId])).rows;
  const pool_ = (await c.query<PoolRow>(`SELECT player_id, name, position, age, team, overall, career_ppg FROM fantasy_players WHERE league_id = $1`, [leagueId])).rows;
  const byId = new Map(pool_.map((p) => [p.player_id, p]));
  const picks = (await c.query<{ team_id: string; player_id: string }>(`SELECT team_id, player_id FROM fantasy_picks WHERE league_id = $1`, [leagueId])).rows;
  const rosterOf = new Map<string, string[]>();
  for (const pk of picks) (rosterOf.get(pk.team_id) ?? rosterOf.set(pk.team_id, []).get(pk.team_id)!).push(pk.player_id);
  const existing = new Set((await c.query<{ team_id: string }>(`SELECT team_id FROM fantasy_lineups WHERE league_id = $1 AND block_first = $2`, [leagueId, blockFirst])).rows.map((r) => r.team_id));
  for (const t of teams) {
    if (existing.has(t.team_id)) continue;
    const ids = rosterOf.get(t.team_id) ?? [];
    const idSet = new Set(ids);
    const roster = ids.map((id) => ({ id, position: byId.get(id)!.position, value: projection(toPublic(byId.get(id)!)) }));
    let lineup: Lineup | null = null;
    if (t.kind === "human") {
      // nothing was submitted before the lock: the owner's most recent lineup is carried over if it is still usable
      const prev = await c.query<{ starters: Lineup["starters"]; bench: string[] }>(
        `SELECT starters, bench FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first < $3 ORDER BY block_first DESC LIMIT 1`,
        [leagueId, t.team_id, blockFirst],
      );
      lineup = carriedLineup(prev.rows[0] ?? null, idSet);
    }
    lineup ??= defaultLineup(roster, snapshot);
    await c.query(
      `INSERT INTO fantasy_lineups (league_id, team_id, block_first, starters, bench, source) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [leagueId, t.team_id, blockFirst, JSON.stringify(lineup.starters), JSON.stringify(lineup.bench), t.kind === "ai" ? "ai" : "autopilot"],
    );
  }
}

/**
 * Runs inside the NFL league transaction, after the league row is written (see `onLeagueTransaction`).
 * Cheap: a lookup, then work only when the regular season has started and a block has just been committed.
 */
export async function onNflCommit(c: pg.PoolClient, ctx: { leagueId: string; state: LeagueState }): Promise<void> {
  const fr = await c.query<FantasyRow>(`SELECT * FROM fantasy_leagues WHERE league_id = $1 FOR UPDATE`, [ctx.leagueId]);
  const f = fr.rows[0];
  if (!f || f.status === "closed" || f.season !== ctx.state.season) return;
  if (!regSeasonStarted(ctx.state)) return;
  const hours = (await c.query<{ pick_timeout_hours: number }>(`SELECT pick_timeout_hours FROM leagues WHERE id = $1`, [ctx.leagueId])).rows[0]?.pick_timeout_hours ?? 12;
  // the completion rule: the regular season has been advanced into, so the draft is over now
  if (f.status === "enrollment") {
    if ((await beginDraft(c, ctx.leagueId, f, ctx.state, hours)) === "no-humans") return;
  }
  if (f.status === "drafting") {
    const d = await loadDraft(c, ctx.leagueId, f);
    await advanceDraft(d, await currentMemberIds(c, ctx.leagueId), { now: new Date(), force: true, pickHours: hours });
  }
  if (f.status !== "active") return;
  const plan = f.plan ?? blockPlan(ctx.state);
  const played = new Set(ctx.state.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week));
  const locked = new Set((await c.query<{ first_week: number }>(`SELECT first_week FROM fantasy_blocks WHERE league_id = $1`, [ctx.leagueId])).rows.map((r) => r.first_week));
  const poolIds = (await c.query<{ player_id: string }>(`SELECT player_id FROM fantasy_players WHERE league_id = $1`, [ctx.leagueId])).rows.map((r) => r.player_id);
  for (const b of planBlocks(plan)) {
    if (locked.has(b.first) || !played.has(b.first)) continue;
    await captureBlock(c, ctx.leagueId, ctx.state, b, poolIds);
  }
}

let hooked = false;
/** Idempotent; the server imports this module once and the hook is installed once. */
export function installFantasyHook(): void {
  if (hooked) return;
  hooked = true;
  onLeagueTransaction((c, ctx) => onNflCommit(c, ctx));
}
installFantasyHook();

// ---------------------------------------------------------------------------------------------
// lineups

export async function submitLineup(
  leagueId: string,
  userId: string,
  input: { blockFirst: number; rev: number; starters: Lineup["starters"]; bench: string[] },
): Promise<{ ok: true; rev: number; unchanged?: boolean }> {
  return fantasyTx(leagueId, async (c, info, f) => {
    if (!f) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    refusePaused(info);
    await requireMember(c, leagueId, userId);
    const me = (await c.query<TeamRow>(`SELECT team_id, kind, user_id, manager_key, name, slot, autopilot, autopilot_note FROM fantasy_teams WHERE league_id = $1 AND user_id = $2`, [leagueId, userId])).rows[0];
    if (!me) throw new ActionError("You are not enrolled in this league's fantasy football.", 404);
    if (f.status !== "active") throw new ActionError("Lineups open when the fantasy draft is complete.", 409);
    const plan = f.plan!;
    const locked = new Set((await c.query<{ first_week: number }>(`SELECT first_week FROM fantasy_blocks WHERE league_id = $1`, [leagueId])).rows.map((r) => r.first_week));
    const open = planBlocks(plan).find((b) => !locked.has(b.first));
    if (!open) throw new ActionError("The regular season is over; there is no lineup left to set.", 409);
    if (input.blockFirst !== open.first) {
      if (locked.has(input.blockFirst)) {
        throw new ActionError(`That block (weeks ${input.blockFirst}-${plan.ends.find((e) => e >= input.blockFirst)}) has locked: its games are already committed, so the lineup can no longer change.`, 409);
      }
      throw new ActionError(`Lineups are set one block at a time; the open one starts at week ${open.first}.`, 409);
    }
    const ros = (await c.query<{ player_id: string; position: string }>(
      `SELECT k.player_id, p.position FROM fantasy_picks k JOIN fantasy_players p ON p.league_id = k.league_id AND p.player_id = k.player_id WHERE k.league_id = $1 AND k.team_id = $2`,
      [leagueId, me.team_id],
    )).rows;
    const check = validateLineup({ starters: input.starters, bench: input.bench }, new Map(ros.map((r) => [r.player_id, r.position])));
    if (!check.ok) throw new ActionError(check.reason, 400);
    const cur = (await c.query<{ rev: number; starters: Lineup["starters"]; bench: string[]; source: string }>(
      `SELECT rev, starters, bench, source FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first = $3`,
      [leagueId, me.team_id, open.first],
    )).rows[0];
    const curRev = cur?.rev ?? 0;
    const same = cur && JSON.stringify(cur.starters) === JSON.stringify(input.starters) && JSON.stringify(cur.bench) === JSON.stringify(input.bench);
    if (input.rev !== curRev) {
      if (same && input.rev === curRev - 1) return { ok: true, rev: curRev, unchanged: true } as const; // a retried submit that already landed
      throw new ActionError("Your lineup changed elsewhere (another tab or device) — reload before saving.", 409);
    }
    if (same && cur.source === "human") return { ok: true, rev: curRev, unchanged: true } as const;
    const next = curRev + 1;
    await c.query(
      `INSERT INTO fantasy_lineups (league_id, team_id, block_first, starters, bench, rev, source) VALUES ($1,$2,$3,$4,$5,$6,'human')
       ON CONFLICT (league_id, team_id, block_first) DO UPDATE SET starters = $4, bench = $5, rev = $6, source = 'human', updated_at = now()`,
      [leagueId, me.team_id, open.first, JSON.stringify(input.starters), JSON.stringify(input.bench), next],
    );
    // submitting is taking control: the missed-lock autopilot note clears (an explicit autopilot switch stays until Resume)
    await c.query(`UPDATE fantasy_teams SET autopilot_note = NULL WHERE league_id = $1 AND team_id = $2 AND autopilot = FALSE`, [leagueId, me.team_id]);
    return { ok: true, rev: next } as const;
  });
}

/**
 * Lineups for a not-yet-locked block that the owner has not set: nothing is stored until they save or the lock
 * builds one. The view shows the would-be lineup (carried or default) so the page is never empty.
 */
async function draftLineupFor(c: Pick<pg.Pool, "query">, leagueId: string, teamId: string, blockFirst: number, roster: PoolRow[]): Promise<Lineup> {
  const prev = await c.query<{ starters: Lineup["starters"]; bench: string[] }>(
    `SELECT starters, bench FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first < $3 ORDER BY block_first DESC LIMIT 1`,
    [leagueId, teamId, blockFirst],
  );
  const carried = carriedLineup(prev.rows[0] ?? null, new Set(roster.map((r) => r.player_id)));
  if (carried) return carried;
  const first = blockFirst;
  const snap: LockSnapshot = { first, last: first, teamOf: Object.fromEntries(roster.map((r) => [r.player_id, r.team])), byes: {}, out: {} };
  return defaultLineup(roster.map((r) => ({ id: r.player_id, position: r.position, value: projection(toPublic(r)) })), snap);
}

// ---------------------------------------------------------------------------------------------
// the view

export async function fantasyView(leagueId: string, userId: string, weekParam?: number): Promise<unknown> {
  const { gmId } = await requireMember(pool, leagueId, userId);
  const ls = await pool.query<{ season: number; stage: string; revealed: string | null }>(
    `SELECT season, stage, state #>> ARRAY['reveal','regularWeek',$2::text] AS revealed FROM league_state WHERE league_id = $1`,
    [leagueId, gmId ?? ""],
  );
  const lrow = ls.rows[0];
  if (!lrow) throw new ActionError("No such league.", 404);
  const fr = await pool.query<FantasyRow>(`SELECT * FROM fantasy_leagues WHERE league_id = $1`, [leagueId]);
  const f = fr.rows[0];
  const base = { rules: RULES_TEXT, scoring: SCORING.map((s) => ({ label: s.label })), season: lrow.season };
  if (!f) {
    const lg = await pool.query<{ commissioner: string }>(`SELECT commissioner FROM leagues WHERE id = $1`, [leagueId]);
    return { enabled: false, isCommissioner: lg.rows[0]?.commissioner === userId, canEnable: ENROLL_STAGES.has(lrow.stage), ...base };
  }
  const lg = await pool.query<{ commissioner: string }>(`SELECT commissioner FROM leagues WHERE id = $1`, [leagueId]);
  const teams = (await pool.query<TeamRow & { owner: string | null }>(
    `SELECT t.team_id, t.kind, t.user_id, t.manager_key, t.name, t.slot, t.autopilot, t.autopilot_note, u.name AS owner
       FROM fantasy_teams t LEFT JOIN users u ON u.id = t.user_id WHERE t.league_id = $1 ORDER BY t.slot NULLS LAST, t.enrolled_at, t.team_id`,
    [leagueId],
  )).rows;
  const members = await currentMemberIds(pool, leagueId);
  const me = teams.find((t) => t.user_id === userId) ?? null;
  const humans = teams.filter((t) => t.kind === "human").length;
  const revealed = Math.max(0, Number(lrow.revealed ?? 0));
  const view: Record<string, unknown> = {
    enabled: true,
    ...base,
    status: f.status,
    note: f.note,
    isCommissioner: lg.rows[0]?.commissioner === userId,
    capacity: { humans, max: MAX_HUMANS, aiFilled: f.status === "enrollment" ? Math.max(0, FANTASY_TEAMS - humans) : teams.filter((t) => t.kind === "ai").length, total: FANTASY_TEAMS },
    canStartDraft: f.status === "enrollment" && DRAFT_STAGES.has(lrow.stage) && humans > 0,
    draftCompletion: f.draft_completion,
    you: me && { teamId: me.team_id, autopilot: me.autopilot, note: me.autopilot_note },
    teams: teams.map((t) => ({
      teamId: t.team_id, name: t.name, kind: t.kind, slot: t.slot,
      owner: t.kind === "human" ? t.owner : null,
      blurb: t.kind === "ai" ? managerByKey(t.manager_key).blurb : null,
      // autopilot is public: it is how a league knows a team is not being managed
      autopilot: t.kind === "human" && (t.autopilot || !t.user_id || !members.has(t.user_id)),
    })),
  };
  if (f.status === "enrollment") {
    view.canEnroll = !me && humans < MAX_HUMANS;
    view.full = !me && humans >= MAX_HUMANS;
    return view;
  }
  if (f.status === "closed") return view;

  // draft board
  const poolRows = (await pool.query<PoolRow>(`SELECT player_id, name, position, age, team, overall, career_ppg FROM fantasy_players WHERE league_id = $1`, [leagueId])).rows;
  const poolById = new Map(poolRows.map((p) => [p.player_id, p]));
  const picks = (await pool.query<{ pick_no: number; team_id: string; player_id: string; source: string }>(`SELECT pick_no, team_id, player_id, source FROM fantasy_picks WHERE league_id = $1 ORDER BY pick_no`, [leagueId])).rows;
  const taken = new Set(picks.map((p) => p.player_id));
  const bySlot = new Map(teams.map((t) => [t.slot, t]));
  const onClockTeam = f.pick_no < TOTAL_PICKS ? bySlot.get(snakeSlot(f.pick_no).slot) : undefined;
  const myPicks = me ? picks.filter((p) => p.team_id === me.team_id).map((p) => poolById.get(p.player_id)!) : [];
  const myCounts = countsOf(myPicks.map((p) => p.position));
  view.draft = {
    pickNo: f.pick_no,
    total: TOTAL_PICKS,
    round: Math.min(ROSTER_SIZE, snakeSlot(Math.min(f.pick_no, TOTAL_PICKS - 1)).round),
    onClock: onClockTeam ? { teamId: onClockTeam.team_id, name: onClockTeam.name } : null,
    deadline: f.pick_deadline,
    yourTurn: !!(me && onClockTeam && onClockTeam.team_id === me.team_id && f.status === "drafting"),
    needs: me ? rosterNeeds(myCounts, myPicks.length) : [],
    picks: picks.map((p) => ({ pickNo: p.pick_no, teamId: p.team_id, playerId: p.player_id, name: poolById.get(p.player_id)?.name, position: poolById.get(p.player_id)?.position, team: poolById.get(p.player_id)?.team, source: p.source })),
    available: f.status === "drafting"
      ? poolRows.filter((p) => !taken.has(p.player_id)).map((p) => ({ id: p.player_id, name: p.name, position: p.position, team: p.team, age: p.age, overall: p.overall, projection: Math.round(projection(toPublic(p)) * 10) / 10 }))
      : [],
  };
  if (f.status === "drafting") return view;

  // blocks, lineup, matchups
  const plan = f.plan!;
  const blockRows = (await pool.query<{ first_week: number; last_week: number; snapshot: BlockInput["snapshot"]; stats_ok: boolean }>(`SELECT first_week, last_week, snapshot, stats_ok FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [leagueId])).rows;
  const lockedFirsts = new Set(blockRows.map((b) => b.first_week));
  const open = planBlocks(plan).find((b) => !lockedFirsts.has(b.first)) ?? null;
  view.blocks = planBlocks(plan).map((b) => ({ ...b, locked: lockedFirsts.has(b.first) }));
  view.nextLock = open && { first: open.first, last: open.last, rule: `Locks the moment the NFL block for weeks ${open.first}–${open.last} is committed (the advance that plays it).` };
  if (me) {
    const roster = picks.filter((p) => p.team_id === me.team_id).map((p) => poolById.get(p.player_id)!);
    // the NFL team he is on NOW (as of the latest lock), not the one he was on when the draft pool was frozen
    const latest = blockRows[blockRows.length - 1]?.snapshot;
    view.roster = roster.map((p) => ({ id: p.player_id, name: p.name, position: p.position, team: latest ? latest.teamOf[p.player_id] ?? "—" : p.team }));
    if (open) {
      const cur = (await pool.query<{ starters: Lineup["starters"]; bench: string[]; rev: number; source: string }>(`SELECT starters, bench, rev, source FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first = $3`, [leagueId, me.team_id, open.first])).rows[0];
      const lineup = cur ?? { ...(await draftLineupFor(pool, leagueId, me.team_id, open.first, roster)), rev: 0, source: "suggested" };
      view.lineup = { blockFirst: open.first, blockLast: open.last, rev: cur?.rev ?? 0, starters: lineup.starters, bench: lineup.bench, source: cur?.source ?? "suggested", editable: true };
    }
    const lastLocked = blockRows[blockRows.length - 1];
    const lastLineup = lastLocked && (await pool.query<{ source: string }>(`SELECT source FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first = $3`, [leagueId, me.team_id, lastLocked.first_week])).rows[0];
    view.you = { ...(view.you as object), autopilotNow: me.autopilot || !members.has(userId) || lastLineup?.source === "autopilot" };
  }

  // results: only weeks this viewer has revealed, and only locked blocks
  const slotToTeam = new Map(teams.filter((t) => t.slot !== null).map((t) => [t.slot!, t.team_id]));
  const lineupRows = (await pool.query<{ team_id: string; block_first: number; starters: Lineup["starters"]; bench: string[]; source: string }>(`SELECT team_id, block_first, starters, bench, source FROM fantasy_lineups WHERE league_id = $1`, [leagueId])).rows;
  const lineups = new Map(lineupRows.map((l) => [lineupKey(l.team_id, l.block_first), { starters: l.starters, bench: l.bench }]));
  const statRows = revealed > 0
    ? (await pool.query<{ week: number; player_id: string; stats: FantasyStatLine }>(`SELECT week, player_id, stats FROM fantasy_week_stats WHERE league_id = $1 AND week <= $2`, [leagueId, revealed])).rows
    : [];
  const stats = new Map<number, Map<string, FantasyStatLine>>();
  for (const r of statRows) (stats.get(r.week) ?? stats.set(r.week, new Map()).get(r.week)!).set(r.player_id, r.stats);
  const positionOf = new Map(poolRows.map((p) => [p.player_id, p.position]));
  const blocks: BlockInput[] = blockRows.map((b) => ({ first: b.first_week, last: b.last_week, snapshot: b.snapshot, statsOk: b.stats_ok }));
  const schedule = buildSchedule(plan.weeks);
  const { results, weekResults } = scoreSeason({ schedule, teamIdOfSlot: slotToTeam, lineups, blocks, stats, positionOf }, revealed);
  const standings = computeStandings(teams.filter((t) => t.slot !== null).map((t) => t.slot!), weekResults);
  const nameOfSlot = new Map(teams.map((t) => [t.slot, t.name]));
  view.revealedThrough = revealed;
  view.standings = standings.map((s) => ({ ...s, name: nameOfSlot.get(s.slot), teamId: slotToTeam.get(s.slot) }));
  const scoredWeeks = [...new Set(results.map((r) => r.week))].sort((a, b) => a - b);
  const week = weekParam && scoredWeeks.includes(weekParam) ? weekParam : scoredWeeks[scoredWeeks.length - 1] ?? null;
  view.weeks = scoredWeeks;
  view.unscoredNote = blockRows.some((b) => !b.stats_ok) ? "Some weeks have no stored statistics and are left unscored; nothing is estimated." : null;
  const mySlot = me?.slot ?? null;
  const nm = (p: string | null) => (p ? poolById.get(p)?.name ?? p : null);
  const shape = (tw: (typeof results)[number]["home"]) => ({
    slot: tw.slot, teamId: slotToTeam.get(tw.slot), name: nameOfSlot.get(tw.slot), hundredths: tw.hundredths,
    slots: tw.slots.map((s) => ({ slot: s.slot, named: nm(s.named || null), player: nm(s.playerId), position: s.playerId ? poolById.get(s.playerId)?.position : null, substituted: s.substituted, note: s.note, hundredths: s.score?.hundredths ?? 0, rows: s.score?.rows ?? [] })),
  });
  view.week = week;
  view.matchups = week === null ? [] : results.filter((r) => r.week === week).map((r) => ({
    week: r.week, mine: mySlot !== null && (r.home.slot === mySlot || r.away.slot === mySlot), home: shape(r.home), away: shape(r.away),
  }));
  return view;
}

// ---------------------------------------------------------------------------------------------
// test/ops helpers

export const _internals = { SUPPORTED_STAT_KEYS };
