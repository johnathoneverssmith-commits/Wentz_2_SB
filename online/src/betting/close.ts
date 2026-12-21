import type pg from "pg";

import { futuresLockKey } from "./windows.js";

/**
 * Called by `withLeague` inside the advancement's own transaction, under the row lock, BEFORE the block is simulated and
 * before anything is committed: the block's markets (and, for the season's first block, the futures) close atomically with
 * the advancement. It reads nothing about the simulation. A bet that was accepted earlier is already committed; one that
 * arrives later finds the lock row (and the advanced stage) and is refused with nothing debited.
 */
export async function closeMarketsForJobs(c: pg.PoolClient, leagueId: string, season: number, jobs: readonly { kind: string; phase?: string; from?: number }[]): Promise<void> {
  for (const j of jobs) {
    if (j.kind !== "block" || j.phase !== "REG" || j.from == null) continue;
    await c.query(`INSERT INTO betting_market_locks (league_id, lock_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [leagueId, `${season}:reg:w${j.from}`]);
    if (j.from === 1) await c.query(`INSERT INTO betting_market_locks (league_id, lock_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [leagueId, futuresLockKey(season)]);
  }
}

