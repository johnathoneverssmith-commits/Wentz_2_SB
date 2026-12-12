import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";

import { assertLocalDatabaseUrl, createIsolatedDatabases, sameServerUrl } from "./helpers/isolated-database.js";
import { databaseRequired, prepareDatabase } from "./requireDatabase.js";

/**
 * The disposable-database helper behind `two-account-http.test.ts`: it never targets a server that is not on this
 * machine, never drops a database it did not create, and reports sessions still open when it drops.
 * The URL rules need no database; the rest needs a server where `CREATE DATABASE` is allowed (CI's PostgreSQL 16;
 * not PGlite). Fails in CI without one; skipped elsewhere, and the test name says so.
 */
describe("which servers an isolated database may be created on", () => {
  it("accepts only a server on this machine", () => {
    expect(assertLocalDatabaseUrl("postgres://postgres:postgres@localhost:5432/postgres").hostname).toBe("localhost");
    expect(assertLocalDatabaseUrl("postgres://u@127.0.0.1:5544/x").hostname).toBe("127.0.0.1");
    expect(assertLocalDatabaseUrl("postgresql://u@[::1]:5432/x").hostname).toBe("[::1]");
  });
  it("refuses a remote or managed server, a missing URL, a non-postgres URL, and production", () => {
    for (const bad of [
      "postgres://u:p@dpg-abc123.oregon-postgres.render.com/db",
      "postgres://u:p@ep-cool-123.us-east-2.aws.neon.tech/db",
      "postgres://u@db.internal.example.com:5432/db",
      "postgres://u@localhost.evil.example.com/db",
      "mysql://u@localhost/db",
      "not a url",
      "",
    ]) {
      expect(() => assertLocalDatabaseUrl(bad), bad).toThrow(/isolated database/);
    }
    expect(() => assertLocalDatabaseUrl(undefined)).toThrow(/no DATABASE_URL/);
    expect(() => assertLocalDatabaseUrl("postgres://u@localhost/db", { NODE_ENV: "production" })).toThrow(/production/);
  });
  it("builds the URL of another database on the same server and keeps the credentials", () => {
    expect(sameServerUrl("postgres://u:p@localhost:5432/postgres?sslmode=disable", "wentz_it_x")).toBe("postgres://u:p@localhost:5432/wentz_it_x?sslmode=disable");
  });
});

const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;

describe("creating and dropping isolated databases", () => {
  let admin: pg.Client | null = null;
  let guard: pg.Pool | null = null;
  const keep = `wentz_it_keep_${process.pid}_${Date.now().toString(36)}`;
  let keepCreated = false;

  beforeAll(async () => {
    if (!url) {
      if (databaseRequired()) throw new Error("isolated-database needs a database (DATABASE_URL), and this run requires one");
      return;
    }
    guard = new pg.Pool({ connectionString: url, max: 1 });
    const attempt = await prepareDatabase(guard);
    if (!attempt.reachable) throw new Error(`isolated-database: the database could not be reached: ${attempt.failure}`);
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${keep}"`); // a database that was there before the helper ran
    keepCreated = true;
  });

  afterAll(async () => {
    if (admin && keepCreated) await admin.query(`DROP DATABASE IF EXISTS "${keep}" WITH (FORCE)`).catch(() => {});
    await admin?.end().catch(() => {});
    await guard?.end().catch(() => {});
  });

  const dbExists = async (name: string) => (await admin!.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [name])).rowCount === 1;
  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!url) return;
      await fn();
    });

  maybe("creates two new databases with the schema, and dropping them leaves a database that already existed alone", async () => {
    const iso = await createIsolatedDatabases(process.env, "wentz_it_unit");
    expect(await dbExists(iso.target.name)).toBe(true);
    expect(await dbExists(iso.outside.name)).toBe(true);
    expect(iso.target.name).not.toBe(iso.outside.name);
    const c = new pg.Client({ connectionString: iso.target.url });
    await c.connect();
    expect((await c.query(`SELECT to_regclass('public.league_state') AS t`)).rows[0].t).toBe("league_state");
    await c.end();
    const out = await iso.dispose();
    expect(out.dropped.sort()).toEqual([iso.outside.name, iso.target.name].sort());
    expect(await dbExists(iso.target.name)).toBe(false);
    expect(await dbExists(iso.outside.name)).toBe(false);
    expect(await dbExists(keep), "the database that was already there").toBe(true);
  });

  maybe("reports a session that is still open when it drops, and drops only its own databases", async () => {
    const iso = await createIsolatedDatabases(process.env, "wentz_it_unit");
    const straggler = new pg.Client({ connectionString: iso.target.url });
    await straggler.connect();
    straggler.on("error", () => undefined); // the drop terminates it
    expect(await iso.sessions()).toEqual({ target: 1, outside: 0 });
    const out = await iso.dispose();
    expect(out.sessionsBeforeDrop).toEqual({ target: 1, outside: 0 });
    expect(await dbExists(iso.target.name)).toBe(false);
    expect(await dbExists(keep)).toBe(true);
  });

  maybe("refuses a server that is not local before connecting to anything", async () => {
    await expect(createIsolatedDatabases({ DATABASE_URL: "postgres://u:p@db.example.com:5432/postgres" })).rejects.toThrow(/refusing to create databases on db\.example\.com/);
  });
});
