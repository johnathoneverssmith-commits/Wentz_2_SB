import { spawn } from "node:child_process";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { COACH_ROLES, type LeagueState } from "@/domain";
import {
  auditCoachOwnership,
  beginCoachingHiring,
  coachingMarketOnTheClock,
  isMarketDelegated,
  delegateMarketTurns,
  openCoachingMarket,
  runCoachingCpuTurns,
} from "@/state/coachingMarket.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";

import { delegateMarket, resumeMarket } from "../src/actions.js";
import { pool } from "../src/db.js";
import type { Actor } from "../src/decide.js";
import { inboxFor } from "../src/inbox.js";
import { sweep } from "../src/phases.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A human's DELEGATED coaching-market action (hand the turns to the staff / take them back) arriving from one server
 * process at the same moment the deadline sweep runs in another, on an expired clock. Whatever the arrival order, the
 * league must end exactly where one of the two SERIAL orders (sweep then action, action then sweep) would leave it
 * — never a hybrid, never a stale write over a newer one. Real concurrent connections; needs PostgreSQL.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const leagueId = `cds_${stamp}`;
const users = [`cds_u1_${stamp}`, `cds_u2_${stamp}`] as const;
let actors: Record<string, Actor> = {};

function build(preDelegated: boolean): { state: LeagueState; first: string; second: string } {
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
  const first = coachingMarketOnTheClock(s)!;
  const second = first === "KC" ? "GB" : "KC";
  if (preDelegated) delegateMarketTurns(s, second);
  return { state: s, first, second };
}

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  if (process.env.DB_POOL_MAX === "1") throw new Error("This suite needs real concurrent connections; do not set DB_POOL_MAX=1.");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  const { state: s } = build(false);
  for (const u of users) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y')`, [u]);
  await pool.query(`INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ($1, 'CDS', $2, $3)`, [leagueId, users[0], leagueId.slice(-8).toUpperCase()]);
  await pool.query(`INSERT INTO league_state (league_id, state, season, stage, week) VALUES ($1, $2, $3, $4, $5)`, [leagueId, s, s.season, s.stage, s.week]);
  await pool.query(`INSERT INTO franchises (league_id, team_code, user_id, gm_id) VALUES ($1,'KC',$2,$3), ($1,'GB',$4,$5)`, [
    leagueId, users[0], s.gms[0]!.id, users[1], s.gms[1]!.id,
  ]);
  actors = {
    KC: { userId: users[0], leagueId, teamCode: "KC", gmId: s.gms[0]!.id },
    GB: { userId: users[1], leagueId, teamCode: "GB", gmId: s.gms[1]!.id },
  };
});
afterAll(async () => {
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

interface Outcome {
  state: LeagueState;
  version: number;
  freshClock: boolean;
  inbox: unknown;
}
async function outcome(base: number): Promise<Outcome> {
  const r = await pool.query<{ state: LeagueState; version: string; fresh: boolean }>(
    `SELECT state, version, phase_ends_at > clock_timestamp() AS fresh FROM league_state WHERE league_id = $1`,
    [leagueId],
  );
  const row = r.rows[0]!;
  const inbox = [];
  for (const u of users) inbox.push((await inboxFor(u)).filter((i) => i.leagueId === leagueId).map((i) => ({ team: i.teamCode, stage: i.stage, items: i.items })));
  return { state: row.state, version: Number(row.version) - base, freshClock: row.fresh, inbox };
}
async function seed(s: LeagueState): Promise<number> {
  const r = await pool.query<{ version: string }>(
    `UPDATE league_state SET state = $2, stage = $3, week = $4, version = version + 1, phase_ends_at = now() - interval '1 minute'
      WHERE league_id = $1 RETURNING version`,
    [leagueId, JSON.stringify(s), s.stage, s.week],
  );
  return Number(r.rows[0]!.version);
}
const act = (kind: "delegate" | "resume", team: string) => (kind === "delegate" ? delegateMarket(actors[team]!) : resumeMarket(actors[team]!));
const key = (o: Outcome) => JSON.stringify({ state: o.state, version: o.version, inbox: o.inbox });

function child(kind: string, team: string, startAt: number): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ["--import", "tsx", "test/helpers/delegation-child.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json", START_AT: String(startAt), NODE_ENV: "development", ACTION: kind, ACTOR: JSON.stringify(actors[team]) },
    });
    let out = "";
    c.stdout.on("data", (d: Buffer) => (out += d));
    c.stderr.on("data", (d: Buffer) => (out += d));
    c.on("close", () => resolve(out));
  });
}

