import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { actorFor, chooseJob } from "../src/actions.js";
import { pool, withLeague } from "../src/db.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";
import { awaitingNewJob, ensureHotSeat, placeUnemployed } from "@/state/hotSeat.ts";

/**
 * Two GMs fired the same year with one job open: they answer at the same moment, one gets it, and the other is offered
 * the team that was just vacated. The league document and the seat table have to agree at the end.
 *
 * Needs a database; skips loudly rather than pretending to pass.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`h2_a_${stamp}`, `h2_b_${stamp}`];
const leagues: string[] = [];

/** GB and KC are both fired, and LAR is the only team without a person. */
async function twoFired(): Promise<string> {
  const { leagueId } = await createOnlineLeague(users[0]!, { name: "Two Fired", humanSlots: 2 });
  leagues.push(leagueId);
  await claimTeam(leagueId, users[0]!, "GB");
  await claimTeam(leagueId, users[1]!, "KC");
  await withLeague(leagueId, async ({ state }) => {
    for (const gm of state.gms.filter((g) => g.teamCode === "GB" || g.teamCode === "KC")) {
      for (let i = 0; i < 3; i++) {
        state.history.push({
          season: state.season - 2 + i, gmId: gm.id, teamCode: gm.teamCode, madePlayoffs: false, seed: 0, furthestRound: "none", wonSuperBowl: false,
          regularSeasonRecord: { wins: 3, losses: 14, ties: 0 }, eliminationMargin: null, pointDifferential: -150, rivalsEliminated: [],
        });
      }
    }
    state.stage = "offseasonHotSeat";
    ensureHotSeat(state);
    for (const [code, t] of Object.entries(state.teams)) if (t.controlledBy.kind === "ai" && code !== "LAR") t.controlledBy = { kind: "human", gmId: `held-${code}` };
    for (const e of awaitingNewJob(state)) e.options = ["LAR"];
    expect(awaitingNewJob(state)).toHaveLength(2);
    return { result: null, state };
  });
  return leagueId;
}

const seats = async (leagueId: string): Promise<Record<string, string>> =>
  Object.fromEntries((await pool.query<{ user_id: string; team_code: string }>(`SELECT user_id, team_code FROM franchises WHERE league_id = $1 AND user_id IS NOT NULL`, [leagueId])).rows.map((r) => [r.user_id, r.team_code]));

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of users) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
});

afterAll(async () => {
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = ANY($1)`, [leagues]).catch(() => {});
    await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [users]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const maybe = (name: string, fn: () => Promise<void>) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  });

describe("two GMs fired with one job open", () => {
  maybe("answering at once: one takes it, the other is offered the vacated team", async () => {
    const id = await twoFired();
    const actors = await Promise.all(users.map((u) => actorFor(id, u)));
    const answers = await Promise.allSettled(actors.map((a) => chooseJob(a, "LAR")));
    expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    const winner = answers.findIndex((a) => a.status === "fulfilled"), loser = 1 - winner;
    const vacated = actors[winner]!.teamCode;
    await withLeague(id, async ({ state }) => {
      expect(awaitingNewJob(state)).toMatchObject([{ gmId: actors[loser]!.gmId, options: [vacated] }]);
      return { result: null, state, unchanged: true };
    });
    await chooseJob(actors[loser]!, vacated);
    expect(await seats(id)).toEqual({ [users[winner]!]: "LAR", [users[loser]!]: vacated });
  });

  maybe("the stage closing on both places them in one step", async () => {
    const id = await twoFired();
    await withLeague(id, async ({ state }) => {
      expect(placeUnemployed(state)).toHaveLength(2);
      return { result: null, state };
    });
    const now = await seats(id);
    expect(new Set(Object.values(now)).size).toBe(2);
    expect(Object.values(now)).toContain("LAR");
  });
});
