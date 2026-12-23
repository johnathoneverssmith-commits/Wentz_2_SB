/**
 * Fantasy FACTS for a consumer (a reward layer or anything else): authoritative, immutable, revisioned, and READ-ONLY.
 *
 * What this module is not: it holds no wallet, balance, amount, entitlement or reward-rule version, and calls nothing. A consumer
 * derives whatever it wants from the facts. Nothing here is ever sent to a client: the HTTP view never reads these tables, and every
 * fact carries `visibleAt` so a later display can be gated on the viewer's own reveal marker.
 *
 * Three separate states, derived separately:
 *   RECORDED   the block's statistics snapshot (`fantasy_week_stats`, taken at the lock from the NFL document's checkpoint journal);
 *   REVEALED   per account (`reveal.regularWeek[gm]`), which gates the fantasy VIEW only, never these facts;
 *   FINALIZED  a week fact exists: statistics recorded, block committed, lineups locked, and no repair open (a repair is one
 *              transaction, so it is never half-visible).
 *
 * Revisions. A logical reward is (league, season, kind, week, team). Revision 1 is written when the week finalizes; a correction writes
 * n+1 as a COMPLETE restated fact (never a patch) that `supersedes` n. Numbers are monotonic per logical reward, never reused, and
 * every revision is kept (UPDATE is refused by trigger). A correction touches several rows at once (both matchup teams, the old and
 * new high-score holder, every re-ranked season team), so it is ONE outbox row per week with all affected facts, in one transaction.
 *
 * Owners. `{kind:'user', userId}` for a human team; `{kind:'ai'}` for an AI manager, with no `userId` property at all, enforced by a
 * type, by `ownerOf`, and by a CHECK constraint (`owner_kind = 'user'` iff `owner_user_id` is set).
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";

import { pool } from "../db.js";

export type FactOwner = { kind: "user"; userId: string } | { kind: "ai" } | { kind: "none" };
export type Provenance = "human_submitted" | "human_delegated" | "automatic_fallback";
export interface VisibleAt { phase: "REG"; week: number }

export interface WeekFact {
  key: string;
  kind: "fantasy-week";
  leagueId: string;
  season: number;
  week: number;
  teamId: string;
  owner: FactOwner;
  /** points in hundredths */
  hundredths: number;
  opponentTeamId: string;
  result: "W" | "L" | "T";
  /** the week's top score (ties: every holder) */
  highScore: boolean;
  /** how many teams (human or AI) share the week's top score: 1 unless tied */
  highScoreHolders: number;
  lineup: { provenance: Provenance; actor: string; at: string | null };
  revision: number;
  supersedes: number | null;
  batchId: string;
  finalisedAt: string;
  visibleAt: VisibleAt;
}

export interface SeasonFact {
  key: string;
  kind: "fantasy-final";
  leagueId: string;
  season: number;
  teamId: string;
  owner: FactOwner;
  rank: number;
  wins: number;
  losses: number;
  ties: number;
  pointsHundredths: number;
  /** what separated this team from the one ranked directly above it (rank 1: none); ranks are always unique */
  decidedBy: "none" | "win_pct" | "points" | "head_to_head" | "slot";
  /**
   * Whether this account was a CURRENT member of the league at the checkpoint that completed the season, resolved in that
   * transaction and frozen: a later revision carries it unchanged. null for an AI team (it has no account).
   */
  memberAtCompletion: boolean | null;
  /** the checkpoint that completed the season: `{league}:{season}:v{NFL version}` */
  completionCheckpoint: string;
  /**
   * The competition these ranks belong to: `size` fantasy teams (ranks are exactly 1..size), `humanTeams` of them human and `aiTeams`
   * AI (an AI team never carries an account; its rank is a fact, not an entitlement). `formatVersion` names the sizing/format rule
   * (COMPETITION_FORMAT_VERSION) the competition was built under, so a consumer can pin the rules it applied. Identical on every
   * revision of the season.
   */
  competition: { size: number; humanTeams: number; aiTeams: number; formatVersion: string };
  revision: number;
  supersedes: number | null;
  batchId: string;
  finalisedAt: string;
  visibleAt: VisibleAt;
}

