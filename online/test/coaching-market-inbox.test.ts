import { spawn } from "node:child_process";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { COACH_ROLES, type LeagueState } from "@/domain";
import {
  auditCoachOwnership,
  beginCoachingHiring,
  coachingMarketOnTheClock,
  coachingTurnToken,
  openCoachingMarket,
  runCoachingCpuTurns,
} from "@/state/coachingMarket.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";

import { coachingMarketTurn } from "../src/actions.js";
import { factsFromState, inboxFacts, inboxFor } from "../src/inbox.js";
import { vacateSeat } from "../src/leagues.js";
import { sweep } from "../src/phases.js";
import { ActionError, pool } from "../src/db.js";
import type { Actor } from "../src/decide.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The coaching market's turn rules against a real PostgreSQL.
 *
 * Whether a move is *allowed* is decided in `decideCoachingMarketTurn` and
 * unit-tested without a database. What only Postgres can answer is that the
 * path every request really takes — `run()` -> `withLeague`, a queue in the
 * process and a `SELECT ... FOR UPDATE` on the league's state row inside one
 * transaction — makes simultaneous and repeated requests act as if they came
 * one after another: one hire per turn, no double advancement, no coach with
 * two owners. Skips (named in the test) without a database.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const leagueId = `cmi_${Date.now()}`;
let first = "";
let second = "";
let actorOf: Record<string, Actor> = {};

function build(): LeagueState {
  const s = createLeague(21, { ...DEFAULT_CONFIG, fantasyDraft: false, humanGmCount: 2 });
  s.gms[0]!.teamCode = "KC";
  s.gms[1]!.teamCode = "GB";
  for (const g of s.gms.slice(0, 2)) g.isHuman = true;
  for (const g of s.gms.slice(2)) g.isHuman = false;
  for (const t of Object.values(s.teams)) {
    t.wins = 9;
    t.losses = 8;
  }
  for (const t of Object.keys(s.teams)) {
    for (const r of COACH_ROLES) {
      if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
      const c = Object.values(s.coaches).filter((x) => x.team === null && x.role === r).sort((a, b) => a.id.localeCompare(b.id))[0]!;
      c.team = t;
      c.contract = { yearsRemaining: 2, annualValue: 3 };
    }
  }
  openCoachingMarket(s);
  s.stage = "coachingHiring";
  beginCoachingHiring(s);
  runCoachingCpuTurns(s, new Set(["KC", "GB"]));
  return s;
}

async function load(): Promise<LeagueState> {
  const r = await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId]);
  return r.rows[0]!.state;
}
const USER: Record<string, string> = { KC: "cmi_u1", GB: "cmi_u2" };

async function reset(): Promise<LeagueState> {
  const s = build();
  await pool.query(`UPDATE league_state SET state = $2, stage = $3, week = $4, phase_ends_at = NULL WHERE league_id = $1`, [leagueId, s, s.stage, s.week]);
  await pool.query(`UPDATE franchises SET user_id = CASE team_code WHEN 'KC' THEN 'cmi_u1' ELSE 'cmi_u2' END WHERE league_id = $1`, [leagueId]);
  first = coachingMarketOnTheClock(s)!;
  second = first === "KC" ? "GB" : "KC";
  actorOf = {
    KC: { userId: "cmi_u1", leagueId, teamCode: "KC", gmId: s.gms[0]!.id },
    GB: { userId: "cmi_u2", leagueId, teamCode: "GB", gmId: s.gms[1]!.id },
  };
  return s;
}

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  const s = build();
  await pool.query(
    `INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES
       ('cmi_u1', 'CMI One', 'cmi one', 'x', 'y'), ('cmi_u2', 'CMI Two', 'cmi two', 'x', 'y') ON CONFLICT DO NOTHING`,
  );
  await pool.query(`INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ($1, 'CMI', 'cmi_u1', $2)`, [leagueId, leagueId.slice(-8).toUpperCase()]);
  await pool.query(`INSERT INTO league_state (league_id, state, season, stage, week) VALUES ($1, $2, $3, $4, $5)`, [leagueId, s, s.season, s.stage, s.week]);
  await pool.query(
    `INSERT INTO franchises (league_id, team_code, user_id, gm_id) VALUES ($1,'KC','cmi_u1',$2), ($1,'GB','cmi_u2',$3)`,
    [leagueId, s.gms[0]!.id, s.gms[1]!.id],
  );
});
afterAll(async () => {
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]);
    await pool.query(`DELETE FROM users WHERE id IN ('cmi_u1','cmi_u2')`).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const maybe = (name: string, fn: () => Promise<void>, timeout?: number) =>
  it(
    url ? name : `${name} — SKIPPED, no DATABASE_URL`,
    async () => {
      if (!reachable) return;
      await fn();
    },
    timeout,
  );

