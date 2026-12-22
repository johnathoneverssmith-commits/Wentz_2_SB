import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { beginFreeAgencyEvent } from "@/state/freeAgencyEvent.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";

import { pool } from "../src/db.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";
import { factsFromState, inboxFacts } from "../src/inbox.js";

/**
 * The SQL and the TypeScript must agree, exactly.
 *
 * The inbox stopped reading the whole league document and started asking
 * Postgres the five questions it actually has. That is only a safe trade if
 * the two produce the same answer, and the failure mode if they don't is
 * quiet — a GM who is on the clock and never told, a cap warning that stops
 * appearing. So the reference implementation stays, and this pins the query
 * to it against a real league rather than a fixture.
 *
 * Needs a database; skips loudly without one.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;

let reachable = false;
const leagueId = `facts_${Date.now()}`;
let state: LeagueState;

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);

  state = createLeague(909, { ...DEFAULT_CONFIG, humanGmCount: 2 });
  fillRosterGaps(state);
  state.gms[0]!.teamCode = "KC";
  state.gms[0]!.isHuman = true;
  state.readiness[state.gms[0]!.id] = false;
  // something in every bucket the inbox reports on
  state.trades.push({
    id: "t1",
    fromTeam: "BUF",
    toTeam: "KC",
    status: "offered",
    fromPlayers: [],
    toPlayers: [],
    fromPicks: [],
    toPicks: [],
  } as never);

  await pool.query(
    `INSERT INTO users (id, name, name_folded, password_hash, password_salt)
     VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`,
    [leagueId],
  );
  await pool.query(
    `INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ($1, 'Facts', $2, $3)`,
    [leagueId, leagueId, leagueId.slice(-8).toUpperCase()],
  );
  await pool.query(
    `INSERT INTO league_state (league_id, state, season, stage, week)
     VALUES ($1, $2, $3, $4, $5)`,
    [leagueId, state, state.season, state.stage, state.week],
  );
});

afterAll(async () => {
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    await pool.query(`DELETE FROM users WHERE id = $1`, [leagueId]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

describe("inbox facts", () => {
  // decided when each test runs, not when the file is collected: `reachable`
  // is only known after beforeAll, so this used to skip every test always
  const maybe = () => (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    });

  maybe()("match the reference implementation exactly", async () => {
    const gmId = state.gms[0]!.id;
    const fromDb = await inboxFacts(leagueId, "KC", gmId);
    const fromMemory = factsFromState(state, "KC", gmId);
    expect(fromDb).toEqual(fromMemory);
  });

  maybe()("agree for a team the user doesn't run", async () => {
    const gmId = state.gms[1]!.id;
    const fromDb = await inboxFacts(leagueId, "BUF", gmId);
    expect(fromDb).toEqual(factsFromState(state, "BUF", gmId));
  });

  maybe()("counts a real roster, not zero", async () => {
    const facts = await inboxFacts(leagueId, "KC", state.gms[0]!.id);
    expect(facts!.rosterCount).toBeGreaterThan(40);
  });

  // the inbox only ever knew the player draft; a free-agency turn missed is
  // a turn your staff takes for you
  maybe()("agree on whose turn it is in free agency", async () => {
    const fa = structuredClone(state);
    fa.stage = "freeAgency";
    beginFreeAgencyEvent(fa);
    const up = fa.freeAgencyEvent!.order[fa.freeAgencyEvent!.turnIndex]!;
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [leagueId, fa]);
    const gmId = state.gms[0]!.id;
    const fromDb = await inboxFacts(leagueId, up, gmId);
    expect(fromDb).toEqual(factsFromState(fa, up, gmId));
    expect(fromDb!.turn).toBe("freeAgency");
    const other = Object.keys(fa.teams).find((c) => c !== up)!;
    expect((await inboxFacts(leagueId, other, gmId))!.turn).toBeNull();
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [leagueId, state]);
  });

  maybe()("agree when the commissioner has paused the league", async () => {
    const paused = structuredClone(state);
    paused.pause = { at: new Date().toISOString(), by: "someone", remainingMs: null };
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [leagueId, paused]);
    const gmId = state.gms[0]!.id;
    const fromDb = await inboxFacts(leagueId, "KC", gmId);
    expect(fromDb).toEqual(factsFromState(paused, "KC", gmId));
    expect(fromDb!.paused).toBe(true);
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [leagueId, state]);
    expect((await inboxFacts(leagueId, "KC", gmId))!.paused).toBe(false);
  });
});
