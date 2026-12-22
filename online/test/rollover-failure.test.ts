import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { deferBlockJobs } from "../src/blockJobs.js";
import { pool, withLeague } from "../src/db.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { advanceStage, forceAdvance } from "../src/phases.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The season rollover (offseasonDepthChart -> preseason) is the one stage boundary that ages every player, bumps the
 * season, rebuilds the draft class and plays the preseason block in the same transaction. A failure part-way through
 * must leave NOTHING applied, and the retry must apply it exactly once; a repeat of the press (dropped reply) must be
 * refused rather than age everybody a second year.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`rf_a_${stamp}`, `rf_b_${stamp}`] as const;
let leagueId = "";

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of users) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  }
  leagueId = (await createOnlineLeague(users[0], { name: "Rollover Failure", humanSlots: 2 })).leagueId;
  await claimTeam(leagueId, users[0], "GB");
  await claimTeam(leagueId, users[1], "KC");
});

afterAll(async () => {
  deferBlockJobs(false);
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const read = async () => (await pool.query<{ state: LeagueState; version: string }>(`SELECT state, version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!;
const ages = (s: LeagueState) => Object.fromEntries(Object.values(s.players).filter((p) => !p.retired).map((p) => [p.id, p.age]));

describe("the season rollover under failure", () => {
  it(url ? "a failure after the rollover has run saves nothing; the retry ages everyone once; a repeat is refused" : "SKIPPED, no DATABASE_URL", async () => {
    if (!reachable) return;
    const seeded = (await read()).state;
    seeded.stage = "offseasonDepthChart";
    seeded.week = 0;
    seeded.readiness = {};
    await pool.query(`UPDATE league_state SET state = $2, stage = $3, version = version + 1 WHERE league_id = $1`, [leagueId, JSON.stringify(seeded), seeded.stage]);
    const before = await read();
    const agesBefore = ages(before.state);

    // the rollover runs in full inside the transaction, then something throws before the commit
    await expect(
      withLeague(leagueId, async ({ state }) => {
        const out = advanceStage(state);
        expect(out.moved).toBe(true);
        expect(state.season).toBe(before.state.season + 1);
        throw new Error("injected failure after the rollover");
      }),
    ).rejects.toThrow(/injected/);
    const afterFail = await read();
    expect(afterFail.version, "nothing was written").toBe(before.version);
    expect(afterFail.state.season).toBe(before.state.season);
    expect(afterFail.state.stage).toBe("offseasonDepthChart");
    expect(ages(afterFail.state)).toEqual(agesBefore);

    // the retry applies it once
    deferBlockJobs(true);
    let first;
    try {
      first = await forceAdvance(leagueId, undefined, "offseasonDepthChart");
    } finally {
      deferBlockJobs(false);
    }
    expect(first.moved).toBe(true);
    const done = await read();
    expect(done.state.season).toBe(before.state.season + 1);
    expect(done.state.stage).toBe("preseason");
    for (const [id, age] of Object.entries(agesBefore)) {
      const p = done.state.players[id];
      if (p && !p.retired) expect(p.age, `${id} aged exactly one year`).toBe(age + 1);
    }

    // a repeat of the same press (its reply was lost) is refused and changes nothing
    await expect(forceAdvance(leagueId, undefined, "offseasonDepthChart")).rejects.toThrow(/already moved on/);
    const again = await read();
    expect(again.version).toBe(done.version);
    expect(again.state.season).toBe(done.state.season);
    expect(ages(again.state)).toEqual(ages(done.state));
  }, 120_000);
});
