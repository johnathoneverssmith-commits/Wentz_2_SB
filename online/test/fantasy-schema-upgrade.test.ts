import { readFileSync } from "node:fs";

import { afterAll, describe, expect, it } from "vitest";

import { createThrowaway, runMigrate, withClient } from "./helpers/schema-upgrade.js";
import { requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Fantasy's tables arrive with the head schema. On throwaway databases of this suite's own (never the shared one), with the real
 * migration run in a child process:
 *  - a database built from MASTER's schema (57f5116, which has no fantasy tables) gets every fantasy table, keeping its rows;
 *  - a database built from an EARLIER fantasy head (54e908a: no `team_count`, no competition columns, an outbox that does not know
 *    `block.disclosable`, no block exit columns) is upgraded in place with its fantasy rows intact, its existing league defaulting to
 *    the ten-team competition it was, the outbox now accepting `block.disclosable`, and a second run changing nothing;
 *  - a FRESH empty database gets the same end state.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const drops: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const d of drops) await d().catch(() => {});
});
const maybe = (name: string, fn: () => Promise<void>) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    await fn();
  }, 240_000);
const fresh = async (prefix: string) => {
  const t = await createThrowaway(prefix);
  drops.push(t.drop);
  return t.db;
};
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const apply = (u: string, sql: string) => withClient(u, (c) => c.query(sql).then(() => undefined));
const q = <T extends Record<string, unknown>>(u: string, sql: string, args: unknown[] = []) => withClient(u, async (c) => (await c.query<T>(sql, args)).rows);

