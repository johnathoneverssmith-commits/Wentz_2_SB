import type pg from "pg";

import type { LeagueState } from "@/domain";

import { claimTeam, createOnlineLeague } from "../../src/leagues.js";

/**
 * A two-GM online league on a real database, parked at a season checkpoint, for the block-precomputation suites.
 * GB and KC are the people; the other thirty teams are CPU. Everything is real: the rows, the seats, the document.
 */
export interface Fixture {
  leagueId: string;
  users: [string, string];
  gm: Record<"GB" | "KC", string>;
  seat(code: "GB" | "KC"): { leagueId: string; userId: string; teamCode: string; gmId: string };
}

export async function makeFixture(pool: pg.Pool, tag: string): Promise<Fixture> {
  const stamp = `${tag}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const users: [string, string] = [`pa_${stamp}`, `pb_${stamp}`];
  for (const u of users) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  }
  const leagueId = (await createOnlineLeague(users[0], { name: `Prepare ${stamp}`, humanSlots: 2 })).leagueId;
  const gm = { GB: (await claimTeam(leagueId, users[0], "GB")).gmId, KC: (await claimTeam(leagueId, users[1], "KC")).gmId };
  return {
    leagueId,
    users,
    gm,
    seat: (code) => ({ leagueId, userId: code === "GB" ? users[0] : users[1], teamCode: code, gmId: gm[code] }),
  };
}

export async function dropFixture(pool: pg.Pool, f: Fixture): Promise<void> {
  await pool.query(`DELETE FROM leagues WHERE id = $1`, [f.leagueId]).catch(() => undefined);
  for (const u of f.users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => undefined);
}

export const readRow = async (pool: pg.Pool, leagueId: string) =>
  (await pool.query<{ state: LeagueState; version: string }>(`SELECT state, version::text AS version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!;

/** Writes a document straight into the row (a stage hop the tests need), bumping the version like any commit. */
export async function writeRow(pool: pg.Pool, leagueId: string, state: LeagueState): Promise<void> {
  await pool.query(`UPDATE league_state SET state = $2, stage = $3, week = $4, season = $5, version = version + 1 WHERE league_id = $1`, [
    leagueId,
    JSON.stringify(state),
    state.stage,
    state.week,
    state.season,
  ]);
}
