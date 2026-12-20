import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";

import { pool } from "../src/db.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { readyUp } from "../src/phases.js";

/**
 * The season's checkpoints are the commissioner's alone: the GMs agree out loud and the commissioner's one press
 * moves the league, without anyone else having checked in. A GM who is not the commissioner is refused.
 *
 * The regular season is four blocks (weeks 1-4, 5-9, 10-13, 14-18); a checkpoint inside the regular season plays the
 * next block and stays in the stage. Needs a database; skips loudly rather than pretending to pass.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`ca_a_${stamp}`, `ca_b_${stamp}`] as const;
let leagueId = "";
const gm: Record<string, string> = {};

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
  leagueId = (await createOnlineLeague(users[0], { name: "Commissioner Advance", humanSlots: 2 })).leagueId;
  gm.GB = (await claimTeam(leagueId, users[0], "GB")).gmId;
  gm.KC = (await claimTeam(leagueId, users[1], "KC")).gmId;
  await pool.query(
    `UPDATE league_state
        SET state = jsonb_set(jsonb_set(state, '{stage}', '"regularSeason"'), '{seasonSegments}', '{"ends":[4,9,13,18],"index":0}'),
            stage = 'regularSeason'
      WHERE league_id = $1`,
    [leagueId],
  );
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

let firstToken = "";
const tokenOf = async () => checkpointToken(await read())!;
const read = async () =>
  (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state;

describe("the commissioner advances the season alone", () => {
  maybe("refuses a GM who is not the commissioner, and changes nothing", async () => {
    const before = await read();
    await expect(
      readyUp(leagueId, gm.KC!, true, "regularSeason", { leagueId, userId: users[1], teamCode: "KC", gmId: gm.KC! }, await tokenOf()),
    ).rejects.toThrow(/Only the commissioner advances/);
    const after = await read();
    expect(after.seasonSegments).toEqual({ ends: [4, 9, 13, 18], index: 0 });
    expect(after.readiness).toEqual(before.readiness);
    expect(after.games.length).toBe(before.games.length);
  });

  maybe("the commissioner's one press plays the next block with nobody else checked in", async () => {
    const before = await read();
    expect(Object.values(before.readiness).some(Boolean)).toBe(false);
    firstToken = await tokenOf();
    const out = await readyUp(leagueId, gm.GB!, true, "regularSeason", { leagueId, userId: users[0], teamCode: "GB", gmId: gm.GB! }, firstToken);
    expect(out.stage).toBe("regularSeason");
    const after = await read();
    expect(after.seasonSegments).toEqual({ ends: [4, 9, 13, 18], index: 1 });
    const weeks = new Set(after.games.filter((g) => g.phase === "REG" && g.played).map((g) => g.week));
    expect(Math.min(...weeks)).toBe(5);
    expect(Math.max(...weeks)).toBe(9);
    // the next checkpoint starts clean: nobody is carried over as ready
    expect(Object.values(after.readiness).some(Boolean)).toBe(false);
  });
});

describe("a repeated press is not a second advance", () => {
  maybe("a resend of the press that already played the block (its reply was lost) is refused and plays nothing", async () => {
    const before = await read();
    expect(before.seasonSegments?.index).toBe(1);
    const gamesBefore = before.games.length;
    // the same press again, still naming the checkpoint it saw: the commissioner never got the first answer
    await expect(
      readyUp(leagueId, gm.GB!, true, "regularSeason", { leagueId, userId: users[0], teamCode: "GB", gmId: gm.GB! }, firstToken),
    ).rejects.toThrow(/already advanced/);
    const after = await read();
    expect(after.seasonSegments?.index).toBe(1);
    expect(after.games.length).toBe(gamesBefore);
  });

  maybe("two presses at once for the same checkpoint advance it exactly once", async () => {
    const seat = { leagueId, userId: users[0], teamCode: "GB", gmId: gm.GB! };
    const token = await tokenOf();
    const results = await Promise.allSettled([
      readyUp(leagueId, gm.GB!, true, "regularSeason", seat, token),
      readyUp(leagueId, gm.GB!, true, "regularSeason", seat, token),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    // reg:1 is the block that ends at the deadline, so the one press that landed moved the league to the deadline
    expect((await read()).stage).toBe("tradeDeadline");
  });
});