export type EventKind = "week.finalized" | "week.revised" | "season.completed" | "season.revised" | "block.disclosable";
export interface FantasyEvent {
  leagueId: string;
  seq: number;
  eventId: string;
  kind: EventKind;
  batchId: string;
  season: number;
  week: number | null;
  /** complete facts for every affected team (week facts, or season facts) */
  facts: (WeekFact | SeasonFact)[];
  /** block.disclosable only: the block that was left, and the NFL version of the checkpoint that left it */
  block?: { first: number; last: number };
  exitVersion?: string | null;
  createdAt: string;
}

export const weekKey = (league: string, season: number, week: number, team: string, revision: number): string => `fantasy:${league}:${season}:w${week}:${team}:r${revision}`;
export const seasonKey = (league: string, season: number, team: string, revision: number): string => `fantasy:${league}:${season}:final:${team}:r${revision}`;

/** The only way an owner is built. An AI team yields `{kind:'ai'}` whatever else is on its row. */
export function ownerOf(team: { kind: "human" | "ai"; user_id: string | null }): FactOwner {
  if (team.kind === "ai") return { kind: "ai" };
  return team.user_id ? { kind: "user", userId: team.user_id } : { kind: "none" };
}

export const newBatchId = (): string => `rep-${randomUUID()}`;

// ---------------------------------------------------------------------------------------------
// pure builders

export interface TeamWeekInput {
  teamId: string;
  owner: FactOwner;
  hundredths: number;
  opponentTeamId: string;
  provenance: { provenance: Provenance; actor: string; at: string | null };
}

/** Complete week facts for every team that played, at one revision (`prev` gives each team's last revision, if any). */
export function buildWeekFacts(
  leagueId: string,
  season: number,
  week: number,
  teams: readonly TeamWeekInput[],
  meta: { batchId: string; finalisedAt: string; prevRevision: ReadonlyMap<string, number> },
): WeekFact[] {
  const top = Math.max(...teams.map((t) => t.hundredths));
  const byTeam = new Map(teams.map((t) => [t.teamId, t]));
  return teams.map((t) => {
    const opp = byTeam.get(t.opponentTeamId);
    const prev = meta.prevRevision.get(t.teamId) ?? 0;
    const revision = prev + 1;
    return {
      key: weekKey(leagueId, season, week, t.teamId, revision),
      kind: "fantasy-week" as const,
      leagueId, season, week,
      teamId: t.teamId,
      owner: t.owner,
      hundredths: t.hundredths,
      opponentTeamId: t.opponentTeamId,
      result: !opp || t.hundredths === opp.hundredths ? "T" : t.hundredths > opp.hundredths ? "W" : "L",
      highScore: t.hundredths === top,
      highScoreHolders: teams.filter((x) => x.hundredths === top).length,
      lineup: t.provenance,
      revision,
      supersedes: prev > 0 ? prev : null,
      batchId: meta.batchId,
      finalisedAt: meta.finalisedAt,
      visibleAt: { phase: "REG" as const, week },
    };
  });
}

/** The comparable content of a week fact: what a consumer would act on. A revision is written only if this changes. */
export const weekContent = (f: Pick<WeekFact, "hundredths" | "result" | "highScore" | "highScoreHolders" | "opponentTeamId" | "lineup">): string =>
  JSON.stringify([f.hundredths, f.result, f.highScore, f.highScoreHolders, f.opponentTeamId, f.lineup.provenance, f.lineup.actor]);

// ---------------------------------------------------------------------------------------------
// row mapping

export interface WeekFactRow {
  league_id: string; season: number; week: number; team_id: string; revision: number; supersedes: number | null; batch_id: string;
  owner_kind: "user" | "ai" | "none"; owner_user_id: string | null; hundredths: number; opponent_team_id: string; result: "W" | "L" | "T";
  high_score: boolean; high_score_holders: number; lineup_provenance: Provenance; lineup_actor: string; lineup_at: Date | null; finalised_at: Date;
}
/** The competition sizing/format rule: even team counts 4-10 from 16 eligible players per NFL team at a 1.25x margin, 12-player rosters, no byes. Change it when that rule changes. */
export const COMPETITION_FORMAT_VERSION = "fantasy-comp-1";

