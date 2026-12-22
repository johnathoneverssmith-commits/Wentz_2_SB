/**
 * The betting draft's storage and turn handling. PROVISIONAL (order, rounds, completion, absence): see draftRules.ts.
 *
 * Lock order, extending the existing one: league row (advance only) -> market window row -> THIS draft row -> wallet rows.
 * Nothing here takes the league row, and nothing here is written into the league document.
 */
import type pg from "pg";

import type { LeagueState } from "@/domain";
import { standingsOrder } from "@/state/singleBracket.ts";

import { ActionError, pool } from "../db.js";
import { Refusal } from "./rules.js";
import { afterTurn, draftOrder, isComplete, onTheClock, type DraftCursor } from "./draftRules.js";

let exclusive = true;
/** Tests of accounting/locking/settlement reuse one offering many times; they switch exclusivity off. The draft's own tests never do. */
export function setExclusivityForTest(on: boolean): void {
  if (process.env.NODE_ENV !== "test" && process.env.VITEST !== "true") throw new Error("setExclusivityForTest is for tests only.");
  exclusive = on;
}
export const exclusivityOn = (): boolean => exclusive;

export interface DraftRow {
  league_id: string;
  window_key: string;
  season: number;
  status: "open" | "complete";
  cursor: DraftCursor;
  version: number;
  turn_started_at: Date;
}

/** The humans with a seat: the people who take turns. Ascending id, so the creator's answer never depends on query order. */
async function seatedHumans(c: pg.PoolClient | typeof pool, leagueId: string, s: LeagueState): Promise<Map<string, string>> {
  const humans = new Set(s.gms.filter((g) => g.isHuman).map((g) => g.id));
  const r = await c.query<{ user_id: string; team_code: string; gm_id: string }>(
    `SELECT user_id, team_code, gm_id FROM franchises WHERE league_id = $1 AND user_id IS NOT NULL ORDER BY user_id`,
    [leagueId],
  );
  return new Map(r.rows.filter((x) => humans.has(x.gm_id) && !x.team_code.startsWith("unclaimed:")).map((x) => [x.user_id, x.team_code]));
}

/** Creates the window's draft row if it does not exist yet. Idempotent and race-safe; reads only committed rows and the document. */
export async function ensureDraft(leagueId: string, s: LeagueState, windowKey: string): Promise<void> {
  // A plain read first: it never waits for a row lock, so a window an advancement is closing (which holds this row until commit)
  // cannot hold a placement up here. Only a draft that does not exist yet is inserted.
  const there = await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, windowKey]);
  if (there.rowCount) return;
  const teamOf = await seatedHumans(pool, leagueId, s);
  if (teamOf.size === 0) return;
  const played = s.games.some((g) => g.phase === "REG" && g.played);
  const order = draftOrder([...teamOf.keys()], leagueId, windowKey, played ? standingsOrder(s) : null, teamOf);
  const cursor: DraftCursor = { order, turn: 0, round: 1, done: [], picks: {} };
  await pool.query(
    `INSERT INTO betting_drafts (league_id, window_key, season, status, cursor) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (league_id, window_key) DO NOTHING`,
    [leagueId, windowKey, s.season, isComplete(cursor) ? "complete" : "open", JSON.stringify(cursor)],
  );
}

/**
 * Locks the window's draft row and applies the absence policy: a turn nobody takes within the league's own pick timeout is
 * passed for them (never a bet, only a pass). The caller holds the window row's share lock and is in a transaction.
 */
export async function lockDraft(c: pg.PoolClient, leagueId: string, windowKey: string, pickTimeoutHours: number): Promise<DraftRow | null> {
  const r = await c.query<DraftRow>(`SELECT * FROM betting_drafts WHERE league_id = $1 AND window_key = $2 FOR UPDATE`, [leagueId, windowKey]);
  let row = r.rows[0];
  if (!row) return null;
  if (row.status !== "open") return row;
  const budgetMs = Math.max(1, pickTimeoutHours) * 3_600_000;
  let started = row.turn_started_at.getTime();
  let cursor = row.cursor;
  let version = row.version;
  let changed = false;
  while (onTheClock(cursor) && Date.now() - started >= budgetMs) {
    cursor = afterTurn(cursor, "pass");
    started += budgetMs;
    version++;
    changed = true;
  }
  if (!changed) return row;
  const done = isComplete(cursor);
  const upd = await c.query<DraftRow>(
    `UPDATE betting_drafts SET cursor = $3, version = $4, turn_started_at = $5, status = $6, completed_at = CASE WHEN $6 = 'complete' THEN now() ELSE completed_at END
       WHERE league_id = $1 AND window_key = $2 RETURNING *`,
    [leagueId, windowKey, JSON.stringify(cursor), version, new Date(started), done ? "complete" : "open"],
  );
  row = upd.rows[0]!;
  return row;
}

