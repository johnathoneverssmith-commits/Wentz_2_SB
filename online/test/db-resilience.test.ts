import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { pool, setRequestBudgetForTest, withLeague } from "../src/db.js";
import { dropFixture, makeFixture, readRow, type Fixture } from "./helpers/prepare-fixture.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/** What the database does for a league when the server cannot: a transaction gone silent, and a pool with a mistyped size. */
describe("the pool's size", () => {
  it("is the default when the setting is not a whole number above zero", async () => {
    try {
      for (const [raw, max] of [["lots", 8], ["", 8], ["0", 8], ["-3", 8], ["2.5", 8], ["5", 5]] as const) {
        vi.resetModules();
        vi.stubEnv("DB_POOL_MAX", raw);
        const db = await import("../src/db.js");
        expect(db.pool.options.max, JSON.stringify(raw)).toBe(max);
        await db.pool.end();
      }
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }, 60_000);
});

describe("a league transaction that goes silent", () => {
  let f: Fixture | null = null;
  beforeAll(async () => {
    const attempt = await prepareDatabase(pool);
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    f = await makeFixture(pool, "dbres");
  }, 90_000);
  afterAll(async () => {
    setRequestBudgetForTest(null);
    if (f) await dropFixture(pool, f);
    await pool.end();
  });

  it("may be silent for its whole budget and 30 s more, and no other use of the connection inherits that", async (ctx) => {
    if (!f) return ctx.skip();
    const show = "SELECT setting::int AS ms FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'";
    setRequestBudgetForTest(60_000);
    let inside = 0;
    let pid = 0;
    await withLeague(f.leagueId, async ({ state }, client) => {
      inside = (await client.query<{ ms: number }>(show)).rows[0]!.ms;
      pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      return { result: null, state, unchanged: true };
    });
    // longer than any simulation this request is allowed, so a slow block is never cut off by it
    expect(inside).toBeGreaterThan(60_000 + 25_000);
    expect(inside).toBeLessThanOrEqual(90_000);
    const outside = (await pool.query<{ ms: number; pid: number }>(`SELECT setting::int AS ms, pg_backend_pid() AS pid FROM pg_settings WHERE name = 'idle_in_transaction_session_timeout'`)).rows[0]!;
    expect(outside).toEqual({ ms: 0, pid });
  });

  it("is ended by the database: nothing saved and said so, the lock free, the server alive", async (ctx) => {
    if (!f) return ctx.skip();
    setRequestBudgetForTest(60_000);
    const before = await readRow(pool, f.leagueId);
    const silent = withLeague(f.leagueId, async ({ state }, client) => {
      await client.query("SET LOCAL idle_in_transaction_session_timeout = 150"); // the real wait, shortened
      await new Promise((r) => setTimeout(r, 700));
      state.week = 17;
      return { result: null, state };
    });
    await expect(silent).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/not saved/) });
    expect((await readRow(pool, f.leagueId)).version).toBe(before.version);
    await withLeague(f.leagueId, async ({ state }) => ({ result: null, state })); // the row is free at once
    expect(Number((await readRow(pool, f.leagueId)).version)).toBe(Number(before.version) + 1);
  });
});