const scenarios: { name: string; kind: "delegate" | "resume"; who: "first" | "second"; preDelegated: boolean }[] = [
  { name: "the team on the clock hands its turns to the staff", kind: "delegate", who: "first", preDelegated: false },
  { name: "the team off the clock hands its turns to the staff", kind: "delegate", who: "second", preDelegated: false },
  { name: "a delegated team off the clock takes its turns back", kind: "resume", who: "second", preDelegated: true },
];
// the child waits for START_AT; the sweep starts `offset` ms after it (negative: before)
const offsets = [-120, -40, -10, 0, 10, 40, 120];

describe("a delegated coaching action against a sweep, from two processes", () => {
  for (const sc of scenarios) {
    it(
      url ? `${sc.name}: serial-equivalent at every arrival offset` : `${sc.name} — SKIPPED, no DATABASE_URL`,
      async () => {
        if (!reachable) return;
        const { state: start, first, second } = build(sc.preDelegated);
        const team = sc.who === "first" ? first : second;
        const startVersion = await seed(start);
        // the two serial references, run in this process on the same starting row
        await sweep();
        await act(sc.kind, team).catch(() => {});
        const sweepThenAction = await outcome(startVersion);
        const base2 = await seed(start);
        await act(sc.kind, team).catch(() => {});
        await sweep();
        const actionThenSweep = await outcome(base2);
        const accepted = [sweepThenAction, actionThenSweep];
        // not vacuous: the sweep really acts on this expired clock, so the two orders are distinguishable from "nothing happened"
        const startMoves = start.coachingMarket!.hiring!.moves.length;
        expect(sweepThenAction.state.coachingMarket!.hiring!.moves.length, "the sweep took a turn").toBeGreaterThan(startMoves);
        for (const ref of accepted) expect(ref.version).toBeGreaterThan(0);

        for (const offset of offsets) {
          const v0 = await seed(start);
          const startAt = Date.now() + 2500;
          const kid = child(sc.kind, team, startAt);
          await new Promise((r) => setTimeout(r, Math.max(0, startAt + offset - Date.now())));
          await sweep();
          const out = await kid;
          expect(out, out).toMatch(/DONE (ok|refused)/);
          const o = await outcome(v0);
          const label = `${sc.name} @${offset}ms`;
          const matched = accepted.findIndex((ref) => key(ref) === key(o));
          expect(matched, `${label}: league_state is neither serial order\n${out}`).toBeGreaterThanOrEqual(0);
          expect(o.version, label).toBeGreaterThan(0);
          // one hire per slot, no coach with two owners, no double-spent turn
          expect(auditCoachOwnership(o.state), label).toEqual([]);
          const moves = o.state.coachingMarket!.hiring!.moves;
          expect(new Set(moves.map((m) => JSON.stringify(m))).size, `${label}: a move was recorded twice`).toBe(moves.length);
          // delegation flag is what the action asked for (the sweep never flips it)
          if (!o.state.coachingMarket!.hiring!.complete || sc.kind === "resume") {
            expect(isMarketDelegated(o.state, team), label).toBe(sc.kind === "delegate");
          }
          // the next team (or the next stage) has a fresh clock, never the stale expired one
          expect(o.freshClock, `${label}: stale clock left behind`).toBe(true);
        }
      },
      120_000,
    );
  }
});
