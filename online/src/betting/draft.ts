/**
 * The betting draft's storage and turn handling. The fixed board, three picks each, "pass ends your turns", random first
 * window then worst disclosed betting record first, snake rounds, and NO clock of any kind are owner-approved; see draftRules.ts.
 *
 * Lock order, extending the existing one: league row (advance only) -> market window row -> THIS draft row -> wallet rows.
 * Nothing here takes the league row, and nothing here is written into the league document.
 */
import type pg from "pg";

import type { LeagueState } from "@/domain";
import { ActionError, pool } from "../db.js";
import { Refusal } from "./rules.js";
import { afterTurn, draftOrder, isComplete, onTheClock, type DraftCursor } from "./draftRules.js";
import { OFFERINGS_PER_PARTICIPANT, type Offering } from "./offerings.js";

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
  /** the fixed board, frozen when the draft opened */
  offerings: Offering[];
  /** `complete` (everyone finished), `checkpoint` (the league advanced) or `commissioner` (the explicit close-and-advance) */
  completed_by: string | null;
}

/** The humans with a seat: the people who take turns. Ascending id, so the creator's answer never depends on query order. */
export async function seatedHumans(c: pg.PoolClient | typeof pool, leagueId: string, s: LeagueState): Promise<Map<string, string>> {
  const humans = new Set(s.gms.filter((g) => g.isHuman).map((g) => g.id));
  const r = await c.query<{ user_id: string; team_code: string; gm_id: string }>(
    `SELECT user_id, team_code, gm_id FROM franchises WHERE league_id = $1 AND user_id IS NOT NULL ORDER BY user_id`,
    [leagueId],
  );
  return new Map(r.rows.filter((x) => humans.has(x.gm_id) && !x.team_code.startsWith("unclaimed:")).map((x) => [x.user_id, x.team_code]));
}

export interface DraftHooks {
  /** the fixed board for this many participants (called only when the draft does not exist yet) */
  offerings: (participants: number, teams: readonly string[]) => Offering[];
  /** each participant's DISCLOSED betting record (net points; lower is worse), or null for the season's first window */
  records: (users: readonly string[]) => Promise<Map<string, number> | null>;
  /** Once per window, in the transaction that creates its draft, with the participants in ascending id: credits the window's allowance. Idempotent. */
  opened?: (c: pg.PoolClient, users: string[]) => Promise<void>;
}

/** `open`: the window has its draft. `none`: betting is off for the league, or nobody is seated. `short`: no full board could be made, so there is no draft. `pending`: the book is still working out its lines. */
export type WindowDraft = "open" | "none" | "short" | "pending";

/**
 * Creates the window's draft row (order and fixed board) if it does not exist yet. Idempotent and race-safe; reads only committed rows and the document.
 *
 * FAILS CLOSED: the board is exactly participants x 3 or there is no draft at all. A board that cannot be filled creates nothing, credits
 * nothing and holds nothing up; it is never padded or shortened.
 *
 * The allowance and the draft row are one transaction, which holds the league's side-game switch FOR SHARE: a commissioner who switches
 * betting off either did so first (nothing is created or credited) or is told the draft has begun. Lock order: switch, wallets, draft row.
 */
