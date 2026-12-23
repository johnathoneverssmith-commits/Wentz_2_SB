import type pg from "pg";

import { futuresLockKey, lockKeyFor } from "./windows.js";

/** Marks one window closed. Takes the row's lock (creating the row if nobody has), which it holds until the transaction ends. */
export async function closeWindow(c: pg.PoolClient, leagueId: string, lockKey: string): Promise<void> {
  await c.query(
    `INSERT INTO betting_market_locks (league_id, lock_key, status) VALUES ($1,$2,'closed')
     ON CONFLICT (league_id, lock_key) DO UPDATE SET status = 'closed', locked_at = clock_timestamp()`,
    [leagueId, lockKey],
  );
  // the window's betting draft ends with the window (a turn nobody reached is simply not taken); same transaction, after the window row
  await c.query(`UPDATE betting_drafts SET status = 'complete', completed_at = COALESCE(completed_at, now()), completed_by = COALESCE(completed_by, 'checkpoint'), version = version + (status = 'open')::int WHERE league_id = $1 AND window_key = $2`, [leagueId, lockKey]);
}

/**
 * Called by `withLeague` inside the advancement's own transaction, under the league row lock, BEFORE the block is simulated and
 * before anything is committed: the block's market window (and, for the season's first block, the futures window) closes
 * atomically with the advancement. It reads nothing about the simulation, and it writes only betting's own rows, so the
 * league document (what background preparation looks at) is untouched.
 *
 * A placement that holds a window FOR SHARE makes this wait for it (it is a short transaction, and no simulation has started);
 * one that arrives after finds the window 'closed', or locked by this transaction, and is refused with nothing debited.
 */
export async function closeMarketsForJobs(c: pg.PoolClient, leagueId: string, season: number, jobs: readonly { kind: string; phase?: string; from?: number }[]): Promise<void> {
  for (const j of jobs) {
    if (j.kind !== "block" || j.phase !== "REG" || j.from == null) continue;
    await closeWindow(c, leagueId, lockKeyFor(season, j.from));
    if (j.from === 1) await closeWindow(c, leagueId, futuresLockKey(season));
  }
}
