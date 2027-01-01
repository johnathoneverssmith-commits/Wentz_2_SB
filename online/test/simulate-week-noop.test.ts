import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { onLeagueCommit, pool } from "../src/db.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { simulateWeekForLeague } from "../src/simulate.js";

/**
 * `simulateWeekForLeague` is called after every in-season ready press and by the minute sweep. When it has nothing to play
 * ("still waiting on KC", "not a game week") it must leave the league exactly as it found it: no version bump, no commit
 * notification (every watcher would re-fetch the whole league document), and no stale-view 409 for a GM's pending trade.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`swn_a_${stamp}`, `swn_b_${stamp}`] as const;
let leagueId = "";

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of users) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  }
  leagueId = (await createOnlineLeague(users[0], { name: "Sim Week Noop", humanSlots: 2 })).leagueId;
  await claimTeam(leagueId, users[0], "GB");
  await claimTeam(leagueId, users[1], "KC");
});

afterAll(async () => {
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const maybe = (name: string, fn: () => Promise<void>) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  });

const versionOf = async () =>
  (await pool.query<{ version: string }>(`SELECT version::text AS version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.version;

async function setStage(stage: string): Promise<void> {
  await pool.query(`UPDATE league_state SET state = jsonb_set(state, '{stage}', to_jsonb($2::text)), stage = $2 WHERE league_id = $1`, [leagueId, stage]);
}

describe("a week sim with nothing to play changes nothing", () => {
  for (const stage of ["setup", "regularSeason", "playoffs"]) {
    maybe(`${stage}: no version bump and no commit notification`, async () => {
      await setStage(stage);
      const before = await versionOf();
      const seen: string[] = [];
      const off = onLeagueCommit((id, v) => id === leagueId && seen.push(v));
      try {
        const out = await simulateWeekForLeague(leagueId);
        expect(out.played).toBe(false);
      } finally {
        off();
      }
      expect(await versionOf()).toBe(before);
      expect(seen).toEqual([]);
    });
  }
});
