import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { ensureHotSeat, reopenedSeats } from "@/state/hotSeat.ts";

import { actorFor, chooseJob } from "../src/actions.js";
import { franchiseOf } from "../src/auth.js";
import { pool, withLeague } from "../src/db.js";
import { claimTeam, createOnlineLeague, openTeams, vacateSeat } from "../src/leagues.js";
import { forceAdvance } from "../src/phases.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A GM is fired in a league where another seat has been reopened. The reopened seat still holds its team's row in the
 * seat table, waiting for the person who claims it, so that team is not a job: taking it made two rows for one team, the
 * database refused the write, and with the autopilot taking the same job for an absent GM the league could never leave
 * the review.
 *
 * Needs a database; skips loudly rather than pretending to pass.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`hso_a_${stamp}`, `hso_b_${stamp}`] as const;
let leagueId = "";

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of users) {
    await pool.query(
      `INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`,
      [u],
    );
  }
  leagueId = (await createOnlineLeague(users[0], { name: "Open Seat Test", humanSlots: 2 })).leagueId;
  await claimTeam(leagueId, users[0], "GB");
  await claimTeam(leagueId, users[1], "KC");
  await vacateSeat(leagueId, users[0], "KC");
  await withLeague(leagueId, async ({ state }) => {
    const gm = state.gms.find((g) => g.teamCode === "GB")!;
    for (let i = 0; i < 3; i++) {
      state.history.push({
        season: state.season - 2 + i,
        gmId: gm.id,
        teamCode: "GB",
        madePlayoffs: false,
        seed: 0,
        furthestRound: "none",
        wonSuperBowl: false,
        regularSeasonRecord: { wins: 3, losses: 14, ties: 0 },
        eliminationMargin: null,
        pointDifferential: -150,
        rivalsEliminated: [],
      });
    }
    // the reopened team had the worst year of all, so it heads the list of jobs
    for (const t of Object.values(state.teams)) t.wins = t.losses = 8;
    state.teams.KC!.wins = 0;
    state.teams.KC!.losses = 17;
    state.stage = "offseasonHotSeat";
    ensureHotSeat(state, reopenedSeats(state));
    return { result: null, state };
  });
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

const stateOf = async (): Promise<LeagueState> =>
  (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state;

describe("being fired while another seat is open", () => {
  maybe("does not offer the open seat's team, and refuses it", async () => {
    const options = (await stateOf()).hotSeat!.entries[0]!.options;
    expect(options).toHaveLength(5);
    expect(options).not.toContain("KC");
    await expect(chooseJob(await actorFor(leagueId, users[0]), "KC")).rejects.toThrow(/isn't hiring/);
  });

  maybe("lets the league move on when the fired GM never chose, even if the review was saved with that team first", async () => {
    await withLeague(leagueId, async ({ state }) => {
      const e = state.hotSeat!.entries[0]!;
      if (!e.options.includes("KC")) e.options = ["KC", ...e.options.slice(0, 4)];
      return { result: null, state };
    });
    await forceAdvance(leagueId, users[0]);
    const after = await stateOf();
    expect(after.stage).not.toBe("offseasonHotSeat");
    const seat = (await franchiseOf(leagueId, users[0]))!;
    expect(["GB", "KC"]).not.toContain(seat.teamCode);
    expect(after.gms.find((g) => g.id === seat.gmId)!.teamCode).toBe(seat.teamCode);
    // the open seat is still open, on the team its invite names
    expect(await openTeams(leagueId)).toEqual(["KC"]);
  });
});
