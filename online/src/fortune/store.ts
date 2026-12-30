/**
 * The fortune shop's storage side as the league transaction sees it: the switches, the purchases it rolls with, marking them
 * used, and giving back the points of those it did not use. Kept free of imports from `db.ts` and the services, because `db.ts` imports this. The rules are
 * `ui-source/src/state/fortune.ts`; buying is `service.ts`.
 *
 * Purchases live in their own table, never in the league document: buying moves no version, notifies nobody and shows nobody
 * anything. They reach the document only as part of the roll, which the result redaction hides until it is revealed.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";

import type { LeagueState } from "@/domain";
import { setFortuneProvider, type FortunePurchase } from "@/state/fortune.ts";
import { checkpointRevealedFor, checkpointRolled, eventFrequencyOf } from "@/state/randomEvents.ts";
import { revealedWeek } from "@/state/reveal.ts";

import * as wallet from "../economy/ledger.js";

/** The server's switch. Off unless set to "1". */
export const fortuneEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.FORTUNE_SHOP_ENABLED === "1";

type Db = Pick<pg.Pool, "query">;

/** A block is being played, or a press is waiting to be finished (`stepRunner.ts`): nothing the roll reads may change. */
export async function gamesBeingPlayed(db: Db, leagueId: string): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM block_runs WHERE league_id = $1 AND (sealed_until > now() OR (press IS NOT NULL AND press_at > now() - interval '1 hour'))`, [leagueId]);
  return !!r.rowCount;
}

/** The league's own switch: off unless its commissioner turned it on. */
export async function fortuneSwitch(db: Db, leagueId: string): Promise<boolean> {
  return (await db.query<{ fortune: boolean }>(`SELECT fortune FROM league_side_games WHERE league_id = $1`, [leagueId])).rows[0]?.fortune === true;
}

/** The ledger key of a purchase's spend: its refund is found by it. */
export const spendKey = (id: string): string => `fortune:${id}`;

/**
 * Gives back what is owed, in the caller's transaction. It asks neither switch: points spent while the shop was on come back
 * even after it is turned off. Owed: a purchase whose roll has gone by without it, one the roll did not use (only once the
 * buyer has seen that roll, so the refund says nothing early), and with `shopClosed` (or random events Off), every purchase still open.
 */
export async function refundDue(c: pg.PoolClient, leagueId: string, state: LeagueState, shopClosed = false): Promise<void> {
  const rows = (
    await c.query<{ id: string; user_id: string; season: number; win: FortunePurchase["window"]; status: "open" | "superseded"; gm_id: string | null }>(
      `SELECT p.id, p.user_id, p.season, p.win, p.status, f.gm_id FROM fortune_purchases p
         LEFT JOIN franchises f ON f.league_id = p.league_id AND f.user_id = p.user_id
        WHERE p.league_id = $1 AND p.status IN ('open', 'superseded') ORDER BY p.user_id, p.seq`,
      [leagueId],
    )
  ).rows;
  const closed = shopClosed || eventFrequencyOf(state) === "off";
  for (const p of rows) {
    const seen = (gm: string) => checkpointRevealedFor(state, gm, p.season, p.win, (phase) => revealedWeek(state, gm, phase));
    const due =
      p.status === "open"
        ? closed || p.season < state.season || checkpointRolled(state, p.season, p.win)
        : // a buyer who has left the league has nothing to be told early
          p.gm_id === null || seen(p.gm_id);
    if (!due) continue;
    const took = await c.query(`UPDATE fortune_purchases SET status = 'refunded' WHERE id = $1 AND status = $2`, [p.id, p.status]);
    if (took.rowCount) await wallet.refundSpend(c, { leagueId, userId: p.user_id }, spendKey(p.id));
  }
}

export interface Loaded {
  season: number;
  purchases: FortunePurchase[];
}

const als = new AsyncLocalStorage<Loaded | null>();
setFortuneProvider((season) => {
  const l = als.getStore();
  return l && l.season === season ? l.purchases : null;
});

/** What a league transaction rolls with: null where the server or the league has the shop off. Call under the league row lock. */
export async function loadFortune(c: pg.PoolClient, leagueId: string, season: number): Promise<Loaded | null> {
  if (!fortuneEnabled() || !(await fortuneSwitch(c, leagueId))) return null;
  const r = await c.query<{ id: string; win: FortunePurchase["window"]; kind: FortunePurchase["kind"]; buyer_team: string; target_team: string; price: number; seq: string }>(
    `SELECT id, win, kind, buyer_team, target_team, price, seq FROM fortune_purchases WHERE league_id = $1 AND season = $2 AND status = 'open' ORDER BY seq`,
    [leagueId, season],
  );
  return { season, purchases: r.rows.map((x) => ({ id: x.id, window: x.win, kind: x.kind, buyer: x.buyer_team, target: x.target_team, price: x.price, seq: Number(x.seq) })) };
}

export const withFortune = <T>(loaded: Loaded | null, fn: () => T): T => als.run(loaded, fn);

/** In the transaction that commits a roll: the purchases it used, and those it did not, stop being open. */
export async function markRolled(c: pg.PoolClient, leagueId: string, loaded: Loaded | null, state: LeagueState): Promise<void> {
  if (!loaded || loaded.purchases.length === 0) return;
  for (const window of ["preseason", "deadline"] as const) {
    const teams = state.randomEvents?.fortune?.[`${loaded.season}|${window}`];
    if (!teams) continue;
    const used = Object.values(teams).flatMap((t) => t.applied.map((a) => a.id));
    const unused = Object.values(teams).flatMap((t) => t.superseded);
    for (const [status, ids] of [["applied", used], ["superseded", unused]] as const) {
      if (ids.length) await c.query(`UPDATE fortune_purchases SET status = $3 WHERE league_id = $1 AND id = ANY($2::text[]) AND status = 'open'`, [leagueId, ids, status]);
    }
  }
}
