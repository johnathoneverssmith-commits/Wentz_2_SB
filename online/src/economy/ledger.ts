/**
 * The shared points wallet: `points_accounts` (a same-transaction cache of the ledger) and `points_ledger` (append-only,
 * one row per movement, unique idempotency key). Points only: nothing here has cash value, and there is no purchase,
 * redemption or transfer between participants.
 *
 * OWNERSHIP: written for betting, owned as the shared wallet. Fantasy earnings, event purchases and betting are CLIENTS of
 * this module; none of them may keep a second balance. Every function takes a client that is ALREADY inside the
 * transaction that should own the change (for betting and events: the league's row lock) and is idempotent on `key`.
 * Posted rows are never updated or deleted; a correction is a new row.
 */
import type pg from "pg";

import { ECONOMY_CONFIG, RECOVERY_ELIGIBLE } from "./config.js";

export class WalletRefusal extends Error {
  constructor(
    message: string,
    readonly code: "insufficient" | "no_account" | "ledger" | "unknown_reservation",
  ) {
    super(message);
  }
}

export interface Wallet {
  leagueId: string;
  userId: string;
}
export interface Balance {
  available: number;
  reserved: number;
  settledNet: number;
  /** points a correction clawed back that the wallet could not cover at the time; collected only from eligible grants (50%) or cancelled by a positive correction of the same reward, never forgotten */
  recoveryDue: number;
}

type Ref = [string, string];
type Kind = "grant" | "reserve" | "release" | "payout" | "forfeit" | "spend" | "refund_spend" | "correction";

export async function ensureAccount(c: pg.PoolClient, w: Wallet): Promise<Balance> {
  const made = await c.query(`INSERT INTO points_accounts (league_id, user_id, available, reserved) VALUES ($1, $2, 0, 0) ON CONFLICT DO NOTHING RETURNING 1`, [w.leagueId, w.userId]);
  if (made.rowCount) await post(c, w, { kind: "grant", availableDelta: ECONOMY_CONFIG.startingBalance, key: "grant:start", ref: ["grant", "start"] });
  return balanceOf(c, w);
}

/**
 * Takes the wallet row's lock (FOR UPDATE) and returns the balance read under it. Betting and event purchases both call this
 * FIRST, before any check that depends on the wallet or on the participant's open bets, so two of them cannot interleave.
 * Creates the account (with the starting grant) if there is none.
 */
export async function lockAccount(c: pg.PoolClient, w: Wallet): Promise<Balance> {
  await ensureAccount(c, w);
  const r = await c.query<{ available: string; reserved: string; settled_net: string; recovery_due: string }>(`SELECT available, reserved, settled_net, recovery_due FROM points_accounts WHERE league_id = $1 AND user_id = $2 FOR UPDATE`, [w.leagueId, w.userId]);
  const row = r.rows[0]!;
  return { available: Number(row.available), reserved: Number(row.reserved), settledNet: Number(row.settled_net), recoveryDue: Number(row.recovery_due) };
}

export async function balanceOf(c: pg.PoolClient, w: Wallet): Promise<Balance> {
  const r = await c.query<{ available: string; reserved: string; settled_net: string; recovery_due: string }>(`SELECT available, reserved, settled_net, recovery_due FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [w.leagueId, w.userId]);
  const row = r.rows[0];
  if (!row) throw new WalletRefusal("No points account.", "no_account");
  return { available: Number(row.available), reserved: Number(row.reserved), settledNet: Number(row.settled_net), recoveryDue: Number(row.recovery_due) };
}

interface Posting {
  kind: Kind;
  availableDelta?: number;
  reservedDelta?: number;
  netDelta?: number;
  /** signed change to the recorded shortfall (positive: a clawback the wallet could not cover; negative: repaid) */
  recoveryDelta?: number;
  key: string;
  ref?: Ref;
  meta?: unknown;
  visibleAt?: Date;
}

/** One ledger row and its balance change. A repeated key changes nothing and returns false. */
async function post(c: pg.PoolClient, w: Wallet, m: Posting): Promise<boolean> {
  // the account row is the lock that serialises every movement of one wallet, whoever the caller is
  const row = await c.query<{ available: string; reserved: string; recovery_due: string }>(`SELECT available, reserved, recovery_due FROM points_accounts WHERE league_id = $1 AND user_id = $2 FOR UPDATE`, [w.leagueId, w.userId]);
  const cur = row.rows[0];
  if (!cur) throw new WalletRefusal("No points account.", "no_account");
  const dup = await c.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = $3`, [w.leagueId, w.userId, m.key]);
  if (dup.rowCount) return false;
  const dA = m.availableDelta ?? 0;
  const dR = m.reservedDelta ?? 0;
  const a = Number(cur.available) + dA;
  const r = Number(cur.reserved) + dR;
  if (a < 0) throw new WalletRefusal("You don't have enough available points for that.", "insufficient");
  if (r < 0) throw new WalletRefusal("That would release more points than are reserved.", "ledger");
  const rec = Number(cur.recovery_due) + (m.recoveryDelta ?? 0);
  if (rec < 0) throw new WalletRefusal("That would repay more than is owed.", "ledger");
  await c.query(`UPDATE points_accounts SET available = $3, reserved = $4, settled_net = settled_net + $5, recovery_due = $6 WHERE league_id = $1 AND user_id = $2`, [w.leagueId, w.userId, a, r, m.netDelta ?? 0, rec]);
  await c.query(
    `INSERT INTO points_ledger (league_id, user_id, kind, available_delta, reserved_delta, available_after, reserved_after, idempotency_key, ref_kind, ref_id, meta, visible_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, COALESCE($12, now()))`,
    [w.leagueId, w.userId, m.kind, dA, dR, a, r, m.key, m.ref?.[0] ?? null, m.ref?.[1] ?? null, m.meta == null ? null : JSON.stringify(m.meta), m.visibleAt ?? null],
  );
  return true;
}

