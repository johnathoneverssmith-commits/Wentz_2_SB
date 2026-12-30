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
import { isHumansOnly, seasonShape } from "@/state/leagueFormat.ts";
import { segmentEndsFor } from "@/state/seasonSegments.ts";

import { ActionError, onLeagueTransaction, pool } from "../db.js";
import { BEFORE_SEASON_STAGES, fantasyEnabled, readSideGames, writeSideGames } from "../sideGames.js";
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
import { ambiguousPlayerIds, type BlockJournal } from "./journal.js";
import { carriedLineup, defaultLineup, type LockSnapshot } from "./lineup.js";
import {
  FANTASY_POSITIONS,
  FANTASY_TEAMS,
  MAX_HUMANS,
  MIN_AT,
  ROSTER_SIZE,
  MIN_FANTASY_TEAMS,
  totalPicks,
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
import { lineupKey, scoreSeason, scoreTeamWeek, type BlockInput, type SeasonInputs } from "./season.js";
import { COMPETITION_FORMAT_VERSION, appendEvent, buildWeekFacts, newBatchId, ownerOf, seasonFactFromRow, seasonKey, weekContent, weekFactFromRow, type Provenance, type SeasonFact, type SeasonFactRow, type TeamWeekInput, type WeekFact, type WeekFactRow } from "./facts.js";

// ---------------------------------------------------------------------------------------------
// stages

/** Enrollment may be opened any time before the regular season. */
const ENROLL_STAGES = BEFORE_SEASON_STAGES;
/** Stages in which a humans-only league has not yet been formed and drafted (see enableFantasy). */
const HUMANS_ONLY_UNFORMED = new Set(["setup", "fantasyDraft"]);
/** The fantasy draft may start once NFL rosters are reconciled (the free-agency summary is the check) and the pool is set. */
const DRAFT_STAGES = new Set(["trainingCamp", "trainingCampResults", "hoodedFigureEncounter", "coachingHiring", "preseason", "leagueDevelopments"]);

/** Pool caps keep the stored pool, and every response that carries it, bounded. */
const POOL_CAPS: Record<FantasyPos, number> = { QB: 36, RB: 72, WR: 96, TE: 40 };

export const RULES_TEXT = {
  teams: `Up to ${MAX_HUMANS} fantasy teams: every enrolled participant (one team per account) plus named AI managers filling the rest. A league with fewer NFL teams has fewer fantasy teams (4, 6 or 8), because each NFL team supplies 16 eligible players and each fantasy team needs 12.`,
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
  hook_version: string | null;
  completed_at: Date | null;
  team_count: number;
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
  autopilot_by?: string | null;
  autopilot_at?: Date | null;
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

/**
 * If the fantasy commit hook did not finish for the NFL version now live (it failed inside its savepoint, or never ran),
 * do now what it would have done, from the NFL document's checkpoint journal, and COMMIT it. `strict` refuses the caller
 * (503) when that cannot be done. Cheap when there is nothing to do: one small query, no lock.
 */
export async function recoverCheckpoints(leagueId: string, strict = false): Promise<void> {
  const stale = await pool.query<{ stale: boolean }>(
    `SELECT (f.hook_version IS DISTINCT FROM s.version::text) AS stale FROM fantasy_leagues f JOIN league_state s ON s.league_id = f.league_id WHERE f.league_id = $1`,
    [leagueId],
  );
  if (!stale.rows[0]?.stale) return;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = 20000");
    const v = await c.query<{ version: string }>(`SELECT version::text AS version FROM league_state WHERE league_id = $1 FOR SHARE`, [leagueId]);
    const f = (await c.query<FantasyRow>(`SELECT * FROM fantasy_leagues WHERE league_id = $1 FOR UPDATE`, [leagueId])).rows[0];
    if (v.rows[0] && f && f.hook_version !== v.rows[0].version) await catchUp(c, leagueId, f, v.rows[0].version);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    // eslint-disable-next-line no-console
    console.error(`league ${leagueId}: fantasy catch-up failed`, err instanceof Error ? err.message : err);
    if (strict) throw new ActionError("Fantasy football could not confirm which lineup blocks have already locked, so nothing was changed. Try again in a moment.", 503);
  } finally {
    c.release();
  }
}

/** One fantasy write: league_state FOR SHARE, then the fantasy row FOR UPDATE. */
export async function fantasyTx<T>(
  leagueId: string,
  fn: (c: pg.PoolClient, info: LeagueInfo, f: FantasyRow | null) => Promise<T>,
  /**
   * "try" (default): if the commit hook did not finish for the NFL version now live (it failed and was rolled back),
   * catch up from the NFL document's checkpoint journal first, and carry on if that cannot be done.
   * "required": the same, but refuse the request if the catch-up fails (a lineup must never be accepted when it is
   * not known whether its block has already been committed). "none": no catch-up.
   */
  recover: "try" | "required" | "none" = "try",
): Promise<T> {
  if (recover !== "none") await recoverCheckpoints(leagueId, recover === "required");
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = 20000");
    const r = await c.query<{ season: number; stage: string; paused: boolean; pick_timeout_hours: number; version: string }>(
      `SELECT s.season, s.stage, s.version::text AS version, (s.state->'pause') IS NOT NULL AND (s.state->'pause') <> 'null'::jsonb AS paused, l.pick_timeout_hours
         FROM league_state s JOIN leagues l ON l.id = s.league_id WHERE s.league_id = $1 FOR SHARE OF s`,
      [leagueId],
    );
    const row = r.rows[0];
    if (!row) throw new ActionError("No such league.", 404);
    const f = await c.query<FantasyRow>(`SELECT * FROM fantasy_leagues WHERE league_id = $1 FOR UPDATE`, [leagueId]);
    const fr = f.rows[0] ?? null;
    // A catch-up is its own committed transaction (`recoverCheckpoints`, run before this one began): were it part of this
    // one, a request that is then refused (a lineup for a block that turns out to be locked) would roll the recovery back.
    // If the hook is STILL behind here (an NFL commit failed its hook in the instant between the two), a request that must
    // know the lock state is refused rather than guessed.
    if (fr && recover === "required" && fr.hook_version !== row.version) {
      throw new ActionError("Fantasy football could not confirm which lineup blocks have already locked, so nothing was changed. Try again in a moment.", 503);
    }
    const out = await fn(c, { season: row.season, stage: row.stage, paused: row.paused, pickTimeoutHours: row.pick_timeout_hours }, fr);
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

export async function requireMember(c: Pick<pg.Pool, "query">, leagueId: string, userId: string): Promise<{ gmId: string | null }> {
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

/** `season` of a row that was switched off but kept for the history that hangs from it (every fantasy table cascades from it). */
const SWITCHED_OFF = 0;
const isOff = (f: FantasyRow | null): f is null => !f || (f.status === "closed" && f.season === SWITCHED_OFF);

/**
 * Drops one season's working tables, never its record: the outbox (with its gapless `seq` and the consumers' cursors), the week
 * and season facts, the checkpoint journal and the repair log all stay.
 */
async function clearSeason(c: pg.PoolClient, leagueId: string): Promise<void> {
  // picks and lineups cascade from the teams
  for (const table of ["fantasy_teams", "fantasy_players", "fantasy_blocks", "fantasy_week_stats"]) await c.query(`DELETE FROM ${table} WHERE league_id = $1`, [leagueId]);
}
const hasHistory = async (c: pg.PoolClient, leagueId: string): Promise<boolean> =>
  ((await c.query(`SELECT 1 FROM fantasy_events WHERE league_id = $1 UNION ALL SELECT 1 FROM fantasy_week_facts WHERE league_id = $1 LIMIT 1`, [leagueId])).rowCount ?? 0) > 0;

const FANTASY_OFF_HERE = "Fantasy football is switched off on this server for now, so nothing was changed.";

/** Opens this season's enrollment (the caller has checked the stage and that there is no row for the season). Returns the reason when it cannot. */
async function openEnrollment(c: pg.PoolClient, leagueId: string, stage: string, season: number, live: LeagueState): Promise<string | null> {
  // a humans-only league is cut down to its real teams, and every roster rebuilt in its player draft, as setup closes: before that
  // the pool is the 32-team league's, which says nothing about the league that will play
  if (isHumansOnly(live) && HUMANS_ONLY_UNFORMED.has(stage)) {
    return "In a humans-only league fantasy football can be switched on once the league has formed and drafted its players (after the player draft), because the number of NFL teams, and so of eligible players, is not known before then.";
  }
  const size = sizeCompetition(buildPool(live));
  if ("refusal" in size) return size.refusal;
  // hook_version = the live NFL version: nothing has been played that fantasy would have to catch up on
  // last season's row, if any, is reset in place: deleting it would cascade its facts and unconsumed events away
  await clearSeason(c, leagueId);
  await c.query(
    `INSERT INTO fantasy_leagues (league_id, season, status, hook_version, team_count) SELECT $1, $2, 'enrollment', s.version::text, $3 FROM league_state s WHERE s.league_id = $1
     ON CONFLICT (league_id) DO UPDATE SET season = EXCLUDED.season, status = 'enrollment', hook_version = EXCLUDED.hook_version, team_count = EXCLUDED.team_count,
       draft_seed = NULL, draft_completion = NULL, pick_no = 0, pick_deadline = NULL, plan = NULL, note = NULL, completed_at = NULL, season_revision = 0, created_at = now()`,
    [leagueId, season, size.teams],
  );
  return null;
}

/**
 * THE DEFAULT. A league whose fantasy switch is on has its FIRST season's enrollment opened for it, at the first league change at which the
 * competition can be sized: once setup closes (until then the commissioner may still change the format), and in a humans-only league after
 * its player draft. It enrolls nobody: every GM still chooses. A later season is opened by the commissioner.
 */
async function openByDefault(c: pg.PoolClient, leagueId: string, state: LeagueState): Promise<void> {
  if (!fantasyEnabled() || state.pause || state.stage === "setup" || !ENROLL_STAGES.has(state.stage)) return;
  if (!(await readSideGames(c, leagueId)).fantasy) return;
  await openEnrollment(c, leagueId, state.stage, state.season, state);
}

/** `quiet`: a season that cannot be opened yet is left for `openByDefault` rather than refused (the switch itself is still saved). */
export async function enableFantasy(leagueId: string, userId: string, on: boolean, quiet = false): Promise<{ ok: true }> {
  // Fantasy's switch is fantasy's own row (`fantasy_leagues`): it never touches the NFL document, so switching it on or off
  // cannot unprepare a block. Only the commissioner may, re-checked under the row locks (fantasyTx takes them).
  return fantasyTx(leagueId, async (c, info, f) => {
    const lg = await c.query<{ commissioner: string; archived_at: Date | null }>(`SELECT commissioner, archived_at FROM leagues WHERE id = $1`, [leagueId]);
    if (!lg.rows[0] || lg.rows[0].archived_at) throw new ActionError("No such league.", 404);
    if (lg.rows[0].commissioner !== userId) throw new ActionError("Only the commissioner can switch fantasy football on or off.", 403);
    if (!on) {
      // the switch goes off with the row, or the default would open it again at the next league change
      // (an enrollment row follows the league into its season, so one still in enrollment is this season's whatever year it carries)
      if (isOff(f) || (f.season !== info.season && f.status !== "enrollment")) {
        if ((await readSideGames(c, leagueId)).fantasy) await writeSideGames(c, leagueId, { fantasy: false }, userId);
        return { ok: true } as const;
      }
      if (f.status !== "enrollment") throw new ActionError("The fantasy draft has started, so it can no longer be switched off this season. It simply ends with the season.", 409);
      if (await hasHistory(c, leagueId)) {
        await clearSeason(c, leagueId);
        await c.query(`UPDATE fantasy_leagues SET status = 'closed', season = $2 WHERE league_id = $1`, [leagueId, SWITCHED_OFF]);
      } else await c.query(`DELETE FROM fantasy_leagues WHERE league_id = $1`, [leagueId]);
      await writeSideGames(c, leagueId, { fantasy: false }, userId);
      return { ok: true } as const;
    }
    if (f && f.season === info.season) return { ok: true } as const; // idempotent
    if (!fantasyEnabled()) throw new ActionError(FANTASY_OFF_HERE, 503);
    if (!ENROLL_STAGES.has(info.stage)) {
      throw new ActionError("Fantasy football can only be switched on before the regular season starts. Try again in the next preseason.", 409);
    }
    refusePaused(info);
    if (quiet && !f && info.stage === "setup") { // saved now, opened by `openByDefault` when setup closes
      await writeSideGames(c, leagueId, { fantasy: true }, userId);
      return { ok: true } as const;
    }
    const live = await loadLeagueState(c, leagueId);
    const cannot = await openEnrollment(c, leagueId, info.stage, info.season, live);
    if (cannot && !(quiet && !f)) throw new ActionError(cannot, 409);
    await writeSideGames(c, leagueId, { fantasy: true }, userId);
    return { ok: true } as const;
  }, "none");
}

export async function enroll(leagueId: string, userId: string): Promise<{ ok: true; teamId: string }> {
  return fantasyTx(leagueId, async (c, info, f) => {
    if (isOff(f)) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    if (!fantasyEnabled()) throw new ActionError(FANTASY_OFF_HERE, 503);
    refusePaused(info);
    await requireMember(c, leagueId, userId);
    const teamId = `u-${userId}`;
    const mine = await c.query(`SELECT 1 FROM fantasy_teams WHERE league_id = $1 AND user_id = $2`, [leagueId, userId]);
    if (mine.rowCount) return { ok: true, teamId } as const;
    if (f.status !== "enrollment") {
      throw new ActionError("Enrollment closed when the fantasy draft started. Participation is frozen for the season.", 409);
    }
    const n = await c.query<{ n: string }>(`SELECT count(*) AS n FROM fantasy_teams WHERE league_id = $1 AND kind = 'human'`, [leagueId]);
    if (Number(n.rows[0]!.n) >= f.team_count) {
      throw new ActionError(
        `This competition already has ${f.team_count} human fantasy teams, the most it can hold (it is a ${f.team_count}-team league). You were not enrolled.`,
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
      `UPDATE fantasy_teams SET autopilot = $3, autopilot_note = $4, autopilot_by = $5, autopilot_at = $6 WHERE league_id = $1 AND user_id = $2`,
      [leagueId, userId, on, on ? "You switched autopilot on." : null, on ? userId : null, on ? new Date() : null],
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
  // a player whose name a teammate shares cannot be told apart from him in a box score: not draftable (see journal.ts)
  const ambiguous = ambiguousPlayerIds(state);
  for (const p of Object.values(state.players)) {
    if (p.retired || p.free_agent || !p.nfl_team || p.nfl_team.startsWith("PS:") || ambiguous.has(p.id)) continue;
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

/** Closes a draft that cannot be completed. The picks made so far are kept as they are. */
async function closeStuckDraft(d: DraftCtx, why: string): Promise<void> {
  const note = `The fantasy draft could not be completed (${why}) after ${d.f.pick_no} of ${totalPicks(d.f.team_count)} picks, so there is no fantasy competition this season. The picks made are kept.`;
  await d.c.query(`UPDATE fantasy_leagues SET status = 'closed', note = $2, pick_deadline = NULL WHERE league_id = $1`, [d.leagueId, note]);
  d.f.status = "closed";
  d.f.note = note;
  d.f.pick_deadline = null;
}

/**
 * A pool needs this much room beyond the picks themselves. Measured: at 1.07x (8 teams drafting from 128 players) the AI draft ran
 * out of legal picks at pick 110-118 in 5 of 6 runs; at 1.33x (10 teams from 160) it never did. The rule keeps at least 1.25x.
 */
export const POOL_MARGIN = 1.25;

/**
 * How many fantasy teams a league's NFL teams can support: the largest EVEN number (a head-to-head schedule needs pairs), at most
 * FANTASY_TEAMS, whose twelve-player rosters leave the pool its margin and at every position enough for each team's starters.
 * Every NFL team supplies 16 eligible players, so a league of 4, 6, 8 or 10+ NFL teams supports 4, 6, 8 or 10 fantasy teams.
 * Fewer than MIN_FANTASY_TEAMS is a refusal, in plain words.
 */
export function sizeCompetition(pool: readonly PublicPlayer[]): { teams: number } | { refusal: string } {
  const by: Record<string, number> = {};
  for (const p of pool) by[p.position] = (by[p.position] ?? 0) + 1;
  let teams = Math.min(FANTASY_TEAMS, Math.floor(pool.length / (ROSTER_SIZE * POOL_MARGIN)));
  teams -= teams % 2;
  while (teams >= MIN_FANTASY_TEAMS && FANTASY_POSITIONS.some((pos) => (by[pos] ?? 0) < MIN_AT[pos] * teams)) teams -= 2;
  if (teams >= MIN_FANTASY_TEAMS) return { teams };
  return { refusal: `This league's NFL teams hold only ${pool.length} fantasy-eligible players. Fantasy football needs at least ${Math.ceil(MIN_FANTASY_TEAMS * ROSTER_SIZE * POOL_MARGIN)} to run even a ${MIN_FANTASY_TEAMS}-team competition, so it is not available in a league this small.` };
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
  if (f.pick_no >= totalPicks(f.team_count)) throw new ActionError("The fantasy draft is complete.", 409);
  const onClock = d.bySlot.get(snakeSlot(f.pick_no, f.team_count).slot);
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
  const done = f.pick_no >= totalPicks(f.team_count);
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
  while (d.f.status === "drafting" && d.f.pick_no < totalPicks(d.f.team_count)) {
    const team = d.bySlot.get(snakeSlot(d.f.pick_no, d.f.team_count).slot);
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
    if (!pick) {
      // No remaining player can fill this roster legally (a pool too thin at the positions the last teams need). A draft that cannot finish
      // would fail every action and every recovery that touches it, for good, so it is CLOSED with the reason, here, whoever called us.
      // Every pick already made stays (fantasy_picks is untouched) and nothing is rolled back; nothing later is used to redo the draft.
      await closeStuckDraft(d, `no legal pick for ${team.team_id} at pick ${d.f.pick_no + 1}`);
      break;
    }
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
async function beginDraft(c: pg.PoolClient, leagueId: string, f: FantasyRow, state: LeagueState, pickHours: number): Promise<"started" | "no-humans" | "no-pool"> {
  const humans = (await c.query<{ team_id: string }>(`SELECT team_id FROM fantasy_teams WHERE league_id = $1 AND kind = 'human' ORDER BY enrolled_at, team_id`, [leagueId])).rows;
  if (humans.length === 0) {
    await c.query(`UPDATE fantasy_leagues SET status = 'closed', note = 'Nobody enrolled before the draft, so there is no fantasy competition this season.' WHERE league_id = $1`, [leagueId]);
    f.status = "closed";
    return "no-humans";
  }
  // the size was fixed at enablement from the same pool; if the league can no longer support it, close with the reason rather than draft badly
  const size = sizeCompetition(buildPool(state));
  const short = "refusal" in size ? size.refusal : size.teams < f.team_count ? `This league's NFL teams can now support only ${size.teams} fantasy teams, fewer than the ${f.team_count} it was set up for, so there is no fantasy competition this season.` : null;
  if (short) {
    await c.query(`UPDATE fantasy_leagues SET status = 'closed', note = $2 WHERE league_id = $1`, [leagueId, short]);
    f.status = "closed";
    return "no-pool";
  }
  for (let i = 0; i < f.team_count - humans.length; i++) {
    const m = AI_MANAGERS[i]!;
    await c.query(`INSERT INTO fantasy_teams (league_id, team_id, kind, manager_key, name) VALUES ($1, $2, 'ai', $3, $4)`, [leagueId, `ai-${i + 1}`, m.key, m.name]);
  }
  const ids = [...humans.map((h) => h.team_id), ...Array.from({ length: f.team_count - humans.length }, (_, i) => `ai-${i + 1}`)];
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

/** One block's checkpoint journal, from fantasy's own table (null if none was captured: a league that predates it). */
async function readJournal(c: Pick<pg.Pool, "query">, leagueId: string, season: number, blockFirst: number): Promise<BlockJournal | null> {
  const r = await c.query<{ entry: BlockJournal }>(`SELECT entry FROM fantasy_journal WHERE league_id = $1 AND season = $2 AND block_first = $3`, [leagueId, season, blockFirst]);
  return r.rows[0]?.entry ?? null;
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
    if (!fantasyEnabled()) throw new ActionError(FANTASY_OFF_HERE, 503);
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

/** Weeks of the block each NFL team has no game: the schedule, fixed long before any lock. */
function byesFor(state: LeagueState, block: { first: number; last: number }): Record<string, number[]> {
  const byes: Record<string, number[]> = {};
  for (let w = block.first; w <= block.last; w++) {
    const playing = new Set<string>();
    for (const g of state.schedule) if (g.phase === "REG" && g.week === w) { playing.add(g.homeTeam); playing.add(g.awayTeam); }
    for (const code of Object.keys(state.teams)) if (!playing.has(code)) (byes[code] ??= []).push(w);
  }
  return byes;
}

/**
 * The lock snapshot for a block, from the NFL document AS IT STANDS NOW. Only the legacy fallback uses this (a league
 * that has no checkpoint journal for the block); the journal path never reads the live document for lock inputs.
 */
export function buildLockSnapshot(state: LeagueState, block: { first: number; last: number }, poolIds: readonly string[]): { snapshot: LockSnapshot; injuriesKnown: boolean } {
  const teamOf: Record<string, string> = {};
  const ambiguous = ambiguousPlayerIds(state);
  for (const id of poolIds) {
    const p = state.players[id];
    if (p && !p.retired && !p.free_agent && p.nfl_team && !p.nfl_team.startsWith("PS:")) teamOf[id] = p.nfl_team;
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
  return { snapshot: { first: block.first, last: block.last, teamOf, byes: byesFor(state, block), out, ambiguous: poolIds.filter((id) => ambiguous.has(id)) }, injuriesKnown };
}

/**
 * Lock one block: its lock snapshot, its statistics, and every team's lineup, all from the block's checkpoint journal.
 * First write wins on every row, so running this twice (a retry, a recovery after a failed hook) changes nothing.
 */
async function captureBlock(c: pg.PoolClient, leagueId: string, state: LeagueState, block: { first: number; last: number }, poolIds: string[], version: string | null): Promise<boolean> {
  const ids = new Set(poolIds);
  const entry = await readJournal(c, leagueId, state.season, block.first);
  let snapshot: LockSnapshot;
  let statsOk: boolean;
  let source: "journal" | "ledger";
  const rows: [number, string, FantasyStatLine][] = [];
  if (entry && entry.season === state.season) {
    source = "journal";
    snapshot = {
      first: block.first,
      last: block.last,
      teamOf: Object.fromEntries(Object.entries(entry.teamOf).filter(([id]) => ids.has(id))),
      byes: byesFor(state, block),
      out: Object.fromEntries(Object.entries(entry.out).filter(([id]) => ids.has(id))),
      ambiguous: entry.ambiguous.filter((id) => ids.has(id)),
    };
    statsOk = entry.weeks.some((w) => w >= block.first && w <= block.last);
    for (const [wk, lines] of Object.entries(entry.stats)) {
      const w = Number(wk);
      if (w < block.first || w > block.last) continue;
      for (const [pid, line] of Object.entries(lines)) if (ids.has(pid)) rows.push([w, pid, line]);
    }
  } else {
    // No journal (a league that switched fantasy on before journals existed): the old, narrower path. Only the LAST
    // block's ledger is still in the document; an earlier block's weeks are simply not scored (never estimated).
    source = "ledger";
    snapshot = buildLockSnapshot(state, block, poolIds).snapshot;
    const ledger = state.statLedger ?? {};
    const weeksPresent = Object.keys(ledger).map(Number).filter((w) => w >= block.first && w <= block.last);
    statsOk = weeksPresent.length > 0;
    const amb = new Set(snapshot.ambiguous ?? []);
    for (const w of weeksPresent) {
      for (const [pid, line] of Object.entries(ledger[w]!)) {
        if (!ids.has(pid) || amb.has(pid)) continue;
        const stats = pickSupported(line as unknown as Record<string, unknown>);
        if (Object.keys(stats).length) rows.push([w, pid, stats]);
      }
    }
  }
  for (const [w, pid, stats] of rows) {
    // first write wins: a replayed snapshot cannot change a score (an audited correction is the only way to change one)
    await c.query(`INSERT INTO fantasy_week_stats (league_id, week, player_id, stats) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [leagueId, w, pid, stats]);
  }
  await c.query(
    `INSERT INTO fantasy_blocks (league_id, first_week, last_week, snapshot, stats_ok, source, nfl_version) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [leagueId, block.first, block.last, snapshot, statsOk, source, version],
  );
  await finalizeLineups(c, leagueId, block.first, snapshot, version);
  return statsOk;
}

/**
 * Who a lineup built at the lock is attributed to: an owner who switched autopilot on DELEGATED it (explicit, with who and when);
 * everyone else (an AI manager, or an owner who set nothing and delegated nothing) gets the automatic fallback. Recorded, not judged.
 */
function provenanceFor(t: TeamRow): [Provenance, string, Date | null] {
  if (t.kind === "human" && t.autopilot) return ["human_delegated", t.autopilot_by ?? t.user_id ?? "system", t.autopilot_at ?? null];
  return ["automatic_fallback", "system", new Date()];
}

/** At the lock, every team gets a lineup: its owner's if submitted, else carried over / built by the default rule. */
async function finalizeLineups(c: pg.PoolClient, leagueId: string, blockFirst: number, snapshot: LockSnapshot, version: string | null): Promise<void> {
  const teams = (await c.query<TeamRow>(`SELECT team_id, kind, user_id, manager_key, name, slot, autopilot, autopilot_note, autopilot_by, autopilot_at FROM fantasy_teams WHERE league_id = $1`, [leagueId])).rows;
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
    let setBy = "system:default";
    if (t.kind === "human") {
      // nothing was submitted before the lock: the owner's most recent lineup is carried over if it is still usable
      const prev = await c.query<{ starters: Lineup["starters"]; bench: string[] }>(
        `SELECT starters, bench FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first < $3 ORDER BY block_first DESC LIMIT 1`,
        [leagueId, t.team_id, blockFirst],
      );
      lineup = carriedLineup(prev.rows[0] ?? null, idSet);
      if (lineup) setBy = "system:carried";
    }
    if (t.kind === "ai") setBy = "system:ai";
    lineup ??= defaultLineup(roster, snapshot);
    await c.query(
      `INSERT INTO fantasy_lineups (league_id, team_id, block_first, starters, bench, source, set_by, locked_at, lock_version, provenance, actor, provenance_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now(), $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
      [leagueId, t.team_id, blockFirst, JSON.stringify(lineup.starters), JSON.stringify(lineup.bench), t.kind === "ai" ? "ai" : "autopilot", setBy, version, ...provenanceFor(t)],
    );
  }
  // lineups the owners submitted before the lock are stamped with the commit that locked them (and become immutable)
  await c.query(
    `UPDATE fantasy_lineups SET locked_at = now(), lock_version = $3, provenance = 'human_submitted', actor = set_by, provenance_at = updated_at WHERE league_id = $1 AND block_first = $2 AND locked_at IS NULL`,
    [leagueId, blockFirst, version],
  );
}

/**
 * Runs inside the NFL league transaction, after the league row is written (see `onLeagueTransaction`).
 * Cheap: a lookup, then work only when the regular season has started and a block has just been committed.
 */
export async function onNflCommit(c: pg.PoolClient, ctx: { leagueId: string; state: LeagueState; version?: string }): Promise<void> {
  const fr = await c.query<FantasyRow>(`SELECT * FROM fantasy_leagues WHERE league_id = $1 FOR UPDATE`, [ctx.leagueId]);
  const f = fr.rows[0];
  if (!f) return openByDefault(c, ctx.leagueId, ctx.state);
  await processCheckpoints(c, ctx.leagueId, ctx.state, f, ctx.version ?? null);
}

/** Recovery: the hook did not finish for this NFL version, so do now what it would have done, from the document itself. */
async function catchUp(c: pg.PoolClient, leagueId: string, f: FantasyRow, version: string): Promise<void> {
  const state = await loadLeagueState(c, leagueId);
  await processCheckpoints(c, leagueId, state, f, version);
}

/**
 * Everything fantasy does at an NFL commit, and everything recovery repeats: complete the draft if the season has been
 * advanced into, then lock EVERY block the document shows as played that is not locked yet (several, if one
 * transaction played several), in order, from each block's own checkpoint journal. Idempotent, and it reads nothing
 * but the document's journal and fantasy's own tables, so a late run reaches the same answer an on-time one would.
 */
export async function processCheckpoints(c: pg.PoolClient, leagueId: string, state: LeagueState, f: FantasyRow, version: string | null): Promise<void> {
  // The league's season number rolls over in the offseason, AFTER enrollment may open and the draft may be held (a new league
  // does both in the offseason of the year before its first season; a continuing one in the preseason). A competition that has
  // locked no block has scored nothing, so it follows the league into the season that is about to be played. (Without this the
  // journal of every block of that season is for "a season fantasy is not enrolled in" and nothing is ever captured.)
  // One still in enrollment follows even after kickoff; a drafted one only until then.
  if (f.status !== "closed" && state.season > f.season && !f.completed_at && (f.status === "enrollment" || !regSeasonStarted(state))) {
    const locked = await c.query(`SELECT 1 FROM fantasy_blocks WHERE league_id = $1 LIMIT 1`, [leagueId]);
    if (f.status === "enrollment" || !locked.rowCount) {
      await c.query(`UPDATE fantasy_leagues SET season = $2 WHERE league_id = $1`, [leagueId, state.season]);
      f.season = state.season;
    }
  }
  if (f.status !== "closed" && f.season === state.season && regSeasonStarted(state)) {
    const hours = (await c.query<{ pick_timeout_hours: number }>(`SELECT pick_timeout_hours FROM leagues WHERE id = $1`, [leagueId])).rows[0]?.pick_timeout_hours ?? 12;
    // the completion rule: the regular season has been advanced into, so the draft is over now
    if (f.status === "enrollment" && !fantasyEnabled()) {
      // the operator's switch stops new drafts, the automatic one at the season's start included
      await c.query(`UPDATE fantasy_leagues SET status = 'closed', note = 'Fantasy football was switched off on this server before the draft, so there is no fantasy competition this season.' WHERE league_id = $1`, [leagueId]);
      f.status = "closed";
    }
    if (f.status === "enrollment") await beginDraft(c, leagueId, f, state, hours);
    if (f.status === "drafting") {
      const d = await loadDraft(c, leagueId, f);
      await advanceDraft(d, await currentMemberIds(c, leagueId), { now: new Date(), force: true, pickHours: hours });
    }
    if (f.status === "active") {
      const plan = f.plan ?? blockPlan(state);
      const played = new Set(state.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week));
      const locked = new Set((await c.query<{ first_week: number }>(`SELECT first_week FROM fantasy_blocks WHERE league_id = $1`, [leagueId])).rows.map((r) => r.first_week));
      const poolIds = (await c.query<{ player_id: string }>(`SELECT player_id FROM fantasy_players WHERE league_id = $1`, [leagueId])).rows.map((r) => r.player_id);
      for (const b of planBlocks(plan)) {
        if (locked.has(b.first) || !played.has(b.first)) continue;
        await captureBlock(c, leagueId, state, b, poolIds, version);
        await finalizeBlockWeeks(c, leagueId, f, plan, b);
      }
      await completeSeasonIfDone(c, leagueId, f, plan, version);
      await discloseExitedBlocks(c, leagueId, f, state, plan, version);
    }
  }
  if (version) {
    await c.query(`UPDATE fantasy_leagues SET hook_version = $2 WHERE league_id = $1`, [leagueId, version]);
    f.hook_version = version;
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
      `INSERT INTO fantasy_lineups (league_id, team_id, block_first, starters, bench, rev, source, set_by) VALUES ($1,$2,$3,$4,$5,$6,'human',$7)
       ON CONFLICT (league_id, team_id, block_first) DO UPDATE SET starters = $4, bench = $5, rev = $6, source = 'human', set_by = $7, updated_at = now()`,
      [leagueId, me.team_id, open.first, JSON.stringify(input.starters), JSON.stringify(input.bench), next, userId],
    );
    // submitting is taking control: the missed-lock autopilot note clears (an explicit autopilot switch stays until Resume)
    await c.query(`UPDATE fantasy_teams SET autopilot_note = NULL WHERE league_id = $1 AND team_id = $2 AND autopilot = FALSE`, [leagueId, me.team_id]);
    return { ok: true, rev: next } as const;
  }, "required");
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
  // a hook that failed at the last NFL commit is made good before anything is shown
  await recoverCheckpoints(leagueId);
  const ls = await pool.query<{ season: number; stage: string; revealed: string | null }>(
    `SELECT season, stage, state #>> ARRAY['reveal','regularWeek',$2::text] AS revealed FROM league_state WHERE league_id = $1`,
    [leagueId, gmId ?? ""],
  );
  const lrow = ls.rows[0];
  if (!lrow) throw new ActionError("No such league.", 404);
  const fr = await pool.query<FantasyRow>(`SELECT * FROM fantasy_leagues WHERE league_id = $1`, [leagueId]);
  const f = fr.rows[0];
  const base = { rules: RULES_TEXT, scoring: SCORING.map((s) => ({ label: s.label })), season: lrow.season };
  if (!f || isOff(f)) {
    const lg = await pool.query<{ commissioner: string }>(`SELECT commissioner FROM leagues WHERE id = $1`, [leagueId]);
    const on = (await readSideGames(pool, leagueId)).fantasy;
    const server = fantasyEnabled();
    const before = ENROLL_STAGES.has(lrow.stage);
    // `pending`: switched on, and enrollment opens by itself once the competition can be sized
    return { enabled: false, isCommissioner: lg.rows[0]?.commissioner === userId, canEnable: before && server, available: server, pending: on && server && before, ...base };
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
    capacity: { humans, max: f.team_count, aiFilled: f.status === "enrollment" ? Math.max(0, f.team_count - humans) : teams.filter((t) => t.kind === "ai").length, total: f.team_count },
    canStartDraft: fantasyEnabled() && f.status === "enrollment" && DRAFT_STAGES.has(lrow.stage) && humans > 0,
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
    view.canEnroll = fantasyEnabled() && !me && humans < f.team_count;
    view.full = !me && humans >= f.team_count;
    return view;
  }
  if (f.status === "closed") return view;

  // draft board
  const poolRows = (await pool.query<PoolRow>(`SELECT player_id, name, position, age, team, overall, career_ppg FROM fantasy_players WHERE league_id = $1`, [leagueId])).rows;
  const poolById = new Map(poolRows.map((p) => [p.player_id, p]));
  const picks = (await pool.query<{ pick_no: number; team_id: string; player_id: string; source: string }>(`SELECT pick_no, team_id, player_id, source FROM fantasy_picks WHERE league_id = $1 ORDER BY pick_no`, [leagueId])).rows;
  const taken = new Set(picks.map((p) => p.player_id));
  const bySlot = new Map(teams.map((t) => [t.slot, t]));
  const total = totalPicks(f.team_count);
  const onClockTeam = f.pick_no < total ? bySlot.get(snakeSlot(f.pick_no, f.team_count).slot) : undefined;
  const myPicks = me ? picks.filter((p) => p.team_id === me.team_id).map((p) => poolById.get(p.player_id)!) : [];
  const myCounts = countsOf(myPicks.map((p) => p.position));
  view.draft = {
    pickNo: f.pick_no,
    total,
    round: Math.min(ROSTER_SIZE, snakeSlot(Math.min(f.pick_no, total - 1), f.team_count).round),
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
  const blockRows = (await pool.query<{ first_week: number; last_week: number; snapshot: BlockInput["snapshot"]; stats_ok: boolean; revision: number }>(`SELECT first_week, last_week, snapshot, stats_ok, revision FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [leagueId])).rows;
  const lockedFirsts = new Set(blockRows.map((b) => b.first_week));
  const open = planBlocks(plan).find((b) => !lockedFirsts.has(b.first)) ?? null;
  view.blocks = planBlocks(plan).map((b) => ({ ...b, locked: lockedFirsts.has(b.first), revision: blockRows.find((r) => r.first_week === b.first)?.revision ?? null }));
  view.nextLock = open && { first: open.first, last: open.last, rule: `Locks the moment the NFL block for weeks ${open.first}–${open.last} is committed (the advance that plays it).` };
  if (me) {
    const roster = picks.filter((p) => p.team_id === me.team_id).map((p) => poolById.get(p.player_id)!);
    // the NFL team he is on NOW (as of the latest lock), not the one he was on when the draft pool was frozen
    const latest = blockRows[blockRows.length - 1]?.snapshot;
    view.roster = roster.map((p) => ({ id: p.player_id, name: p.name, position: p.position, team: latest ? latest.teamOf[p.player_id] ?? "—" : p.team, ambiguous: !!latest?.ambiguous?.includes(p.player_id) }));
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
  const lineupRows = (await pool.query<{ team_id: string; block_first: number; starters: Lineup["starters"]; bench: string[]; source: string; set_by: string | null; locked_at: Date | null }>(`SELECT team_id, block_first, starters, bench, source, set_by, locked_at FROM fantasy_lineups WHERE league_id = $1`, [leagueId])).rows;
  // who set a lineup, WITHOUT naming accounts: the owner, the carry-over rule, the default rule, or an AI manager
  const provenance = (teamId: string, week: number) => {
    const blk = blockRows.find((b) => week >= b.first_week && week <= b.last_week);
    const l = blk && lineupRows.find((x) => x.team_id === teamId && x.block_first === blk.first_week);
    if (!l) return null;
    const by = l.source === "ai" ? "ai" : l.source === "human" ? "owner" : l.set_by === "system:carried" ? "carried-over" : "default";
    return { by, lockedAt: l.locked_at };
  };
  const lineups = new Map(lineupRows.map((l) => [lineupKey(l.team_id, l.block_first), { starters: l.starters, bench: l.bench }]));
  const statRows = revealed > 0
    ? (await pool.query<{ week: number; player_id: string; stats: FantasyStatLine }>(`SELECT week, player_id, stats FROM fantasy_week_stats WHERE league_id = $1 AND week <= $2`, [leagueId, revealed])).rows
    : [];
  const stats = new Map<number, Map<string, FantasyStatLine>>();
  for (const r of statRows) (stats.get(r.week) ?? stats.set(r.week, new Map()).get(r.week)!).set(r.player_id, r.stats);
  const positionOf = new Map(poolRows.map((p) => [p.player_id, p.position]));
  const blocks: BlockInput[] = blockRows.map((b) => ({ first: b.first_week, last: b.last_week, snapshot: b.snapshot, statsOk: b.stats_ok }));
  const schedule = buildSchedule(plan.weeks, f.team_count);
  const { results, weekResults } = scoreSeason({ schedule, teamIdOfSlot: slotToTeam, lineups, blocks, stats, positionOf }, revealed);
  const standings = computeStandings(teams.filter((t) => t.slot !== null).map((t) => t.slot!), weekResults);
  const nameOfSlot = new Map(teams.map((t) => [t.slot, t.name]));
  view.revealedThrough = revealed;
  view.standings = standings.map((s) => ({ ...s, name: nameOfSlot.get(s.slot), teamId: slotToTeam.get(s.slot) }));
  const scoredWeeks = [...new Set(results.map((r) => r.week))].sort((a, b) => a - b);
  const week = weekParam && scoredWeeks.includes(weekParam) ? weekParam : scoredWeeks[scoredWeeks.length - 1] ?? null;
  view.weeks = scoredWeeks;
  view.unscoredNote = blockRows.some((b) => !b.stats_ok) ? "Some weeks have no stored statistics and are left unscored; nothing is estimated." : null;
  view.seasonComplete = !!f.completed_at && revealed >= plan.weeks;
  const mySlot = me?.slot ?? null;
  const nm = (p: string | null) => (p ? poolById.get(p)?.name ?? p : null);
  const shape = (tw: (typeof results)[number]["home"]) => ({
    slot: tw.slot, teamId: slotToTeam.get(tw.slot), name: nameOfSlot.get(tw.slot), hundredths: tw.hundredths,
    lineup: provenance(slotToTeam.get(tw.slot)!, week ?? 0),
    slots: tw.slots.map((s) => ({ slot: s.slot, named: nm(s.named || null), player: nm(s.playerId), position: s.playerId ? poolById.get(s.playerId)?.position : null, substituted: s.substituted, note: s.note, hundredths: s.score?.hundredths ?? 0, rows: s.score?.rows ?? [] })),
  });
  view.week = week;
  view.matchups = week === null ? [] : results.filter((r) => r.week === week).map((r) => ({
    week: r.week, final: true, revision: blockRows.find((b) => r.week >= b.first_week && r.week <= b.last_week)?.revision ?? 1,
    mine: mySlot !== null && (r.home.slot === mySlot || r.away.slot === mySlot), home: shape(r.home), away: shape(r.away),
  }));
  return view;
}

// ---------------------------------------------------------------------------------------------
// finalization, repairs (audited corrections) and the outbox

interface ScoringCtx {
  teams: TeamRow[];
  slotToTeam: Map<number, string>;
  byTeam: Map<string, TeamRow>;
  inputs: SeasonInputs;
  lineupMeta: Map<string, { provenance: Provenance; actor: string; at: Date | null }>;
  plan: { ends: number[]; weeks: number };
}

/** Everything scoring needs, read inside the caller's transaction (so a repair scores the rows it has just changed). */
async function loadScoring(c: Pick<pg.PoolClient, "query">, leagueId: string, plan: { ends: number[]; weeks: number }): Promise<ScoringCtx> {
  const teams = (await c.query<TeamRow>(`SELECT team_id, kind, user_id, manager_key, name, slot, autopilot, autopilot_note FROM fantasy_teams WHERE league_id = $1`, [leagueId])).rows;
  const poolRows = (await c.query<{ player_id: string; position: string }>(`SELECT player_id, position FROM fantasy_players WHERE league_id = $1`, [leagueId])).rows;
  const blockRows = (await c.query<{ first_week: number; last_week: number; snapshot: BlockInput["snapshot"]; stats_ok: boolean }>(`SELECT first_week, last_week, snapshot, stats_ok FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [leagueId])).rows;
  const lineupRows = (await c.query<{ team_id: string; block_first: number; starters: Lineup["starters"]; bench: string[]; source: string; set_by: string | null; provenance: Provenance | null; actor: string | null; provenance_at: Date | null }>(
    `SELECT team_id, block_first, starters, bench, source, set_by, provenance, actor, provenance_at FROM fantasy_lineups WHERE league_id = $1`, [leagueId])).rows;
  const stats = new Map<number, Map<string, FantasyStatLine>>();
  for (const r of (await c.query<{ week: number; player_id: string; stats: FantasyStatLine }>(`SELECT week, player_id, stats FROM fantasy_week_stats WHERE league_id = $1`, [leagueId])).rows) (stats.get(r.week) ?? stats.set(r.week, new Map()).get(r.week)!).set(r.player_id, r.stats);
  const slotToTeam = new Map(teams.filter((t) => t.slot !== null).map((t) => [t.slot!, t.team_id]));
  const lineupMeta = new Map<string, { provenance: Provenance; actor: string; at: Date | null }>();
  for (const l of lineupRows) {
    lineupMeta.set(lineupKey(l.team_id, l.block_first), l.provenance
      ? { provenance: l.provenance, actor: l.actor ?? "system", at: l.provenance_at }
      : { provenance: l.source === "human" ? "human_submitted" : "automatic_fallback", actor: l.set_by ?? "system", at: l.provenance_at });
  }
  return {
    teams, slotToTeam, byTeam: new Map(teams.map((t) => [t.team_id, t])), plan, lineupMeta,
    inputs: {
      schedule: buildSchedule(plan.weeks, teams.length), teamIdOfSlot: slotToTeam,
      lineups: new Map(lineupRows.map((l) => [lineupKey(l.team_id, l.block_first), { starters: l.starters, bench: l.bench }])),
      blocks: blockRows.map((b) => ({ first: b.first_week, last: b.last_week, snapshot: b.snapshot, statsOk: b.stats_ok })),
      stats, positionOf: new Map(poolRows.map((p) => [p.player_id, p.position])),
    },
  };
}

/** One week for every team, or null if any matchup cannot be scored yet (a block without statistics is never finalized). */
function scoreWeekTeams(sc: ScoringCtx, week: number): TeamWeekInput[] | null {
  const block = sc.inputs.blocks.find((b) => week >= b.first && week <= b.last);
  if (!block) return null;
  const out: TeamWeekInput[] = [];
  for (const m of sc.inputs.schedule.filter((x) => x.week === week)) {
    const h = scoreTeamWeek(sc.inputs, m.home, week);
    const a = scoreTeamWeek(sc.inputs, m.away, week);
    if (!h || !a) return null;
    const ht = sc.slotToTeam.get(m.home)!, at = sc.slotToTeam.get(m.away)!;
    for (const [tid, opp, tw] of [[ht, at, h], [at, ht, a]] as const) {
      const meta = sc.lineupMeta.get(lineupKey(tid, block.first));
      out.push({
        teamId: tid, owner: ownerOf(sc.byTeam.get(tid)!), hundredths: tw.hundredths, opponentTeamId: opp,
        provenance: meta ? { provenance: meta.provenance, actor: meta.actor, at: meta.at ? meta.at.toISOString() : null } : { provenance: "automatic_fallback", actor: "system", at: null },
      });
    }
  }
  return out.length ? out : null;
}

async function insertWeekFacts(c: Pick<pg.PoolClient, "query">, facts: readonly WeekFact[]): Promise<void> {
  for (const f of facts) {
    await c.query(
      `INSERT INTO fantasy_week_facts (league_id, season, week, team_id, revision, supersedes, batch_id, owner_kind, owner_user_id, hundredths, opponent_team_id, result, high_score, lineup_provenance, lineup_actor, lineup_at, finalised_at, high_score_holders)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING`,
      [f.leagueId, f.season, f.week, f.teamId, f.revision, f.supersedes, f.batchId, f.owner.kind, f.owner.kind === "user" ? f.owner.userId : null, f.hundredths, f.opponentTeamId, f.result, f.highScore, f.lineup.provenance, f.lineup.actor, f.lineup.at, f.finalisedAt, f.highScoreHolders],
    );
  }
}

async function latestWeekFacts(c: Pick<pg.PoolClient, "query">, leagueId: string, season: number): Promise<Map<string, WeekFact>> {
  const rows = (await c.query<WeekFactRow>(`SELECT DISTINCT ON (week, team_id) * FROM fantasy_week_facts WHERE league_id = $1 AND season = $2 ORDER BY week, team_id, revision DESC`, [leagueId, season])).rows;
  return new Map(rows.map((r) => [`${r.week}|${r.team_id}`, weekFactFromRow(r, { weeks: 0 })]));
}

/**
 * A block has just locked with statistics: every week of it FINALIZES, once. A week fact (revision 1) per team and one
 * `week.finalized` outbox row carrying all of them, in this transaction. Idempotent: a week that has facts is skipped.
 */
// the stages that are still before the playoffs; windows.ts of the betting module uses the same sets
const DEADLINE_STAGES = new Set(["tradeDeadline", "tradeDeadlineSummary", "midseasonFreeAgency", "midseasonFreeAgencySummary", "midseasonDepthChart"]);
const BEFORE_PLAYOFFS = new Set(["preseason", "leagueDevelopments", "regularSeason", ...DEADLINE_STAGES]);

/**
 * DISCLOSURE: a block is disclosable at the checkpoint that LEAVES it: the advance that starts the next block (the next block's first
 * week has been played), for the block that ends at the trade deadline the advance INTO the deadline stage, or, for the last block, the advance out of the regular season. Until then its facts are final (see
 * finalizeBlockWeeks) but not disclosable, so a consumer that credits on `block.disclosable` can never pay for a block a GM has not
 * yet been allowed to see the end of. Derived from the saved league alone (played games and stage), so a recovery computes the same
 * answer, and the event carries the current revision of every fact it discloses.
 */
async function discloseExitedBlocks(c: pg.PoolClient, leagueId: string, f: FantasyRow, state: LeagueState, plan: { ends: number[]; weeks: number }, version: string | null): Promise<void> {
  const played = new Set(state.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week));
  const left = !BEFORE_PLAYOFFS.has(state.stage);
  const deadlineWeek = seasonShape(state).deadlineWeek;
  const open = (await c.query<{ first_week: number; last_week: number }>(`SELECT first_week, last_week FROM fantasy_blocks WHERE league_id = $1 AND exit_version IS NULL ORDER BY first_week`, [leagueId])).rows;
  for (const b of open) {
    const isLast = b.last_week >= plan.weeks;
    // The checkpoint that LEAVES a block is a STAGE transition, not only the dispatch of the next block's games: the block that ends at
    // the trade deadline is left by ENTERING the deadline stage (nothing is simulated by that advance); the last block by leaving the
    // regular season; any other block by the advance that starts the next one.
    const atDeadline = b.last_week === deadlineWeek;
    const exited = isLast ? left && played.has(plan.weeks) : played.has(b.last_week + 1) || (atDeadline && played.has(b.last_week) && DEADLINE_STAGES.has(state.stage));
    if (!exited) continue;
    const latest = await latestWeekFacts(c, leagueId, f.season);
    const facts: (WeekFact | SeasonFact)[] = [...latest.values()].filter((w) => w.week >= b.first_week && w.week <= b.last_week).sort((x, y) => x.week - y.week || x.teamId.localeCompare(y.teamId));
    if (isLast) {
      const rows = (await c.query<SeasonFactRow>(`SELECT DISTINCT ON (team_id) * FROM fantasy_season_facts WHERE league_id = $1 AND season = $2 ORDER BY team_id, revision DESC`, [leagueId, f.season])).rows;
      facts.push(...rows.map((r) => seasonFactFromRow(r, plan.weeks)));
    }
    await appendEvent(c, { leagueId, season: f.season, kind: "block.disclosable", week: null, batchId: `${leagueId}:${f.season}:block${b.first_week}:disclosed`, dedupeKey: `${f.season}:disc:${b.first_week}`, facts, block: { first: b.first_week, last: b.last_week }, exitVersion: version });
    await c.query(`UPDATE fantasy_blocks SET exit_version = $3, exited_at = now() WHERE league_id = $1 AND first_week = $2`, [leagueId, b.first_week, version ?? "unversioned"]);
  }
}

async function finalizeBlockWeeks(c: pg.PoolClient, leagueId: string, f: FantasyRow, plan: { ends: number[]; weeks: number }, block: { first: number; last: number }): Promise<void> {
  const sc = await loadScoring(c, leagueId, plan);
  const now = new Date().toISOString();
  for (let week = block.first; week <= Math.min(block.last, plan.weeks); week++) {
    if ((await c.query(`SELECT 1 FROM fantasy_week_facts WHERE league_id = $1 AND season = $2 AND week = $3 LIMIT 1`, [leagueId, f.season, week])).rowCount) continue;
    const tw = scoreWeekTeams(sc, week);
    if (!tw) continue;
    const batchId = `${leagueId}:${f.season}:w${week}:r1`;
    const facts = buildWeekFacts(leagueId, f.season, week, tw, { batchId, finalisedAt: now, prevRevision: new Map() });
    await insertWeekFacts(c, facts);
    await appendEvent(c, { leagueId, season: f.season, kind: "week.finalized", week, batchId, dedupeKey: `${f.season}:w${week}:r1`, facts });
  }
}

/** Standings as complete season facts for every team, from the CURRENT week facts. */
async function seasonFactsNow(c: Pick<pg.PoolClient, "query">, leagueId: string, f: FantasyRow, plan: { weeks: number }, sc: ScoringCtx, revision: number, batchId: string, finalisedAt: string, frozen: { members: Map<string, boolean | null>; checkpoint: string }): Promise<SeasonFact[]> {
  const latest = await latestWeekFacts(c, leagueId, f.season);
  const results = sc.inputs.schedule.filter((m) => m.week <= plan.weeks).map((m) => {
    const h = latest.get(`${m.week}|${sc.slotToTeam.get(m.home)}`), a = latest.get(`${m.week}|${sc.slotToTeam.get(m.away)}`);
    return { week: m.week, home: m.home, away: m.away, homeScore: h?.hundredths ?? 0, awayScore: a?.hundredths ?? 0 };
  });
  const standings = computeStandings([...sc.slotToTeam.keys()], results);
  const humanTeams = sc.teams.filter((t) => t.kind === "human").length;
  const competition = { size: sc.teams.length, humanTeams, aiTeams: sc.teams.length - humanTeams, formatVersion: COMPETITION_FORMAT_VERSION };
  return standings.map((s, i) => {
    const tid = sc.slotToTeam.get(s.slot)!;
    return {
      key: seasonKey(leagueId, f.season, tid, revision), kind: "fantasy-final" as const, leagueId, season: f.season, teamId: tid, owner: ownerOf(sc.byTeam.get(tid)!),
      rank: i + 1, wins: s.wins, losses: s.losses, ties: s.ties, pointsHundredths: s.pointsFor, decidedBy: s.decidedBy,
      memberAtCompletion: frozen.members.get(tid) ?? null, completionCheckpoint: frozen.checkpoint, competition, revision, supersedes: revision > 1 ? revision - 1 : null, batchId, finalisedAt, visibleAt: { phase: "REG" as const, week: plan.weeks },
    };
  });
}

async function insertSeasonFacts(c: Pick<pg.PoolClient, "query">, facts: readonly SeasonFact[]): Promise<void> {
  for (const f of facts) {
    await c.query(
      `INSERT INTO fantasy_season_facts (league_id, season, team_id, revision, supersedes, batch_id, owner_kind, owner_user_id, rank, wins, losses, ties, points_hundredths, finalised_at, decided_by, member_at_completion, completion_checkpoint, competition_size, human_teams, ai_teams, format_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) ON CONFLICT DO NOTHING`,
      [f.leagueId, f.season, f.teamId, f.revision, f.supersedes, f.batchId, f.owner.kind, f.owner.kind === "user" ? f.owner.userId : null, f.rank, f.wins, f.losses, f.ties, f.pointsHundredths, f.finalisedAt, f.decidedBy, f.memberAtCompletion, f.completionCheckpoint, f.competition.size, f.competition.humanTeams, f.competition.aiTeams, f.competition.formatVersion],
    );
  }
}

/**
 * The season is complete when EVERY week the fantasy schedule for this league contains (`plan.weeks`: not a fixed 18; a
 * humans-only league is shorter) has finalized facts. Durable: `completed_at`, the season facts, and one `season.completed` row.
 */
async function completeSeasonIfDone(c: pg.PoolClient, leagueId: string, f: FantasyRow, plan: { ends: number[]; weeks: number }, version: string | null): Promise<void> {
  if ((await c.query(`SELECT 1 FROM fantasy_leagues WHERE league_id = $1 AND completed_at IS NOT NULL`, [leagueId])).rowCount) return;
  const n = (await c.query<{ n: string }>(`SELECT count(DISTINCT week) AS n FROM fantasy_week_facts WHERE league_id = $1 AND season = $2 AND week <= $3`, [leagueId, f.season, plan.weeks])).rows[0]!;
  if (Number(n.n) !== plan.weeks) return;
  const sc = await loadScoring(c, leagueId, plan);
  const batchId = `${leagueId}:${f.season}:season:r1`;
  // Membership is resolved HERE, inside the checkpoint that completes the season, and frozen into the facts: nobody has to query it later,
  // a departure or readmission afterwards changes nothing, and a revision carries it unchanged. An AI team has no account (null).
  const current = await currentMemberIds(c, leagueId);
  const members = new Map(sc.teams.map((t) => [t.team_id, t.kind === "human" && t.user_id ? current.has(t.user_id) : null] as const));
  const facts = await seasonFactsNow(c, leagueId, f, plan, sc, 1, batchId, new Date().toISOString(), { members, checkpoint: `${leagueId}:${f.season}:v${version ?? "unversioned"}` });
  await insertSeasonFacts(c, facts);
  await appendEvent(c, { leagueId, season: f.season, kind: "season.completed", week: null, batchId, dedupeKey: `${f.season}:season:r1`, facts });
  await c.query(`UPDATE fantasy_leagues SET completed_at = now(), season_revision = 1 WHERE league_id = $1`, [leagueId]);
}

/**
 * The audited repair path (the only way a stored statistic or a fact changes). Commissioner only. It re-derives one block's
 * statistics from the NFL document's checkpoint journal; where they differ it
 *   - updates the statistic rows and writes an audit row per change (old, new, actor, reason),
 *   - bumps the block's repair counter,
 *   - re-scores the block's weeks and, for every week whose facts changed, writes revision n+1 (a COMPLETE restated fact for each
 *     changed team, `supersedes` n) and ONE `week.revised` outbox row for that week;
 *   - if the season was already complete, restates every team's season fact at the next season revision and writes ONE
 *     `season.revised` row.
 * All of it is one transaction, so a consumer never sees half a batch. Nobody can enter a number. A repeated `requestId`
 * returns the first answer and writes nothing; a request that finds nothing different writes nothing either.
 */
export async function reconcileBlock(leagueId: string, userId: string, blockFirst: number, reason: string, requestId?: string): Promise<{ ok: true; changed: number; revision: number; repairId: string | null; weeksRevised: number[]; seasonRevised: boolean; repeated?: true }> {
  const why = reason.trim();
  if (why.length < 5 || why.length > 300) throw new ActionError("Say why in a few words (5-300 characters): corrections are audited.", 400);
  if (requestId !== undefined && (requestId.length < 1 || requestId.length > 100)) throw new ActionError("That request id is not valid.", 400);
  return fantasyTx(leagueId, async (c, info, f) => {
    if (!f) throw new ActionError("Fantasy football is not switched on in this league.", 404);
    const lg = await c.query<{ commissioner: string }>(`SELECT commissioner FROM leagues WHERE id = $1`, [leagueId]);
    if (lg.rows[0]?.commissioner !== userId) throw new ActionError("Only the commissioner can correct fantasy statistics.", 403);
    refusePaused(info);
    if (requestId) {
      const prior = (await c.query<{ result: { ok: true; changed: number; revision: number; repairId: string | null; weeksRevised: number[]; seasonRevised: boolean } }>(`SELECT result FROM fantasy_repairs WHERE league_id = $1 AND request_id = $2`, [leagueId, requestId])).rows[0];
      if (prior) return { ...prior.result, repeated: true as const };
    }
    const blk = (await c.query<{ last_week: number; revision: number }>(`SELECT last_week, revision FROM fantasy_blocks WHERE league_id = $1 AND first_week = $2 FOR UPDATE`, [leagueId, blockFirst])).rows[0];
    if (!blk) throw new ActionError("That block has not been locked, so there is nothing to correct.", 404);
    const state = await loadLeagueState(c, leagueId);
    const entry = await readJournal(c, leagueId, f.season, blockFirst);
    if (!entry) throw new ActionError("Fantasy no longer holds that block's checkpoint record, so its statistics cannot be re-derived. Nothing was changed.", 409);
    const ids = new Set((await c.query<{ player_id: string }>(`SELECT player_id FROM fantasy_players WHERE league_id = $1`, [leagueId])).rows.map((r) => r.player_id));
    const want = new Map<string, FantasyStatLine>();
    for (const [wk, lines] of Object.entries(entry.stats)) {
      const w = Number(wk);
      if (w < blockFirst || w > blk.last_week) continue;
      for (const [pid, line] of Object.entries(lines)) if (ids.has(pid)) want.set(`${w}|${pid}`, line);
    }
    const have = new Map<string, FantasyStatLine>();
    for (const r of (await c.query<{ week: number; player_id: string; stats: FantasyStatLine }>(`SELECT week, player_id, stats FROM fantasy_week_stats WHERE league_id = $1 AND week BETWEEN $2 AND $3 FOR UPDATE`, [leagueId, blockFirst, blk.last_week])).rows) have.set(`${r.week}|${r.player_id}`, r.stats);
    const diffs: { week: number; pid: string; old: FantasyStatLine | null; next: FantasyStatLine | null }[] = [];
    for (const k of new Set([...want.keys(), ...have.keys()])) {
      const a = have.get(k) ?? null, b = want.get(k) ?? null;
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      const [w, pid] = k.split("|");
      diffs.push({ week: Number(w), pid: pid!, old: a, next: b });
    }
    const none = { ok: true as const, changed: 0, revision: blk.revision, repairId: null, weeksRevised: [] as number[], seasonRevised: false };
    if (diffs.length === 0) {
      if (requestId) await c.query(`INSERT INTO fantasy_repairs (league_id, request_id, repair_id, result) VALUES ($1,$2,'none',$3) ON CONFLICT DO NOTHING`, [leagueId, requestId, JSON.stringify(none)]);
      return none;
    }
    const repairId = newBatchId();
    const revision = blk.revision + 1;
    for (const d of diffs) {
      if (d.next) await c.query(`INSERT INTO fantasy_week_stats (league_id, week, player_id, stats) VALUES ($1,$2,$3,$4) ON CONFLICT (league_id, week, player_id) DO UPDATE SET stats = $4`, [leagueId, d.week, d.pid, d.next]);
      else await c.query(`DELETE FROM fantasy_week_stats WHERE league_id = $1 AND week = $2 AND player_id = $3`, [leagueId, d.week, d.pid]);
      await c.query(`INSERT INTO fantasy_corrections (league_id, block_first, week, player_id, old_stats, new_stats, revision, reason, actor, repair_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [leagueId, blockFirst, d.week, d.pid, d.old, d.next, revision, why, userId, repairId]);
    }
    await c.query(`UPDATE fantasy_blocks SET revision = $3 WHERE league_id = $1 AND first_week = $2`, [leagueId, blockFirst, revision]);

    // re-score, then restate every fact that changed, as complete facts, one outbox row per week
    const plan = f.plan!;
    const sc = await loadScoring(c, leagueId, plan);
    const latest = await latestWeekFacts(c, leagueId, f.season);
    const now = new Date().toISOString();
    const weeksRevised: number[] = [];
    for (let week = blockFirst; week <= Math.min(blk.last_week, plan.weeks); week++) {
      const tw = scoreWeekTeams(sc, week);
      if (!tw || !tw.some((t) => latest.has(`${week}|${t.teamId}`))) continue;
      const prev = new Map(tw.map((t) => [t.teamId, latest.get(`${week}|${t.teamId}`)?.revision ?? 0]));
      const batchId = `${repairId}:w${week}`;
      const next = buildWeekFacts(leagueId, f.season, week, tw, { batchId, finalisedAt: now, prevRevision: prev });
      const changed = next.filter((n) => { const o = latest.get(`${week}|${n.teamId}`); return !o || weekContent(o) !== weekContent(n); });
      if (changed.length === 0) continue;
      await insertWeekFacts(c, changed);
      await appendEvent(c, { leagueId, season: f.season, kind: "week.revised", week, batchId, dedupeKey: batchId, facts: changed });
      weeksRevised.push(week);
    }
    let seasonRevised = false;
    if (weeksRevised.length && f.completed_at) {
      const rev = (await c.query<{ season_revision: number }>(`SELECT season_revision FROM fantasy_leagues WHERE league_id = $1`, [leagueId])).rows[0]!.season_revision + 1;
      const batchId = `${repairId}:season`;
      // eligibility is frozen at completion: a revision restates it exactly as the completing checkpoint resolved it
      const first = (await c.query<{ team_id: string; member_at_completion: boolean | null; completion_checkpoint: string }>(
        `SELECT team_id, member_at_completion, completion_checkpoint FROM fantasy_season_facts WHERE league_id = $1 AND season = $2 AND revision = 1`, [leagueId, f.season])).rows;
      const frozen = { members: new Map(first.map((r) => [r.team_id, r.member_at_completion] as const)), checkpoint: first[0]?.completion_checkpoint ?? "" };
      const facts = await seasonFactsNow(c, leagueId, f, plan, sc, rev, batchId, now, frozen);
      await insertSeasonFacts(c, facts);
      await appendEvent(c, { leagueId, season: f.season, kind: "season.revised", week: null, batchId, dedupeKey: batchId, facts });
      await c.query(`UPDATE fantasy_leagues SET season_revision = $2 WHERE league_id = $1`, [leagueId, rev]);
      seasonRevised = true;
    }
    const result = { ok: true as const, changed: diffs.length, revision, repairId, weeksRevised, seasonRevised };
    if (requestId) await c.query(`INSERT INTO fantasy_repairs (league_id, request_id, repair_id, result) VALUES ($1,$2,$3,$4)`, [leagueId, requestId, repairId, JSON.stringify(result)]);
    return result;
  }, "none");
}

// ---------------------------------------------------------------------------------------------
// test/ops helpers

export const _internals = { SUPPORTED_STAT_KEYS };
