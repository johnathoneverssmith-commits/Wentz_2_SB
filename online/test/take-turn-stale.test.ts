import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { beginFreeAgencyEvent, onTheClock, runCpuTurns } from "@/state/freeAgencyEvent.ts";

import { pool } from "../src/db.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { takeTurnForAbsent } from "../src/phases.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * `/admin/take-turn` names the team the commissioner saw on the clock. A repeat of the press (double click, a retry
 * after a lost reply) must be refused AND rolled back in the database: it must not spend the next GM's turn, and it
 * must not bump the version either.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`tt_comm_${stamp}`, `tt_gm_${stamp}`] as const;
let leagueId = "";

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of users) {
    await pool.query(
      `INSERT INTO users (id, name, name_folded, password_hash, password_salt)
       VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`,
      [u],
    );
  }
  leagueId = (await createOnlineLeague(users[0], { name: "Take turn", humanSlots: 2 })).leagueId;
  await claimTeam(leagueId, users[0], "GB");
  await claimTeam(leagueId, users[1], "KC");
  // a free-agency market with a human on the clock, written straight to the row
  const s = (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state;
  s.stage = "freeAgency";
  beginFreeAgencyEvent(s);
  runCpuTurns(s, new Set(["GB", "KC"]));
  await pool.query(`UPDATE league_state SET state = $2::jsonb WHERE league_id = $1`, [leagueId, JSON.stringify(s)]);
});

afterAll(async () => {
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const row = async () =>
  (await pool.query<{ state: LeagueState; version: string }>(`SELECT state, version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!;

describe("a stale take-turn press", () => {
  it(url ? "is refused and rolled back, leaving the next GM's turn alone" : "needs a database — SKIPPED", async () => {
    if (!reachable) return;
    const start = await row();
    const first = onTheClock(start.state)!;
    expect(["GB", "KC"]).toContain(first);

    // naming a team that is not on the clock: refused, nothing written
    const other = first === "GB" ? "KC" : "GB";
    await expect(takeTurnForAbsent(leagueId, users[0], other)).rejects.toThrow(/already been played/);
    const afterWrong = await row();
    expect(afterWrong.version).toBe(start.version);
    expect(afterWrong.state).toEqual(start.state);

    // the real press plays exactly that turn
    expect((await takeTurnForAbsent(leagueId, users[0], first)).played).toEqual([first]);
    const afterFirst = await row();
    expect(Number(afterFirst.version)).toBe(Number(start.version) + 1);
    const next = onTheClock(afterFirst.state);
    expect(next).not.toBe(first);

    // the retry of the same press: 409, and the database is byte-for-byte what the first press left
    await expect(takeTurnForAbsent(leagueId, users[0], first)).rejects.toMatchObject({ status: 409 });
    const afterRetry = await row();
    expect(afterRetry.version).toBe(afterFirst.version);
    expect(afterRetry.state).toEqual(afterFirst.state);
    expect(onTheClock(afterRetry.state)).toBe(next);
  });
});
