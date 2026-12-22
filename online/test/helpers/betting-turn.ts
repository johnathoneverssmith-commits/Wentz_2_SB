/**
 * Test support: most betting tests are about quoting, accounting, locking and settlement, not about whose turn it is. This puts
 * the caller on the clock at the draft's CURRENT version (directly in the database, the way a fixture does), then places.
 * The draft's own rules are tested in betting-draft.test.ts, which never uses this.
 */
import { pool, readLeague } from "../../src/db.js";
import { setExclusivityForTest } from "../../src/betting/draft.js";
import { placeBet } from "../../src/betting/service.js";
import { windowOf } from "../../src/betting/windows.js";

setExclusivityForTest(false); // these suites reuse one offering freely; betting-draft.test.ts is the one that tests exclusivity

export async function onTurn(leagueId: string, userId: string): Promise<number> {
  const s = (await readLeague(leagueId))?.state;
  const w = s ? windowOf(s) : null;
  if (!s || !w) return 0;
  // these suites do not use the fixed board: the draft is just a turn holder for the one participant (the board is
  // betting-draft.test.ts's concern, which never uses this helper)
  // (a plain read first: an INSERT ... ON CONFLICT waits for a closing advancement's row lock, which a placement never does)
  const there = await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, w.lockKey]);
  if (!there.rowCount) await pool.query(
    `INSERT INTO betting_drafts (league_id, window_key, season, status, cursor, offerings) VALUES ($1,$2,$3,'open',$4,'[]') ON CONFLICT (league_id, window_key) DO NOTHING`,
    [leagueId, w.lockKey, s.season, JSON.stringify({ order: [userId], turn: 0, round: 1, done: [], picks: {} })],
  );
  // a window an advancement is closing holds its draft row until commit: do not wait for it (production's placement does not either)
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL lock_timeout = '250ms'`);
    const r = await c.query<{ version: number }>(
      `UPDATE betting_drafts SET status = 'open',
              cursor = jsonb_build_object('order', jsonb_build_array($3::text), 'turn', 0, 'round', 1, 'done', '[]'::jsonb, 'picks', '{}'::jsonb)
        WHERE league_id = $1 AND window_key = $2 AND status = 'open' RETURNING version`,
      [leagueId, w.lockKey, userId],
    );
    await c.query("COMMIT");
    return r.rows[0]?.version ?? 0;
  } catch {
    await c.query("ROLLBACK").catch(() => undefined);
    return 0;
  } finally {
    c.release();
  }
}

/**
 * Putting the caller on the clock and placing is one step, serialised across processes by an advisory lock, so two contenders in
 * a wallet/exposure test never fight over the TURN (that contest is betting-draft.test.ts's). It does not serialise placement
 * against an advancement, a window close or a reader: those are the races the tests are about.
 */
let chain: Promise<unknown> = Promise.resolve();
export function placeTurn(leagueId: string, userId: string, body: { token?: unknown; key?: unknown }) {
  // in this process: one at a time (a connection each would exhaust the pool); across processes: the advisory lock below
  const run = chain.then(() => placeTurnLocked(leagueId, userId, body));
  chain = run.catch(() => undefined);
  return run;
}

async function placeTurnLocked(leagueId: string, userId: string, body: { token?: unknown; key?: unknown }) {
  const c = await pool.connect();
  try {
    await c.query(`SELECT pg_advisory_lock(hashtext($1))`, [`turn:${leagueId}`]);
    try {
      return await placeBet(leagueId, userId, { ...body, turn: await onTurn(leagueId, userId) });
    } finally {
      await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`turn:${leagueId}`]);
    }
  } finally {
    c.release();
  }
}
