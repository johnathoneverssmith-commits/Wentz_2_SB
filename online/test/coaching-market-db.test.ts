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
const leagueId = `cm_${Date.now()}`;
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
async function reset(): Promise<LeagueState> {
  const s = build();
  await pool.query(`UPDATE league_state SET state = $2, stage = $3, week = $4 WHERE league_id = $1`, [leagueId, s, s.stage, s.week]);
  first = coachingMarketOnTheClock(s)!;
  second = first === "KC" ? "GB" : "KC";
  actorOf = {
    KC: { userId: "cm_u1", leagueId, teamCode: "KC", gmId: s.gms[0]!.id },
    GB: { userId: "cm_u2", leagueId, teamCode: "GB", gmId: s.gms[1]!.id },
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
       ('cm_u1', 'CM One', 'cm one', 'x', 'y'), ('cm_u2', 'CM Two', 'cm two', 'x', 'y') ON CONFLICT DO NOTHING`,
  );
  await pool.query(`INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ($1, 'CM', 'cm_u1', $2)`, [leagueId, leagueId.slice(-8).toUpperCase()]);
  await pool.query(`INSERT INTO league_state (league_id, state, season, stage, week) VALUES ($1, $2, $3, $4, $5)`, [leagueId, s, s.season, s.stage, s.week]);
  await pool.query(
    `INSERT INTO franchises (league_id, team_code, user_id, gm_id) VALUES ($1,'KC','cm_u1',$2), ($1,'GB','cm_u2',$3)`,
    [leagueId, s.gms[0]!.id, s.gms[1]!.id],
  );
});
afterAll(async () => {
  if (reachable) await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]);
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

const humanHires = (s: LeagueState, team: string) => s.coachingMarket!.hiring!.moves.filter((m) => m.team === team && m.kind === "hire");
const spareOf = (s: LeagueState, role: string) => Object.values(s.coaches).find((c) => c.team === null && c.status !== "retired" && c.role === role)!;

describe("coaching market, simultaneous requests", () => {
  maybe("two identical hires from the team on the clock: one wins, one is refused, one turn is spent", async () => {
    const s = await reset();
    const coach = spareOf(s, "OC");
    const turn = coachingTurnToken(s);
    const before = s.coachingMarket!.hiring!.moves.length;
    const out = await Promise.allSettled([
      coachingMarketTurn(actorOf[first]!, { coachId: coach.id, turn }),
      coachingMarketTurn(actorOf[first]!, { coachId: coach.id, turn }),
    ]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const lost = out.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ActionError);
    const after = await load();
    expect(after.coaches[coach.id]!.team).toBe(first);
    expect(humanHires(after, first)).toHaveLength(1);
    // exactly one human turn was spent (plus whatever CPU turns followed it)
    expect(after.coachingMarket!.hiring!.moves.filter((m, i) => i >= before && m.team === first)).toHaveLength(1);
    expect(auditCoachOwnership(after)).toEqual([]);
  });

  maybe("many repeated passes with the same turn token advance the market once", async () => {
    const s = await reset();
    const turn = coachingTurnToken(s);
    const before = s.coachingMarket!.hiring!.moves.length;
    const out = await Promise.allSettled([0, 1, 2, 3].map(() => coachingMarketTurn(actorOf[first]!, { pass: true, turn })));
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const after = await load();
    expect(after.coachingMarket!.hiring!.moves.slice(before).filter((m) => m.team === first)).toHaveLength(1);
  });

  maybe("both GMs after the same coach at once: the clock decides, he has one owner", async () => {
    const s = await reset();
    const coach = spareOf(s, "HC");
    const turn = coachingTurnToken(s);
    const out = await Promise.allSettled([
      coachingMarketTurn(actorOf[second]!, { coachId: coach.id, turn }),
      coachingMarketTurn(actorOf[first]!, { coachId: coach.id, turn }),
    ]);
    const after = await load();
    // the team on the clock got him; the other was refused (not its turn, or he was gone)
    expect(after.coaches[coach.id]!.team).toBe(first);
    expect(out.filter((o) => o.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(auditCoachOwnership(after)).toEqual([]);
    expect(Object.values(after.coaches).filter((c) => c.id === coach.id)).toHaveLength(1);
  });

  maybe("a request made for an earlier turn is refused even from the right team", async () => {
    const s = await reset();
    const stale = coachingTurnToken(s);
    await coachingMarketTurn(actorOf[first]!, { pass: true, turn: stale });
    // the clock goes round to this team again (or on); a delayed repeat of the old click must not act
    await expect(coachingMarketTurn(actorOf[first]!, { pass: true, turn: stale })).rejects.toBeInstanceOf(ActionError);
  });

  maybe("a token captured in an earlier offseason is refused in a later market at the same round and turn, through the real path", async () => {
    const s = await reset();
    const old = coachingTurnToken(s);
    const coach = spareOf(s, "OC");
    // the next year's market, in the identical position: same round, turn, team on the clock, same coach available
    s.coachingMarket!.season += 1;
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [leagueId, s]);
    await expect(coachingMarketTurn(actorOf[first]!, { coachId: coach.id, turn: old })).rejects.toThrow(/earlier turn/);
    await expect(coachingMarketTurn(actorOf[first]!, { pass: true, turn: old })).rejects.toThrow(/earlier turn/);
    await expect(coachingMarketTurn(actorOf[first]!, { pass: true })).rejects.toThrow(/earlier turn/);
    const mid = await load();
    expect(mid.coaches[coach.id]!.team).toBeNull();
    expect(mid.coachingMarket!.hiring!.moves.length).toBe(s.coachingMarket!.hiring!.moves.length);
    // the current token still works, once
    const now = coachingTurnToken(mid);
    expect(now).not.toBe(old);
    await coachingMarketTurn(actorOf[first]!, { coachId: coach.id, turn: now });
    expect((await load()).coaches[coach.id]!.team).toBe(first);
  });

  maybe("a team that is not on the clock, or whose seat is someone else's, is refused", async () => {
    await reset();
    await expect(coachingMarketTurn(actorOf[second]!, { pass: true })).rejects.toThrow(/turn|seat/i);
    // a user who does not hold the seat
    await expect(coachingMarketTurn({ ...actorOf[first]!, userId: actorOf[second]!.userId }, { pass: true })).rejects.toThrow(/seat/i);
  });

  maybe("the same hire from separate server processes: the row lock, not the in-process queue, orders them", async () => {
    const s = await reset();
    const coach = spareOf(s, "DC");
    const startAt = Date.now() + 2500;
    const run = () =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, ["--import", "tsx", "test/helpers/coaching-turn-child.ts"], {
          cwd: new URL("..", import.meta.url).pathname,
          env: {
            ...process.env,
            START_AT: String(startAt),
            LEAGUE: leagueId,
            ACTOR_USER: actorOf[first]!.userId,
            ACTOR_TEAM: first,
            ACTOR_GM: actorOf[first]!.gmId,
            COACH: coach.id,
            TURN: coachingTurnToken(s),
            DB_POOL_MAX: "2",
          },
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.on("close", () => resolve(out));
      });
    const results = await Promise.all([run(), run(), run()]);
    expect(results.filter((r) => r.includes("RESULT ok"))).toHaveLength(1);
    expect(results.filter((r) => r.includes("RESULT refused"))).toHaveLength(2);
    const after = await load();
    expect(after.coaches[coach.id]!.team).toBe(first);
    expect(humanHires(after, first)).toHaveLength(1);
    expect(auditCoachOwnership(after)).toEqual([]);
  }, 60_000);
});
