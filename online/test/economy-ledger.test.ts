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
    expect(row.meta).toMatchObject({ delta: -10_000_000, applied: -before.available, owed: 10_000_000 - before.available, recovered: 0 });
  });
  maybe("a later credit correction and later winnings repay the recorded shortfall first, and nothing is created or lost", async () => {
    const start = await tx((c) => wallet.balanceOf(c, W()));
    expect(start.recoveryDue).toBeGreaterThan(0);
    const owed = start.recoveryDue;
    await tx((c) => wallet.correct(c, W(), { delta: 100, key: "c2" })); // a credit pays the debt, not the wallet
    const mid = await tx((c) => wallet.balanceOf(c, W()));
    expect(mid).toMatchObject({ available: start.available, recoveryDue: owed - 100 });
    await tx(async (c) => {
      await wallet.grant(c, W(), { amount: 400, key: "g-win" });
      await wallet.reserve(c, W(), { amount: 400, key: "bet:r1" });
    });
    await tx((c) => wallet.settle(c, W(), "bet:r1", 800)); // a 400 profit on a 400 stake
    const end = await tx((c) => wallet.balanceOf(c, W()));
    const repaid = Math.min(owed - 100, 800);
    expect(end.recoveryDue).toBe(owed - 100 - repaid);
    expect(end.available).toBe(mid.available + 800 - repaid);
    const row = (await pool.query(`SELECT meta FROM points_ledger WHERE league_id=$1 AND user_id=$2 AND idempotency_key='bet:r1:settle'`, [leagueId, user])).rows[0];
    expect(row.meta.repaidShortfall).toBe(repaid);
  });
  maybe("a credit with nothing owed lands in available whole", async () => {
    await tx(async (c) => {
      const b = await wallet.balanceOf(c, W());
      if (b.recoveryDue > 0) await wallet.correct(c, W(), { delta: b.recoveryDue, key: "clear-debt" });
    });
    const b0 = await tx((c) => wallet.balanceOf(c, W()));
    expect(b0.recoveryDue).toBe(0);
    await tx((c) => wallet.correct(c, W(), { delta: 25, key: "c3" }));
    expect((await tx((c) => wallet.balanceOf(c, W()))).available).toBe(b0.available + 25);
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