/** Throws unless `userId` holds the turn and `turn` is the version they were shown. A stale or foreign request changes nothing. */
export function assertTurn(row: DraftRow | null, userId: string, turn: unknown): asserts row is DraftRow {
  if (!row) throw new Refusal("The betting draft for this window hasn't opened.", "no_draft");
  if (row.status !== "open") throw new Refusal("The betting draft for this window is over.", "draft_complete");
  if (typeof turn !== "number" || !Number.isInteger(turn)) throw new ActionError("Send the turn number you were shown.", 400);
  if (turn !== row.version) throw new Refusal("The turn has moved on. Look at the board again.", "stale_turn");
  const at = onTheClock(row.cursor);
  if (!at || at.user !== userId) throw new Refusal("It isn't your turn.", "not_your_turn");
}

/** Records a pick or a pass: moves the cursor, bumps the version, restarts the turn clock. In the caller's transaction. */
export async function recordTurn(c: pg.PoolClient, row: DraftRow, action: "pick" | "pass"): Promise<DraftRow> {
  const cursor = afterTurn(row.cursor, action);
  const done = isComplete(cursor);
  const upd = await c.query<DraftRow>(
    `UPDATE betting_drafts SET cursor = $3, version = version + 1, turn_started_at = now(), status = $4,
            completed_at = CASE WHEN $4 = 'complete' THEN now() ELSE completed_at END
       WHERE league_id = $1 AND window_key = $2 RETURNING *`,
    [row.league_id, row.window_key, JSON.stringify(cursor), done ? "complete" : "open"],
  );
  return upd.rows[0]!;
}

/** What a participant may see of the draft: the order, whose turn it is, their own picks. Never anyone's selection or stake. */
export function draftView(row: DraftRow | null, userId: string, names: ReadonlyMap<string, string>) {
  if (!row) return null;
  const at = row.status === "open" ? onTheClock(row.cursor) : null;
  return {
    status: row.status,
    turn: row.version,
    round: at?.round ?? null,
    rounds: 3,
    onTheClock: at ? { user: at.user, name: names.get(at.user) ?? "a GM" } : null,
    yourTurn: at?.user === userId,
    order: row.cursor.order.map((u) => ({ user: u, name: names.get(u) ?? "a GM", picks: row.cursor.picks[u] ?? 0, passed: row.cursor.done.includes(u) && (row.cursor.picks[u] ?? 0) < 3, you: u === userId })),
    turnStartedAt: row.turn_started_at.toISOString(),
  };
}

/**
 * Applies the absence policy for a draft nobody is acting on, so a board read shows the real turn. A plain read decides whether
 * anything is overdue; only then does it try the row lock, and it SKIPS a row that is locked (an advancement closing the window
 * holds it), so a read never waits.
 */
export async function sweepDraft(leagueId: string, windowKey: string, pickTimeoutHours: number): Promise<void> {
  const due = await pool.query(
    `SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2 AND status = 'open' AND now() - turn_started_at >= make_interval(hours => $3)`,
    [leagueId, windowKey, Math.max(1, pickTimeoutHours)],
  );
  if (!due.rowCount) return;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const got = await c.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2 FOR UPDATE SKIP LOCKED`, [leagueId, windowKey]);
    if (got.rowCount) await lockDraft(c, leagueId, windowKey, pickTimeoutHours);
    await c.query("COMMIT");
  } catch {
    await c.query("ROLLBACK").catch(() => undefined);
  } finally {
    c.release();
  }
}

/**
 * THE ONE NEW ADVANCEMENT GATE (proposed; awaiting owner approval). When betting is on and this window's draft has begun and is
 * not over, a GM's press of the season's checkpoint button is refused, naming who is on the clock. It cannot stall a league:
 * a turn expires (the pick timeout passes for the absent), the commissioner's force-advance carries no seat and skips it, and a
 * draft nobody has opened has nobody on the clock. Preparation finishing, a selection, or a pass never sets or clears readiness.
 */
export async function bettingDraftBlocks(c: pg.PoolClient, leagueId: string, windowKey: string, pickTimeoutHours: number): Promise<string | null> {
  // lock order: window row, then draft row (a placement holds the window FOR SHARE and then wants the draft; taking them the other way
  // round here would be a cycle). The row may not exist yet, in which case no placement can be holding it.
  await c.query(`SELECT 1 FROM betting_market_locks WHERE league_id = $1 AND lock_key = $2 FOR UPDATE`, [leagueId, windowKey]);
  const row = await lockDraft(c, leagueId, windowKey, pickTimeoutHours); // applies the absence policy first, so an absent GM never holds the gate
  if (!row || row.status !== "open") return null;
  const at = onTheClock(row.cursor);
  if (!at) return null;
  const who = await c.query<{ name: string }>(`SELECT name FROM users WHERE id = $1`, [at.user]);
  return who.rows[0]?.name ?? "a GM";
}
