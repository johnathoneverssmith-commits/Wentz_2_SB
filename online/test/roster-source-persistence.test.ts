import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { realPlayerNames } from "@/sim/MockSimulationService";

import { pool, readLeague } from "../src/db.js";
import { createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Where an online league's players come from is stored with the league and read back unchanged:
 * - a league created with no roster-source field plays real NFL players and stores that choice;
 * - a league saved before the field existed (DNA record, no `playerPool`) reloads as the same fictional league, its
 *   roster untouched and the field still absent;
 * - a creation request naming only an era is a fictional era league.
 * Needs a database (PostgreSQL in CI; local PGlite is a different server version, see CLAUDE.md).
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const userId = `roster_source_user_${Date.now()}`;
const made: string[] = [];

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [userId]);
});

afterAll(async () => {
  if (reachable) {
    for (const id of made) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const create = async (name: string, config: Record<string, unknown> = {}) => {
  const r = await createOnlineLeague(userId, { name, humanSlots: 2, config });
  made.push(r.leagueId);
  return r.leagueId;
};
const stored = async (id: string) => (await pool.query(`SELECT state FROM league_state WHERE league_id = $1`, [id])).rows[0].state as LeagueState;
const loaded = async (id: string) => (await readLeague(id))!.state;
const roster = (s: LeagueState) => JSON.stringify(Object.values(s.players).map((p) => [p.id, p.name, p.overall, p.nfl_team]));
const real = new Set(realPlayerNames().map((n) => n.toLowerCase()));
const realCount = (s: LeagueState) => Object.values(s.players).filter((p) => real.has(p.name.toLowerCase())).length;

describe("online roster-source persistence", () => {
  it.skipIf(!url)("a league created with neither roster-source field stores and reloads the real-player choice", async () => {
    if (!reachable) return;
    const id = await create("Default source");
    for (const s of [await stored(id), await loaded(id)]) {
      expect(s.config.playerPool).toBe("legacy");
      expect(s.config.leagueEra).toBeUndefined();
      expect(s.dna).toBeUndefined();
      expect(realCount(s)).toBeGreaterThan(1000);
    }
  });

  it.skipIf(!url)("an older fictional league (DNA, no playerPool) reloads as the same fictional league with the field still absent", async () => {
    if (!reachable) return;
    const id = await create("Older fictional", { playerPool: "fictional" });
    // make it look like a league saved before the field was written
    const before = await stored(id);
    expect(before.dna).toBeDefined();
    delete before.config.playerPool;
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [id, JSON.stringify(before)]);
    const rosterBefore = roster(before);

    // each read runs the shared upgrade step; do it twice, as a restart would
    for (let i = 0; i < 2; i++) {
      const s = await loaded(id);
      expect("playerPool" in s.config).toBe(false);
      expect(s.dna).toEqual(before.dna);
      expect(s.dna).toBeDefined(); // what marks it fictional when the field is absent (playerPoolOf)
      expect(roster(s)).toBe(rosterBefore);
      expect(realCount(s)).toBe(0);
    }
    expect("playerPool" in (await stored(id)).config).toBe(false); // reading never writes the field back
  });

  it.skipIf(!url)("an era-only creation request stores a fictional era league", async () => {
    if (!reachable) return;
    const id = await create("Era only", { leagueEra: "2000" });
    for (const s of [await stored(id), await loaded(id)]) {
      expect(s.config.playerPool).toBe("fictional");
      expect(s.config.leagueEra).toBe("2000");
      expect(s.dna?.eraTarget).toBe("2000");
      expect(realCount(s)).toBe(0);
    }
  });
});
