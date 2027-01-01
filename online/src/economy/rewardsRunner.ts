/**
 * The fantasy payout step: reads every fantasy league's outbox into the wallet (`fantasyRewards.ts`).
 *
 * OFF. `rewardsEnabled()` needs both `REWARDS_APPROVED` (false) and FANTASY_REWARDS_ENABLED=1; without them no timer is started and a
 * pass reads and writes nothing.
 *
 * Every step is idempotent (keys in the wallet, a cursor that only moves forward), so a restart, an overlap or a second server
 * changes no balance. A league that fails is logged and tried again on the next pass; it never stops the others.
 */
import type pg from "pg";

import { pool } from "../db.js";
import { advanceCursor, getCursor, leaguesWithUnread, readEvents } from "../fantasy/facts.js";
import { CONSUMER, consumeLeague, recordFloor, rewardsEnabled, type FantasySource } from "./fantasyRewards.js";

const source: FantasySource = { readEvents, getCursor, advanceCursor, leaguesWithUnread };

export interface RewardsPass {
  skipped?: "disabled";
  leagues: number;
  postings: number;
  failed: string[];
}

/** `only` limits a pass to those leagues. The server never passes it; tests do, because every suite shares one database. */
export async function runRewardsPass(db: pg.Pool = pool, from: FantasySource = source, only?: readonly string[]): Promise<RewardsPass> {
  if (!rewardsEnabled()) return { skipped: "disabled", leagues: 0, postings: 0, failed: [] };
  // every fantasy league gets its first reward season as soon as it is seen, not at its first event (which may be seasons later)
  const unmarked = await db.query<{ league_id: string }>(
    `SELECT f.league_id FROM fantasy_leagues f WHERE NOT EXISTS (SELECT 1 FROM reward_floors r WHERE r.league_id = f.league_id AND r.consumer = $1)
        AND EXISTS (SELECT 1 FROM league_state s WHERE s.league_id = f.league_id) AND ($2::text[] IS NULL OR f.league_id = ANY($2))`,
    [CONSUMER, only ?? null],
  );
  for (const { league_id } of unmarked.rows) await recordFloor(db, league_id);
  const out: RewardsPass = { leagues: 0, postings: 0, failed: [] };
  for (const { leagueId } of await from.leaguesWithUnread(CONSUMER)) {
    if (only && !only.includes(leagueId)) continue;
    try {
      out.postings += (await consumeLeague(db, from, leagueId)).postings;
      out.leagues++;
    } catch (err) {
      out.failed.push(leagueId);
      // eslint-disable-next-line no-console
      console.error(`league ${leagueId}: fantasy rewards could not be paid (tried again on the next pass)`, err instanceof Error ? err.message : err);
    }
  }
  return out;
}

/** Starts the minute pass, only on a server with rewards on. Returns the way to stop it. */
export function startRewardsRunner(everyMs = 60_000): () => void {
  if (!rewardsEnabled()) return () => {};
  let running = false;
  const pass = () => {
    if (running) return;
    running = true;
    runRewardsPass()
      .catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.error("fantasy rewards pass failed; retrying next minute", err instanceof Error ? err.message : err);
      })
      .finally(() => {
        running = false;
      });
  };
  pass(); // at once, so the first reward season is recorded as soon as rewards are on
  const timer = setInterval(pass, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
