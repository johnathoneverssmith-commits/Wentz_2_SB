import { afterAll, describe, expect, it } from "vitest";

import { applyOldSchema, createThrowaway, runMigrate, runRevoke, withClient } from "./helpers/schema-upgrade.js";
import { requireDatabaseInCi } from "./requireDatabase.js";

/**
 * `league_exits` and `revoked_sessions` arrive with the head schema. Verified on throwaway databases of this
 * suite's own (never the shared one), with the real migration run in a child process:
 *  - a FRESH empty database gets everything;
 *  - an EXISTING database built from master 1c4917e's schema (with data in it) is upgraded without losing a row;
 *  - running it again, and running two at once, is harmless;
 *  - the new tables' constraints and the session-revocation pruning work on the upgraded database.
 */
describe("schema initialisation: league_exits and revoked_sessions", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const drops: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const d of drops) await d().catch(() => {});
  });
  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
      await fn();
    }, 180_000);
  const fresh = async (prefix: string) => {
    const t = await createThrowaway(prefix);
    drops.push(t.drop);
    return t.db;
  };

  const tables = (u: string) =>
    withClient(u, async (c) =>
      (await c.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)).rows.map((r) => r.t),
    );
  const indexes = (u: string, table: string) =>
    withClient(u, async (c) => (await c.query<{ i: string }>(`SELECT indexname AS i FROM pg_indexes WHERE tablename = $1 ORDER BY 1`, [table])).rows.map((r) => r.i));
  const seed = (u: string) =>
    withClient(u, async (c) => {
      await c.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ('u1','U1','u1','x','y'), ('u2','U2','u2','x','y')`);
      await c.query(`INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ('L1','Old league','u1','ABC123')`);
      await c.query(`INSERT INTO franchises (league_id, gm_id, team_code, user_id) VALUES ('L1','gm1','KC','u1'), ('L1','gm2','unclaimed:2',NULL)`);
    });
  const counts = (u: string) =>
    withClient(u, async (c) => {
      const out: Record<string, number> = {};
      for (const t of ["users", "leagues", "franchises"]) out[t] = Number((await c.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n);
      return out;
    });

  maybe("a fresh empty database gets both tables, their keys and the revocation lookup", async () => {
    const db = await fresh("wz_su_fresh");
    const r = await runMigrate(db.url);
    expect(r.out).toMatch(/schema applied/);
    expect(r.code).toBe(0);
    expect(await tables(db.url)).toEqual(expect.arrayContaining(["league_exits", "revoked_sessions", "leagues", "users", "franchises"]));
    expect(await indexes(db.url, "league_exits")).toContain("league_exits_pkey");
    expect(await indexes(db.url, "revoked_sessions")).toContain("revoked_sessions_pkey");
  });

  maybe("an existing 1c4917e database is upgraded in place: rows intact, new tables added, a second run changes nothing", async () => {
    const db = await fresh("wz_su_old");
    await applyOldSchema(db.url);
    const before = await tables(db.url);
    expect(before).not.toContain("league_exits");
    expect(before).not.toContain("revoked_sessions");
    await seed(db.url);
    const rowsBefore = await counts(db.url);
    const leagueBefore = await withClient(db.url, async (c) => (await c.query(`SELECT * FROM leagues WHERE id = 'L1'`)).rows[0]);

    const first = await runMigrate(db.url);
    expect(first.code, first.out).toBe(0);
    const after = await tables(db.url);
    expect(after).toEqual(expect.arrayContaining([...before, "league_exits", "revoked_sessions"]));
    expect(await counts(db.url)).toEqual(rowsBefore);
    expect(await withClient(db.url, async (c) => (await c.query(`SELECT * FROM leagues WHERE id = 'L1'`)).rows[0])).toEqual(leagueBefore);
    // the new tables start empty: nobody is retroactively "removed" or "revoked"
    for (const t of ["league_exits", "revoked_sessions"]) {
      expect(Number((await withClient(db.url, (c) => c.query(`SELECT count(*) AS n FROM ${t}`))).rows[0].n)).toBe(0);
    }

    const second = await runMigrate(db.url);
    expect(second.code, second.out).toBe(0);
    expect(await tables(db.url)).toEqual(after);
    expect(await counts(db.url)).toEqual(rowsBefore);
  });

  maybe("two migrations at once, on an old and on a fresh database, both finish without a deadlock", async () => {
    for (const kind of ["old", "fresh"] as const) {
      const db = await fresh(`wz_su_conc_${kind}`);
      if (kind === "old") {
        await applyOldSchema(db.url);
        await seed(db.url);
      }
      const [a, b] = await Promise.all([runMigrate(db.url), runMigrate(db.url)]);
      // PostgreSQL may legitimately abort one of two racing DDL transactions on a brand new database (a unique-index
      // collision in the catalog, not a data problem). What matters: it never hangs, never deadlocks, and a later
      // run converges.
      for (const r of [a, b]) expect(r.out).not.toMatch(/deadlock detected/i);
      const settle = await runMigrate(db.url);
      expect(settle.code, settle.out).toBe(0);
      expect(await tables(db.url)).toEqual(expect.arrayContaining(["league_exits", "revoked_sessions"]));
      if (kind === "old") expect((await counts(db.url)).franchises).toBe(2);
      // eslint-disable-next-line no-console
      console.log(`[schema-upgrade] concurrent on ${kind}: exit codes ${a.code}/${b.code}`);
    }
  });

  maybe("on an upgraded database league_exits keeps its constraints and revocation prunes expired entries", async () => {
    const db = await fresh("wz_su_use");
    await applyOldSchema(db.url);
    await seed(db.url);
    expect((await runMigrate(db.url)).code).toBe(0);

    await withClient(db.url, async (c) => {
      // only 'left' and 'removed'
      await expect(c.query(`INSERT INTO league_exits (league_id, user_id, how) VALUES ('L1','u2','banned')`)).rejects.toThrow(/check constraint/i);
      // an exit needs a real league and a real user
      await expect(c.query(`INSERT INTO league_exits (league_id, user_id, how) VALUES ('NOPE','u2','left')`)).rejects.toThrow(/foreign key/i);
      await expect(c.query(`INSERT INTO league_exits (league_id, user_id, how) VALUES ('L1','ghost','left')`)).rejects.toThrow(/foreign key/i);
      await c.query(`INSERT INTO league_exits (league_id, user_id, how, removed_by) VALUES ('L1','u2','removed','u1')`);
      // one row per (league, user)
      await expect(c.query(`INSERT INTO league_exits (league_id, user_id, how) VALUES ('L1','u2','left')`)).rejects.toThrow(/duplicate key/i);
      // deleting the remover keeps the exit (SET NULL); deleting the league removes it (CASCADE)
      await c.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ('u3','U3','u3','x','y')`);
      await c.query(`UPDATE league_exits SET removed_by = 'u3' WHERE user_id = 'u2'`);
      await c.query(`DELETE FROM users WHERE id = 'u3'`);
      expect((await c.query(`SELECT removed_by FROM league_exits WHERE user_id = 'u2'`)).rows[0].removed_by).toBeNull();
      // expired revocation, planted directly
      await c.query(`INSERT INTO revoked_sessions (jti, user_id, expires_at) VALUES ('old-jti','u1', now() - interval '1 day')`);
    });

    // the real revokeSession (child process on this database) prunes the expired one and records the new one, once
    const issued = Date.now();
    expect((await runRevoke(db.url, "u1", "new-jti", issued)).code).toBe(0);
    expect((await runRevoke(db.url, "u1", "new-jti", issued)).code).toBe(0); // idempotent
    await withClient(db.url, async (c) => {
      const jtis = (await c.query<{ jti: string }>(`SELECT jti FROM revoked_sessions ORDER BY 1`)).rows.map((r) => r.jti);
      expect(jtis).toEqual(["new-jti"]);
      await c.query(`DELETE FROM leagues WHERE id = 'L1'`);
      expect((await c.query(`SELECT 1 FROM league_exits`)).rowCount).toBe(0);
      await c.query(`DELETE FROM users WHERE id = 'u1'`);
      expect((await c.query(`SELECT 1 FROM revoked_sessions`)).rowCount).toBe(0);
    });
  });

  maybe("a server starting while a block is played neither fails that press nor holds up everybody's reads, and has its schema afterwards", async () => {
    const db = await fresh("wz_su_live");
    await runMigrate(db.url);
    await seed(db.url);
    await withClient(db.url, async (press) => {
      await press.query(`INSERT INTO league_state (league_id, state, stage, week, season) VALUES ('L1', '{}', 'regularSeason', 1, 2026)`);
      // what a press does: read the league and lock its row, play for seconds, write
      await press.query("BEGIN");
      await press.query(`SELECT 1 FROM leagues l JOIN league_state s ON s.league_id = l.id WHERE l.id = 'L1' FOR UPDATE OF s`);
      let done = false;
      const starting = runMigrate(db.url).finally(() => (done = true));
      let slowest = 0;
      await withClient(db.url, async (reader) => {
        await reader.query("SET statement_timeout = 2000"); // a reader stuck behind it is the failure, not a hang
        for (const until = Date.now() + 5_000; Date.now() < until; await new Promise((r) => setTimeout(r, 20))) {
          const t = Date.now();
          await reader.query(`SELECT name FROM leagues WHERE id = 'L1'`);
          slowest = Math.max(slowest, Date.now() - t);
        }
      });
      expect(done, "the schema step was still trying, so the reads above did share the database with it").toBe(false);
      expect(slowest, "ms the slowest read of a league took").toBeLessThan(1_000);
      await press.query(`UPDATE league_state SET week = 2 WHERE league_id = 'L1'`);
      await press.query(`INSERT INTO events (league_id, kind, summary) VALUES ('L1', 'test', 'played')`);
      await press.query("COMMIT");
      const r = await starting;
      expect(r.out).toMatch(/schema applied/);
      expect(r.code).toBe(0);
      expect((await press.query(`SELECT week FROM league_state WHERE league_id = 'L1'`)).rows[0].week).toBe(2);
    });
  });
});