/**
 * Points earned elsewhere (fantasy, a prize, the seasonal allowance): available += amount. A grant in an ELIGIBLE category
 * (`block_allowance`, `fantasy_weekly`, `fantasy_placement`) first repays recovery: 50% of it, rounded down, capped at what is
 * still owed, oldest obligation first. Any other category lands whole. One ledger row, once per key.
 */
export async function grant(c: pg.PoolClient, w: Wallet, a: { amount: number; key: string; kind?: string; ref?: Ref; visibleAt?: Date }): Promise<boolean> {
  if (!Number.isInteger(a.amount) || a.amount < 0) throw new WalletRefusal("A grant is a whole, non-negative amount.", "ledger");
  const dup = await c.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = $3`, [w.leagueId, w.userId, a.key]);
  if (dup.rowCount) return false;
  const eligible = a.kind !== undefined && RECOVERY_ELIGIBLE.has(a.kind);
  let offset = 0;
  if (eligible) {
    const owed = (await balanceOf(c, w)).recoveryDue;
    offset = Math.min(Math.floor(a.amount * ECONOMY_CONFIG.recoveryRate), owed);
    if (offset > 0) await collectOldest(c, w, offset);
  }
  return post(c, w, { kind: "grant", availableDelta: a.amount - offset, recoveryDelta: -offset, netDelta: 0, key: a.key, ...(a.ref ? { ref: a.ref } : {}), meta: { as: a.kind ?? "grant", ...(eligible ? { gross: a.amount, collected: offset } : {}) }, ...(a.visibleAt ? { visibleAt: a.visibleAt } : {}) });
}

/** Reduces the attributed obligations by `amount`, oldest first (the account total moves in the same posting). */
async function collectOldest(c: pg.PoolClient, w: Wallet, amount: number): Promise<void> {
  const rows = await c.query<{ reward_key: string; owed: string }>(`SELECT reward_key, owed FROM points_recovery_items WHERE league_id = $1 AND user_id = $2 AND owed > 0 ORDER BY seq FOR UPDATE`, [w.leagueId, w.userId]);
  let left = amount;
  for (const r of rows.rows) {
    if (left <= 0) break;
    const take = Math.min(left, Number(r.owed));
    await c.query(`UPDATE points_recovery_items SET owed = owed - $4 WHERE league_id = $1 AND user_id = $2 AND reward_key = $3`, [w.leagueId, w.userId, r.reward_key, take]);
    left -= take;
  }
  if (left > 0) throw new WalletRefusal("Recovery is attributed to less than the account owes.", "ledger");
}

/** Holds `amount` against an open wager: available -= amount, reserved += amount. */
export const reserve = (c: pg.PoolClient, w: Wallet, a: { amount: number; key: string; ref?: Ref }) =>
  post(c, w, { kind: "reserve", availableDelta: -a.amount, reservedDelta: a.amount, key: a.key, ...(a.ref ? { ref: a.ref } : {}) });

async function reservation(c: pg.PoolClient, w: Wallet, key: string): Promise<number> {
  const r = await c.query<{ reserved_delta: string }>(`SELECT reserved_delta FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = $3 AND kind = 'reserve'`, [w.leagueId, w.userId, key]);
  if (!r.rows[0]) throw new WalletRefusal("No such reservation.", "unknown_reservation");
  return Number(r.rows[0].reserved_delta);
}

/** Full refund of an unsettled reservation. A reservation that was already settled or released is left alone (false). */
export async function release(c: pg.PoolClient, w: Wallet, key: string): Promise<boolean> {
  const amount = await reservation(c, w, key);
  const settled = await c.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = ANY($3)`, [w.leagueId, w.userId, [`${key}:settle`, `${key}:release`]]);
  if (settled.rowCount) return false;
  return post(c, w, { kind: "release", availableDelta: amount, reservedDelta: -amount, key: `${key}:release`, meta: { of: key } });
}