export async function ensureDraft(leagueId: string, s: LeagueState, windowKey: string, hooks: DraftHooks): Promise<WindowDraft> {
  // A plain read first: it never waits for a row lock, so a window an advancement is closing (which holds this row until commit)
  // cannot hold a placement up here. Only a draft that does not exist yet is inserted.
  const there = await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, windowKey]);
  if (there.rowCount) return "open";
  const teamOf = await seatedHumans(pool, leagueId, s);
  if (teamOf.size === 0) return "none";
  const users = [...teamOf.keys()];
  const offerings = hooks.offerings(users.length, [...teamOf.values()]);
  if (offerings.length !== users.length * OFFERINGS_PER_PARTICIPANT) return "short";
  const order = draftOrder(users, leagueId, windowKey, await hooks.records(users));
  const cursor: DraftCursor = { order, turn: 0, round: 1, done: [], picks: {} };
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL lock_timeout = '20s'`);
    const on = await c.query<{ betting: boolean }>(`SELECT betting FROM league_side_games WHERE league_id = $1 FOR SHARE`, [leagueId]);
    if (!on.rows[0]?.betting) {
      await c.query("ROLLBACK");
      return "none";
    }
    await hooks.opened?.(c, [...users].sort());
    await c.query(
      `INSERT INTO betting_drafts (league_id, window_key, season, status, cursor, offerings) VALUES ($1,$2,$3,'open',$4,$5) ON CONFLICT (league_id, window_key) DO NOTHING`,
      [leagueId, windowKey, s.season, JSON.stringify(cursor), JSON.stringify(offerings)],
    );
    await c.query("COMMIT");
    return "open";
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

/**
 * Locks the window's draft row. There is NO clock: a turn waits for the person whose turn it is, for as long as it takes, and only
 * the participants' own pass/selection, the commissioner's explicit close-and-advance, or the checkpoint itself ends it. The caller
 * holds the window row's lock and is in a transaction.
 */
export async function lockDraft(c: pg.PoolClient, leagueId: string, windowKey: string): Promise<DraftRow | null> {
  const r = await c.query<DraftRow>(`SELECT * FROM betting_drafts WHERE league_id = $1 AND window_key = $2 FOR UPDATE`, [leagueId, windowKey]);
  return r.rows[0] ?? null;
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

/** Records a pick or a pass: moves the cursor and bumps the version. In the caller's transaction. */
export async function recordTurn(c: pg.PoolClient, row: DraftRow, action: "pick" | "pass"): Promise<DraftRow> {
  const cursor = afterTurn(row.cursor, action);
  const taken = Object.values(cursor.picks).reduce((n, x) => n + x, 0);
  const done = isComplete(cursor, row.offerings.length > 0 && taken >= row.offerings.length);
  const upd = await c.query<DraftRow>(
    `UPDATE betting_drafts SET cursor = $3, version = version + 1, status = $4,
            completed_at = CASE WHEN $4 = 'complete' THEN now() ELSE completed_at END,
            completed_by = CASE WHEN $4 = 'complete' THEN 'complete' ELSE completed_by END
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
    closedBy: row.completed_by,
  };
}

/**
 * THE ADVANCEMENT GATE (owner-approved): ordinary advancement waits for the betting draft. When betting is on and this window's
 * draft is not over (`gate.ts` makes sure a draft that is due has begun), a press of the season's checkpoint button, the phase-timeout sweep and the commissioner's plain
 * force-advance are all refused/skipped, naming who is on the clock. There is no timer to release it. The ONE way past an unfinished
 * draft is the commissioner's explicit close-and-advance (`closeDraftForAdvance`), which says so on the screen and in the log.
 * Preparation finishing, a selection or a pass never sets or clears readiness.
 */
export async function bettingDraftBlocks(c: pg.PoolClient, leagueId: string, windowKey: string): Promise<string | null> {
  // lock order: window row, then draft row (a placement holds the window FOR SHARE and then wants the draft; taking them the other way
  // round here would be a cycle). The row may not exist yet, in which case no placement can be holding it.
  // The window row must EXIST before the draft row is taken: a placement that finds none creates it, then wants the draft, so an
  // advancement that took the draft first and the window second would deadlock with it (found by the close-and-advance race test).
  await c.query(`INSERT INTO betting_market_locks (league_id, lock_key, status) VALUES ($1,$2,'open') ON CONFLICT DO NOTHING`, [leagueId, windowKey]);
  await c.query(`SELECT 1 FROM betting_market_locks WHERE league_id = $1 AND lock_key = $2 FOR UPDATE`, [leagueId, windowKey]);
  const row = await lockDraft(c, leagueId, windowKey);
  if (!row || row.status !== "open") return null;
  const at = onTheClock(row.cursor);
  if (!at) return null;
  const who = await c.query<{ name: string }>(`SELECT name FROM users WHERE id = $1`, [at.user]);
  return who.rows[0]?.name ?? "a GM";
}

/**
 * The commissioner's explicit close-and-advance: ends the window's draft where it stands (selections already made stand, every
 * remaining turn is forfeited, nothing is auto-picked), recorded as `commissioner`. Window row first, then the draft row; the
 * caller is in the advance transaction that holds the league row. Returns who was still on the clock, or null if nothing was open.
 */
export async function closeDraftForAdvance(c: pg.PoolClient, leagueId: string, windowKey: string): Promise<string | null> {
  const who = await bettingDraftBlocks(c, leagueId, windowKey);
  await c.query(`UPDATE betting_drafts SET status = 'complete', completed_at = clock_timestamp(), completed_by = 'commissioner', version = version + 1 WHERE league_id = $1 AND window_key = $2 AND status = 'open'`, [leagueId, windowKey]);
  return who;
}