export interface SeasonFactRow {
  league_id: string; season: number; team_id: string; revision: number; supersedes: number | null; batch_id: string;
  owner_kind: "user" | "ai" | "none"; owner_user_id: string | null; rank: number; wins: number; losses: number; ties: number; points_hundredths: number; decided_by: SeasonFact["decidedBy"]; member_at_completion: boolean | null; completion_checkpoint: string; competition_size: number | null; human_teams: number | null; ai_teams: number | null; format_version: string | null; finalised_at: Date;
}
const ownerFromRow = (kind: "user" | "ai" | "none", userId: string | null): FactOwner => (kind === "user" && userId ? { kind: "user", userId } : kind === "ai" ? { kind: "ai" } : { kind: "none" });

export function weekFactFromRow(r: WeekFactRow, plan: { weeks: number }): WeekFact {
  void plan;
  return {
    key: weekKey(r.league_id, r.season, r.week, r.team_id, r.revision), kind: "fantasy-week", leagueId: r.league_id, season: r.season, week: r.week, teamId: r.team_id,
    owner: ownerFromRow(r.owner_kind, r.owner_user_id), hundredths: r.hundredths, opponentTeamId: r.opponent_team_id, result: r.result, highScore: r.high_score, highScoreHolders: r.high_score_holders,
    lineup: { provenance: r.lineup_provenance, actor: r.lineup_actor, at: r.lineup_at ? r.lineup_at.toISOString() : null },
    revision: r.revision, supersedes: r.supersedes, batchId: r.batch_id, finalisedAt: r.finalised_at.toISOString(), visibleAt: { phase: "REG", week: r.week },
  };
}
export function seasonFactFromRow(r: SeasonFactRow, lastWeek: number): SeasonFact {
  return {
    key: seasonKey(r.league_id, r.season, r.team_id, r.revision), kind: "fantasy-final", leagueId: r.league_id, season: r.season, teamId: r.team_id,
    owner: ownerFromRow(r.owner_kind, r.owner_user_id), rank: r.rank, wins: r.wins, losses: r.losses, ties: r.ties, pointsHundredths: r.points_hundredths, decidedBy: r.decided_by, memberAtCompletion: r.member_at_completion, completionCheckpoint: r.completion_checkpoint,
    competition: { size: r.competition_size ?? 10, humanTeams: r.human_teams ?? 0, aiTeams: r.ai_teams ?? 0, formatVersion: r.format_version ?? COMPETITION_FORMAT_VERSION },
    revision: r.revision, supersedes: r.supersedes, batchId: r.batch_id, finalisedAt: r.finalised_at.toISOString(), visibleAt: { phase: "REG", week: lastWeek },
  };
}

// ---------------------------------------------------------------------------------------------
// the read interface (server-only: no route returns any of this)

export async function currentWeekFacts(leagueId: string): Promise<WeekFact[]> {
  const rows = (await pool.query<WeekFactRow>(
    `SELECT DISTINCT ON (season, week, team_id) * FROM fantasy_week_facts WHERE league_id = $1 ORDER BY season, week, team_id, revision DESC`, [leagueId])).rows;
  return rows.map((r) => weekFactFromRow(r, { weeks: 0 }));
}
export async function weekFactHistory(leagueId: string, week: number, teamId: string): Promise<WeekFact[]> {
  const rows = (await pool.query<WeekFactRow>(`SELECT * FROM fantasy_week_facts WHERE league_id = $1 AND week = $2 AND team_id = $3 ORDER BY revision`, [leagueId, week, teamId])).rows;
  return rows.map((r) => weekFactFromRow(r, { weeks: 0 }));
}
export async function currentSeasonFacts(leagueId: string): Promise<SeasonFact[]> {
  const f = (await pool.query<{ plan: { weeks: number } | null }>(`SELECT plan FROM fantasy_leagues WHERE league_id = $1`, [leagueId])).rows[0];
  const rows = (await pool.query<SeasonFactRow>(
    `SELECT DISTINCT ON (season, team_id) * FROM fantasy_season_facts WHERE league_id = $1 ORDER BY season, team_id, revision DESC`, [leagueId])).rows;
  return rows.map((r) => seasonFactFromRow(r, f?.plan?.weeks ?? 0));
}