/**
 * Closes a reservation with its payout (0 = lost). Once per reservation: a repeat, or a settle after a release, does nothing.
 * `payout` is the total returned, stake included.
 */
export async function settle(c: pg.PoolClient, w: Wallet, key: string, payout: number): Promise<boolean> {
  const amount = await reservation(c, w, key);
  const released = await c.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = $3`, [w.leagueId, w.userId, `${key}:release`]);
  if (released.rowCount) return false;
  const lost = payout <= 0;
  // wager payouts (stake and profit) NEVER repay recovery_due
  return post(c, w, { kind: lost ? "forfeit" : "payout", availableDelta: payout, reservedDelta: -amount, netDelta: payout - amount, key: `${key}:settle`, meta: { of: key } });
}

/** A purchase (an event): available -= amount. */
export const spend = (c: pg.PoolClient, w: Wallet, a: { amount: number; key: string; ref?: Ref }) =>
  post(c, w, { kind: "spend", availableDelta: -a.amount, key: a.key, ...(a.ref ? { ref: a.ref } : {}) });

/** Gives back a spend that was never applied. Once per spend. */
export async function refundSpend(c: pg.PoolClient, w: Wallet, key: string): Promise<boolean> {
  const r = await c.query<{ available_delta: string }>(`SELECT available_delta FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = $3 AND kind = 'spend'`, [w.leagueId, w.userId, key]);
  if (!r.rows[0]) throw new WalletRefusal("No such spend.", "unknown_reservation");
  return post(c, w, { kind: "refund_spend", availableDelta: -Number(r.rows[0].available_delta), key: `${key}:refund`, meta: { of: key } });
}

/**
 * A signed adjustment after the fact (a corrected reward or result): a new row, once per key. `delta` is the full economic change
 * and the settled net always takes all of it. `rewardKey` names the reward being corrected (its logical id).
 *  - A debit takes what the wallet holds (never reserved stakes). What it cannot cover is NOT discarded: it is recorded as
 *    `recovery_due`, attributed to `rewardKey` (or "unattributed"), and on this row's meta as `owed`. Available never goes negative.
 *  - A credit first cancels the recovery attributed to the SAME `rewardKey`, at 100%; only the remainder is spendable. A credit
 *    with no matching obligation is spendable whole: an unrelated correction never collects general recovery.
 * The invariant after any sequence: available + reserved - recovery_due = grants + settled net - spends.
 */
export async function correct(c: pg.PoolClient, w: Wallet, a: { delta: number; key: string; rewardKey?: string; ref?: Ref; meta?: unknown }): Promise<boolean> {
  if (!Number.isInteger(a.delta)) throw new WalletRefusal("A correction is a whole number of points.", "ledger");
  const dup = await c.query(`SELECT 1 FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key = $3`, [w.leagueId, w.userId, a.key]);
  if (dup.rowCount) return false;
  const bal = await balanceOf(c, w);
  const item = a.rewardKey ? ((await c.query<{ owed: string }>(`SELECT owed FROM points_recovery_items WHERE league_id = $1 AND user_id = $2 AND reward_key = $3 FOR UPDATE`, [w.leagueId, w.userId, a.rewardKey])).rows[0]?.owed ?? "0") : "0";
  const credit = Math.max(0, a.delta);
  const cancelled = Math.min(Number(item), credit);
  const applied = a.delta >= 0 ? credit - cancelled : Math.max(a.delta, -bal.available);
  const owed = a.delta < 0 ? applied - a.delta : 0;
  if (cancelled > 0) await c.query(`UPDATE points_recovery_items SET owed = owed - $4 WHERE league_id = $1 AND user_id = $2 AND reward_key = $3`, [w.leagueId, w.userId, a.rewardKey, cancelled]);
  if (owed > 0) {
    await c.query(
      `INSERT INTO points_recovery_items (league_id, user_id, reward_key, owed) VALUES ($1,$2,$3,$4) ON CONFLICT (league_id, user_id, reward_key) DO UPDATE SET owed = points_recovery_items.owed + EXCLUDED.owed`,
      [w.leagueId, w.userId, a.rewardKey ?? "unattributed", owed],
    );
  }
  return post(c, w, { kind: "correction", availableDelta: applied, netDelta: a.delta, recoveryDelta: owed - cancelled, key: a.key, ...(a.ref ? { ref: a.ref } : {}), meta: { ...(a.meta as object | undefined), delta: a.delta, applied, owed, cancelled, ...(a.rewardKey ? { rewardKey: a.rewardKey } : {}) } });
}