const FANTASY_TABLES = ["fantasy_leagues", "fantasy_teams", "fantasy_players", "fantasy_picks", "fantasy_blocks", "fantasy_lineups", "fantasy_week_stats", "fantasy_journal", "fantasy_corrections", "fantasy_repairs", "fantasy_week_facts", "fantasy_season_facts", "fantasy_events", "fantasy_event_cursors"];
const tables = async (u: string) => (await q<{ t: string }>(u, `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)).map((r) => r.t);
const columns = async (u: string) => (await q<{ c: string }>(u, `SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1`)).map((r) => r.c);
const seedBase = (u: string) =>
  apply(u, `INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ('u1','U1','u1','x','y');
            INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ('L1','Old league','u1','ABC123');`);

describe("fantasy schema: fresh database, upgrade from master, upgrade from an earlier fantasy head", () => {
  maybe("a fresh empty database gets every fantasy table, the competition columns and an outbox that accepts block.disclosable", async () => {
    const db = await fresh("wz_fsu_fresh");
    const r = await runMigrate(db.url);
    expect(r.code, r.out).toBe(0);
    expect(await tables(db.url)).toEqual(expect.arrayContaining(FANTASY_TABLES));
    const cols = await columns(db.url);
    for (const c of ["fantasy_leagues.team_count", "fantasy_season_facts.competition_size", "fantasy_season_facts.human_teams", "fantasy_season_facts.ai_teams", "fantasy_season_facts.format_version", "fantasy_blocks.exit_version", "fantasy_blocks.exited_at"]) expect(cols).toContain(c);
    const [def] = await q<{ d: string }>(db.url, `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'fantasy_events'::regclass AND conname = 'fantasy_events_kind_check'`);
    expect(def!.d).toContain("block.disclosable");
  });

  maybe("a database built from master 57f5116 (no fantasy tables) is upgraded in place: rows intact, fantasy added, a second run changes nothing", async () => {
    const db = await fresh("wz_fsu_master");
    await apply(db.url, fixture("schema-master-57f5116.sql"));
    expect((await tables(db.url)).filter((t) => t.startsWith("fantasy_"))).toEqual([]); // the premise: master has none
    await seedBase(db.url);
    const before = { tables: await tables(db.url), users: await q(db.url, `SELECT count(*)::int AS n FROM users`), leagues: await q(db.url, `SELECT count(*)::int AS n FROM leagues`) };
    const r1 = await runMigrate(db.url);
    expect(r1.code, r1.out).toBe(0);
    expect(await tables(db.url)).toEqual(expect.arrayContaining([...before.tables, ...FANTASY_TABLES]));
    expect(await q(db.url, `SELECT count(*)::int AS n FROM users`)).toEqual(before.users);
    expect(await q(db.url, `SELECT count(*)::int AS n FROM leagues`)).toEqual(before.leagues);
    const after = { t: await tables(db.url), c: await columns(db.url) };
    expect((await runMigrate(db.url)).code).toBe(0);
    expect({ t: await tables(db.url), c: await columns(db.url) }).toEqual(after);
  });

  maybe("a database from the earlier fantasy head 54e908a is upgraded: fantasy rows intact, the existing league stays a ten-team competition, the outbox accepts block.disclosable", async () => {
    const db = await fresh("wz_fsu_fantasy");
    await apply(db.url, fixture("schema-fantasy-54e908a.sql"));
    const oldCols = await columns(db.url);
    expect(oldCols).not.toContain("fantasy_leagues.team_count"); // the premise
    expect(oldCols).not.toContain("fantasy_season_facts.competition_size");
    await seedBase(db.url);
    await apply(db.url, `INSERT INTO fantasy_leagues (league_id, season, status) VALUES ('L1', 2026, 'active');
      INSERT INTO fantasy_events (league_id, seq, event_id, kind, batch_id, dedupe_key, season, week, payload) VALUES ('L1', 1, 'evt-old', 'week.finalized', 'b-old', 'w1:r1', 2026, 1, '{"facts":[]}');
      INSERT INTO fantasy_season_facts (league_id, season, team_id, revision, batch_id, owner_kind, rank, wins, losses, ties, points_hundredths) VALUES ('L1', 2026, 'ai-1', 1, 'b-s', 'ai', 1, 1, 0, 0, 500);`);
    const r1 = await runMigrate(db.url);
    expect(r1.code, r1.out).toBe(0);
    // the old rows are untouched; the league defaults to the ten-team competition it was; its old season fact has no competition recorded (null, not invented)
    expect(await q(db.url, `SELECT team_count FROM fantasy_leagues WHERE league_id = 'L1'`)).toEqual([{ team_count: 10 }]);
    expect(await q(db.url, `SELECT kind, event_id FROM fantasy_events WHERE league_id = 'L1'`)).toEqual([{ kind: "week.finalized", event_id: "evt-old" }]);
    expect(await q(db.url, `SELECT rank, points_hundredths, competition_size, format_version FROM fantasy_season_facts WHERE league_id = 'L1'`)).toEqual([{ rank: 1, points_hundredths: 500, competition_size: null, format_version: null }]);
    // the widened outbox accepts the new kind and still refuses an unknown one
    await apply(db.url, `INSERT INTO fantasy_events (league_id, seq, event_id, kind, batch_id, dedupe_key, season, week, payload) VALUES ('L1', 2, 'evt-new', 'block.disclosable', 'b-new', 'disc:1', 2026, NULL, '{"facts":[]}')`);
    await expect(apply(db.url, `INSERT INTO fantasy_events (league_id, seq, event_id, kind, batch_id, dedupe_key, season, week, payload) VALUES ('L1', 3, 'evt-bad', 'reward.granted', 'b-bad', 'x', 2026, NULL, '{"facts":[]}')`)).rejects.toThrow(/check constraint/);
    // immutability survives the upgrade
    await expect(apply(db.url, `UPDATE fantasy_events SET week = 9 WHERE event_id = 'evt-old'`)).rejects.toThrow();
    const after = { t: await tables(db.url), c: await columns(db.url) };
    expect((await runMigrate(db.url)).code).toBe(0); // a second run is harmless
    expect({ t: await tables(db.url), c: await columns(db.url) }).toEqual(after);
    expect(await q(db.url, `SELECT count(*)::int AS n FROM fantasy_events WHERE league_id = 'L1'`)).toEqual([{ n: 2 }]);
  });
});