interface EventRow { league_id: string; seq: number; event_id: string; kind: EventKind; batch_id: string; season: number; week: number | null; payload: { facts: (WeekFact | SeasonFact)[]; block?: { first: number; last: number }; exitVersion?: string | null }; created_at: Date }
const eventFromRow = (r: EventRow): FantasyEvent => ({ leagueId: r.league_id, seq: r.seq, eventId: r.event_id, kind: r.kind, batchId: r.batch_id, season: r.season, week: r.week, facts: r.payload.facts, ...(r.payload.block ? { block: r.payload.block, exitVersion: r.payload.exitVersion ?? null } : {}), createdAt: r.created_at.toISOString() });

/** Events of one league after `afterSeq`, oldest first. `seq` is gapless, so a consumer can detect a hole instead of silently skipping. */
export async function readEvents(leagueId: string, afterSeq = 0, limit = 100): Promise<FantasyEvent[]> {
  const rows = (await pool.query<EventRow>(`SELECT * FROM fantasy_events WHERE league_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`, [leagueId, afterSeq, Math.min(Math.max(1, limit), 500)])).rows;
  return rows.map(eventFromRow);
}

/** A consumer's stored position in one league (0 when it has none). */
export async function getCursor(consumer: string, leagueId: string): Promise<number> {
  return (await pool.query<{ last_seq: number }>(`SELECT last_seq FROM fantasy_event_cursors WHERE consumer = $1 AND league_id = $2`, [consumer, leagueId])).rows[0]?.last_seq ?? 0;
}
/** Moves a cursor forward only (idempotent; a lower or equal value changes nothing); never beyond the last event. */
export async function advanceCursor(consumer: string, leagueId: string, seq: number): Promise<number> {
  const r = await pool.query<{ last_seq: number }>(
    `INSERT INTO fantasy_event_cursors (consumer, league_id, last_seq)
       SELECT $1, $2, LEAST($3::int, COALESCE((SELECT max(seq) FROM fantasy_events WHERE league_id = $2), 0)) WHERE EXISTS (SELECT 1 FROM fantasy_leagues WHERE league_id = $2)
     ON CONFLICT (consumer, league_id) DO UPDATE SET last_seq = GREATEST(fantasy_event_cursors.last_seq, EXCLUDED.last_seq), updated_at = now()
     RETURNING last_seq`,
    [consumer, leagueId, seq],
  );
  return r.rows[0]?.last_seq ?? 0;
}

/** Leagues with events a consumer has not yet read (cheap: one grouped query). */
export async function leaguesWithUnread(consumer: string): Promise<{ leagueId: string; lastSeq: number; cursor: number }[]> {
  const r = await pool.query<{ league_id: string; last: number; cursor: number }>(
    `SELECT e.league_id, max(e.seq) AS last, COALESCE(c.last_seq, 0) AS cursor FROM fantasy_events e
       LEFT JOIN fantasy_event_cursors c ON c.league_id = e.league_id AND c.consumer = $1
      GROUP BY e.league_id, c.last_seq HAVING max(e.seq) > COALESCE(c.last_seq, 0)`,
    [consumer],
  );
  return r.rows.map((x) => ({ leagueId: x.league_id, lastSeq: Number(x.last), cursor: Number(x.cursor) }));
}

export type Queryable = Pick<pg.PoolClient, "query">;

/** Appends one outbox row. Must run under the league's `fantasy_leagues FOR UPDATE` lock (that is what makes `seq` gapless). */
export async function appendEvent(c: Queryable, e: { leagueId: string; season: number; kind: EventKind; week: number | null; batchId: string; dedupeKey: string; facts: (WeekFact | SeasonFact)[]; block?: { first: number; last: number }; exitVersion?: string | null }): Promise<boolean> {
  const r = await c.query(
    `INSERT INTO fantasy_events (league_id, seq, event_id, kind, batch_id, dedupe_key, season, week, payload)
     SELECT $1, COALESCE(max(seq), 0) + 1, $2, $3, $4, $5, $6, $7, $8 FROM fantasy_events WHERE league_id = $1
     ON CONFLICT (league_id, dedupe_key) DO NOTHING`,
    [e.leagueId, `evt-${randomUUID()}`, e.kind, e.batchId, e.dedupeKey, e.season, e.week, JSON.stringify({ facts: e.facts, ...(e.block ? { block: e.block, exitVersion: e.exitVersion ?? null } : {}) })],
  );
  return (r.rowCount ?? 0) > 0;
}
