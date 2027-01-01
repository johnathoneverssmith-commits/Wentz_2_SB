import type pg from "pg";

import { bettingOnFor } from "../sideGames.js";
import { talentScaleOf } from "@/state/talentImpact.ts";
import type { LeagueConfig } from "@/domain";
import { marketsFor, type MarketKind } from "./config.js";
import { futuresLockKey, lockKeyFor } from "./windows.js";

/** The mark on a season that was played without betting: it starts at the next preseason, never part-way through. */
export const missedSeasonKey = (season: number): string => `nobet:${season}`;

/** Whether this league's current season started without betting. */
export async function missedThisSeason(db: Pick<pg.Pool, "query">, leagueId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM betting_market_locks l JOIN league_state s ON s.league_id = l.league_id WHERE l.league_id = $1 AND l.lock_key = 'nobet:' || s.season`,
    [leagueId],
  );
  return !!r.rowCount;
}

/**
 * A block is being played (`stepRunner.ts`): the transaction that closed its markets was rolled back so the league is not locked
 * meanwhile, so nothing may be quoted, placed or passed until the block is committed or given up.
 */
export async function blockBeingPlayed(db: Pick<pg.Pool, "query">, leagueId: string): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM block_runs WHERE league_id = $1 AND (sealed_until > now() OR (press IS NOT NULL AND press_at > now() - interval '1 hour'))`, [leagueId]);
  return !!r.rowCount;
}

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

/** The markets this league is offered (`marketsFor`), from its saved talent setting. */
export async function leagueMarkets(c: pg.PoolClient | pg.Pool, leagueId: string): Promise<ReadonlySet<MarketKind>> {
  const r = await c.query<{ config: LeagueConfig | null }>(`SELECT state->'config' AS config FROM league_state WHERE league_id = $1`, [leagueId]);
  return marketsFor(talentScaleOf(r.rows[0]?.config ?? {}));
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
    // betting could not have been played on this block, and this season has never had a draft: it has missed the season.
    // (A server switch turned off part-way through a season that has drafts leaves no mark, so turning it back on resumes it.)
    if (!((await bettingOnFor(c, leagueId)) && (await leagueMarkets(c, leagueId)).size > 0)) {
      await c.query(
        `INSERT INTO betting_market_locks (league_id, lock_key, status)
         SELECT $1, $2, 'closed' WHERE NOT EXISTS (SELECT 1 FROM betting_drafts WHERE league_id = $1 AND season = $3)
         ON CONFLICT DO NOTHING`,
        [leagueId, missedSeasonKey(season), season],
      );
    }
    await closeWindow(c, leagueId, lockKeyFor(season, j.from));
    if (j.from === 1) await closeWindow(c, leagueId, futuresLockKey(season));
  }
}