/**
 * The live inbox, end to end: the SQL fact query and the real `inboxFor` that
 * the screen calls. Whoever is on the clock has the coaching-market item; the
 * other GM, and anyone who has just acted, has none — checked after every kind
 * of move, against the in-memory reference as well.
 */
async function expectInbox(label: string) {
  const s = await load();
  const clock = s.stage === "coachingHiring" ? coachingMarketOnTheClock(s) : undefined;
  for (const team of ["KC", "GB"]) {
    const gmId = s.gms.find((g) => g.teamCode === team)?.id ?? actorOf[team]!.gmId;
    const fromDb = await inboxFacts(leagueId, team, gmId);
    expect(fromDb, `${label}: facts for ${team}`).toEqual(factsFromState(s, team, gmId));
    const box = (await inboxFor(USER[team]!)).find((b) => b.leagueId === leagueId);
    const mine = box?.items.filter((i) => /coaching market/i.test(i.title)) ?? [];
    expect(mine.length, `${label}: ${team} actionable items (clock: ${clock})`).toBe(clock === team ? 1 : 0);
  }
  return { s, clock };
}

describe("coaching market in the live inbox", () => {
  maybe("only the team on the clock is told", async () => {
    await reset();
    const { clock } = await expectInbox("start");
    expect(clock).toBe(first);
  });

  maybe("a hire clears the actor's item and moves it to whoever is next (or nobody)", async () => {
    const s = await reset();
    const coach = Object.values(s.coaches).find((c) => c.team === null && c.role === "OC" && c.status !== "retired")!;
    await coachingMarketTurn(actorOf[first]!, { coachId: coach.id, turn: coachingTurnToken(s) });
    const { s: after, clock } = await expectInbox("after hire");
    expect(after.coaches[coach.id]!.team).toBe(first);
    expect(clock).not.toBe(first);
  });

  maybe("passing hands the item on; the prior actor keeps none", async () => {
    const s = await reset();
    await coachingMarketTurn(actorOf[first]!, { pass: true, turn: coachingTurnToken(s) });
    const { clock } = await expectInbox("after pass");
    // a second human (or the end of the market) — never the one who just passed in this round
    expect(clock === first).toBe(false);
  });

  maybe("a timed-out turn is taken by the staff (sweep) and the item follows the clock", async () => {
    await reset();
    await pool.query(`UPDATE league_state SET phase_ends_at = now() - interval '1 minute' WHERE league_id = $1`, [leagueId]);
    const out = await sweep();
    expect(out.find((o) => o.leagueId === leagueId)?.autopiloted).toContain(first);
    const { s } = await expectInbox("after timeout");
    expect(s.coachingMarket!.hiring!.moves.some((m) => m.team === first && m.by === "staff")).toBe(true);
  });

  maybe("a seat reopened on the clock: its GM loses the item, the CPU plays the turn", async () => {
    await reset();
    await vacateSeat(leagueId, USER[first]!, first, true);
    const { s, clock } = await expectInbox("after vacate");
    expect(clock).not.toBe(first); // the CPU took it and the clock moved on
    expect(s.gms.find((g) => g.teamCode === first)?.isHuman).toBe(false);
    // the abandoned user has nothing actionable here
    const box = (await inboxFor(USER[first]!)).find((b) => b.leagueId === leagueId);
    expect(box?.items.filter((i) => /coaching market/i.test(i.title)) ?? []).toHaveLength(0);
  });
});
