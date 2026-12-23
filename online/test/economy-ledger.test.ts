import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pool } from "../src/db.js";
import { createOnlineLeague } from "../src/leagues.js";
import { ECONOMY_CONFIG } from "../src/economy/config.js";
import * as wallet from "../src/economy/ledger.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/** The shared points wallet on its own, on a real PostgreSQL: every function, idempotency, floors, and concurrency. */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const user = `eco_${stamp}`;
let leagueId = "";
const W = () => ({ leagueId, userId: user });

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [user]);
  leagueId = (await createOnlineLeague(user, { name: "Wallet Test", humanSlots: 2 })).leagueId;
});
afterAll(async () => {
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    await pool.query(`DELETE FROM users WHERE id = $1`, [user]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const tx = async <T>(fn: (c: import("pg").PoolClient) => Promise<T>): Promise<T> => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
};
const maybe = (name: string, fn: () => Promise<void>) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  });
const sums = async () => {
  const r = await pool.query(`SELECT COALESCE(SUM(available_delta),0) a, COALESCE(SUM(reserved_delta),0) r FROM points_ledger WHERE league_id=$1 AND user_id=$2`, [leagueId, user]);
  return { available: Number(r.rows[0].a), reserved: Number(r.rows[0].r) };
};

describe("the shared points wallet", () => {
  maybe("grants the configured starting balance exactly once, however often it is asked", async () => {
    const [a, b] = await Promise.all([tx((c) => wallet.ensureAccount(c, W())), tx((c) => wallet.ensureAccount(c, W()))]);
    expect(a.available).toBe(ECONOMY_CONFIG.startingBalance);
    expect(b.available).toBe(ECONOMY_CONFIG.startingBalance);
    expect((await pool.query(`SELECT 1 FROM points_ledger WHERE league_id=$1 AND user_id=$2 AND kind='grant'`, [leagueId, user])).rowCount).toBe(1);
  });
  maybe("grant, reserve, settle and release are idempotent and cannot be applied twice or both", async () => {
    await tx(async (c) => {
      expect(await wallet.grant(c, W(), { amount: 50, key: "g1", kind: "fantasy" })).toBe(true);
      expect(await wallet.grant(c, W(), { amount: 50, key: "g1" })).toBe(false);
      expect(await wallet.reserve(c, W(), { amount: 100, key: "r1" })).toBe(true);
      expect(await wallet.reserve(c, W(), { amount: 100, key: "r1" })).toBe(false);
      expect(await wallet.settle(c, W(), "r1", 250)).toBe(true);
      expect(await wallet.settle(c, W(), "r1", 250)).toBe(false);
      expect(await wallet.release(c, W(), "r1")).toBe(false); // already settled
      expect(await wallet.reserve(c, W(), { amount: 40, key: "r2" })).toBe(true);
      expect(await wallet.settle(c, W(), "r2", 0)).toBe(true); // lost
      expect(await wallet.reserve(c, W(), { amount: 30, key: "r3" })).toBe(true);
      expect(await wallet.release(c, W(), "r3")).toBe(true);
      expect(await wallet.settle(c, W(), "r3", 90)).toBe(false); // already released
    });
    const b = await tx((c) => wallet.balanceOf(c, W()));
    expect(b).toEqual({ available: ECONOMY_CONFIG.startingBalance + 50 + 150 - 40, reserved: 0, settledNet: 150 - 40, recoveryDue: 0 });
  });
  maybe("spend and refundSpend: once each, and a spend cannot overdraw", async () => {
    await tx(async (c) => {
      expect(await wallet.spend(c, W(), { amount: 20, key: "s1", ref: ["event", "x"] })).toBe(true);
      expect(await wallet.refundSpend(c, W(), "s1")).toBe(true);
      expect(await wallet.refundSpend(c, W(), "s1")).toBe(false);
    });
    await expect(tx((c) => wallet.spend(c, W(), { amount: 10_000_000, key: "s2" }))).rejects.toThrow(/enough available points/);
  });
  maybe("a debit larger than the wallet takes what is there and RECORDS the rest; a repeat of the key does nothing", async () => {
    const before = await tx((c) => wallet.balanceOf(c, W()));
    await tx(async (c) => {
      expect(await wallet.correct(c, W(), { delta: -10_000_000, key: "c1" })).toBe(true);
      expect(await wallet.correct(c, W(), { delta: -10_000_000, key: "c1" })).toBe(false);
    });
    const after = await tx((c) => wallet.balanceOf(c, W()));
    expect(before.available).toBeGreaterThan(0);
    expect(after.available).toBe(0);
    expect(after.recoveryDue).toBe(10_000_000 - before.available);
    expect(after.settledNet).toBe(before.settledNet - 10_000_000); // the settled net takes the whole correction
    const row = (await pool.query(`SELECT meta FROM points_ledger WHERE league_id=$1 AND user_id=$2 AND idempotency_key='c1'`, [leagueId, user])).rows[0];
    expect(row.meta).toMatchObject({ delta: -10_000_000, applied: -before.available, owed: 10_000_000 - before.available, cancelled: 0 });
  });
  /* ---- recovery (owner-approved policy; structure only, collection happens only on eligible grants) ---- */
  let seq = 0;
  /** a clean wallet of its own: the starting balance, nothing else */
  const fresh = async () => {
    const id = `rec_${stamp}_${++seq}`;
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [id]);
    const w = { leagueId, userId: id };
    await tx((c) => wallet.ensureAccount(c, w));
    return w;
  };
  const bal = (w: { leagueId: string; userId: string }) => tx((c) => wallet.balanceOf(c, w));
  const items = async (w: { leagueId: string; userId: string }): Promise<Record<string, number>> =>
    Object.fromEntries((await pool.query(`SELECT reward_key, owed FROM points_recovery_items WHERE league_id=$1 AND user_id=$2 ORDER BY seq`, [w.leagueId, w.userId])).rows.map((r) => [r.reward_key, Number(r.owed)]));
  /** debits the whole wallet then `owe` more, attributed to `reward` */
  const owe = async (w: { leagueId: string; userId: string }, owed: number, reward: string) => {
    const b = await bal(w);
    await tx((c) => wallet.correct(c, w, { delta: -(b.available + owed), key: `owe-${reward}-${owed}`, rewardKey: reward }));
  };

  maybe("wager payouts (stake and profit) never repay recovery_due", async () => {
    const w = await fresh();
    await owe(w, 70, "r-a");
    await tx(async (c) => {
      await wallet.grant(c, w, { amount: 400, key: "g-plain" }); // not an eligible category
      await wallet.reserve(c, w, { amount: 400, key: "bet:p1" });
    });
    await tx((c) => wallet.settle(c, w, "bet:p1", 800));
    const b = await bal(w);
    expect(b).toMatchObject({ available: 800, recoveryDue: 70 });
    expect(await items(w)).toEqual({ "r-a": 70 });
    const row = (await pool.query(`SELECT meta FROM points_ledger WHERE league_id=$1 AND user_id=$2 AND idempotency_key='bet:p1:settle'`, [w.leagueId, w.userId])).rows[0];
    expect(row.meta.repaidShortfall).toBeUndefined();
  });

  maybe("only eligible grants collect: 50% rounded down, capped at what is owed, oldest first; nothing else does", async () => {
    const w = await fresh();
    await owe(w, 70, "r-old");
    await owe(w, 40, "r-new");
    expect((await bal(w)).recoveryDue).toBe(110);
    await tx((c) => wallet.grant(c, w, { amount: 60, key: "al-1", kind: "block_allowance" })); // 30 collected
    expect(await bal(w)).toMatchObject({ available: 30, recoveryDue: 80 });
    await tx((c) => wallet.grant(c, w, { amount: 25, key: "wk-1", kind: "fantasy_weekly" })); // floor(12.5) = 12
    await tx((c) => wallet.grant(c, w, { amount: 5, key: "wk-2", kind: "fantasy_weekly" })); // floor(2.5) = 2
    expect(await bal(w)).toMatchObject({ available: 30 + 13 + 3, recoveryDue: 66 });
    expect(await items(w)).toEqual({ "r-old": 70 - 30 - 12 - 2, "r-new": 40 }); // the oldest obligation first
    // none of these collect
    const before = await bal(w);
    await tx((c) => wallet.grant(c, w, { amount: 100, key: "relief-1", kind: "relief" }));
    await tx(async (c) => {
      await wallet.spend(c, w, { amount: 100, key: "sp-1" });
      await wallet.refundSpend(c, w, "sp-1"); // an event refund
      await wallet.reserve(c, w, { amount: 50, key: "bet:rl" });
      await wallet.release(c, w, "bet:rl"); // a released reservation
      await wallet.correct(c, w, { delta: 40, key: "unrelated-credit", rewardKey: "some-other-reward" }); // an unrelated positive correction
    });
    expect(await bal(w)).toMatchObject({ available: before.available + 100 + 40, recoveryDue: before.recoveryDue });
    // the last collection is capped at what remains
    await owe(w, 0 + 1, "tiny"); // owes 1 more on top of the 66 left
    const pre = await bal(w);
    const take = Math.min(500, pre.recoveryDue);
    await tx((c) => wallet.grant(c, w, { amount: 1000, key: "al-big", kind: "block_allowance" }));
    expect(await bal(w)).toMatchObject({ recoveryDue: pre.recoveryDue - take, available: pre.available + 1000 - take });
  });

  maybe("a positive correction of the SAME reward cancels its recovery at 100%; only the remainder is spendable", async () => {
    const w = await fresh();
    await owe(w, 60, "reward-1");
    await owe(w, 30, "reward-2");
    const b0 = await bal(w);
    expect(b0).toMatchObject({ available: 0, recoveryDue: 90 });
    await tx((c) => wallet.correct(c, w, { delta: 50, key: "fix-1a", rewardKey: "reward-1" }));
    expect(await bal(w)).toMatchObject({ available: 0, recoveryDue: 40 });
    await tx((c) => wallet.correct(c, w, { delta: 25, key: "fix-1b", rewardKey: "reward-1" })); // 10 owed here, 15 spendable
    expect(await bal(w)).toMatchObject({ available: 15, recoveryDue: 30 });
    expect(await items(w)).toEqual({ "reward-1": 0, "reward-2": 30 });
    // a different reward's credit cannot touch reward-2's obligation
    await tx((c) => wallet.correct(c, w, { delta: 10, key: "fix-3", rewardKey: "reward-3" }));
    expect(await bal(w)).toMatchObject({ available: 25, recoveryDue: 30 });
  });

  maybe("duplicates change nothing; reserved stakes are never debited to collect; conservation holds throughout", async () => {
    const w = await fresh();
    await tx(async (c) => {
      await wallet.reserve(c, w, { amount: 200, key: "bet:keep" });
    });
    const before = await bal(w); // available 400, reserved 200
    await tx(async (c) => {
      expect(await wallet.correct(c, w, { delta: -700, key: "dup-c", rewardKey: "rw" })).toBe(true);
      expect(await wallet.correct(c, w, { delta: -700, key: "dup-c", rewardKey: "rw" })).toBe(false);
    });
    const after = await bal(w);
    expect(after).toMatchObject({ available: 0, reserved: before.reserved, recoveryDue: 300 }); // the stake was left alone
    await tx((c) => wallet.grant(c, w, { amount: 100, key: "al-dup", kind: "block_allowance" }));
    await tx((c) => wallet.grant(c, w, { amount: 100, key: "al-dup", kind: "block_allowance" })); // the same key again
    expect(await bal(w)).toMatchObject({ available: 50, recoveryDue: 250 });
    await expect(tx((c) => wallet.correct(c, w, { delta: 1.5, key: "frac" }))).rejects.toThrow(/whole number/);
    const fin = await bal(w);
    const led = (await pool.query(`SELECT COALESCE(SUM(available_delta),0) a, COALESCE(SUM(reserved_delta),0) r FROM points_ledger WHERE league_id=$1 AND user_id=$2`, [w.leagueId, w.userId])).rows[0];
    expect({ available: Number(led.a), reserved: Number(led.r) }).toEqual({ available: fin.available, reserved: fin.reserved });
    const sum = Object.values(await items(w)).reduce((n, x) => n + x, 0);
    expect(sum).toBe(fin.recoveryDue); // the attributed obligations always add up to the account's
    // available + reserved - recovery = starting grant + grants + settled net - spends
    expect(fin.available + fin.reserved - fin.recoveryDue).toBe(ECONOMY_CONFIG.startingBalance + 100 + fin.settledNet); // + the one allowance grant
  });
  maybe("the ledger always sums to the account, and posted rows are append-only by key", async () => {
    const b = await tx((c) => wallet.balanceOf(c, W()));
    expect(await sums()).toEqual({ available: b.available, reserved: b.reserved });
    await expect(pool.query(`INSERT INTO points_ledger (league_id,user_id,kind,available_delta,reserved_delta,available_after,reserved_after,idempotency_key) VALUES ($1,$2,'grant',1,0,1,0,'g1')`, [leagueId, user])).rejects.toThrow(/duplicate key/);
  });
  maybe("concurrent reservations on one wallet never overspend: the account row serialises them", async () => {
    await tx((c) => wallet.grant(c, W(), { amount: 500, key: "top-up" }));
    const start = await tx((c) => wallet.balanceOf(c, W()));
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => tx((c) => wallet.reserve(c, W(), { amount: 100, key: `cc-${i}` }))));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    expect(ok).toBe(Math.floor(start.available / 100));
    const end = await tx((c) => wallet.balanceOf(c, W()));
    expect(end.available).toBe(start.available - ok * 100);
    expect(end.available).toBeGreaterThanOrEqual(0);
    expect(await sums()).toEqual({ available: end.available, reserved: end.reserved });
  });
});
