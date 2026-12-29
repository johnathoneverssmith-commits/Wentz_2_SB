/**
 * A seeded two-GM league on a real PostgreSQL, for the betting suites that need their own (gates, activation, locking).
 * Synthetic accounts only; everything is removed at the end. `restore()` puts the league and every betting row back.
 */
import { MockSimulationService } from "@/sim/MockSimulationService";
import type { LeagueState } from "@/domain";
import { emptyReveal } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";

import { setPrerequisitesForTest, type Prerequisite } from "../../src/betting/prerequisites.js";
import { quoteBet } from "../../src/betting/service.js";
import { placeTurn } from "./betting-turn.js";
import { pool, readLeague, withLeague } from "../../src/db.js";
import { claimTeam, createOnlineLeague } from "../../src/leagues.js";
import { requireDatabaseInCi, type prepareDatabase } from "../requireDatabase.js";

export const allPrerequisites = async (): Promise<Prerequisite[]> => [
  { id: "private_randomness_module", label: "Private per-league randomness (#152)", ok: true, detail: "test" },
  { id: "private_randomness_league", label: "This league plays under its own secret", ok: true, detail: "test" },
  { id: "precompute_interface", label: "Precompute interface (#155)", ok: true, detail: "test" },
];

export interface Fixture {
  reachable: boolean;
  leagueId: string;
  users: { a: string; b: string; out: string };
  aTeam: string;
  bTeam: string;
  aGm: string;
  baseline: string;
  mutate: (change: (s: LeagueState) => void) => Promise<unknown>;
  restore: () => Promise<void>;
  raw: () => Promise<LeagueState>;
  bet: (user: string, legs: unknown[], stake?: number, key?: string) => Promise<{ q: Awaited<ReturnType<typeof quoteBet>>; placed: Awaited<ReturnType<typeof placeTurn>> }>;
  idem: () => string;
  snapshot: (user: string) => Promise<{ available: string; reserved: string; settled_net: string; ledger: number; bets: number } | null>;
  teardown: () => Promise<void>;
}

/** `prepare` is the suite's own `prepareDatabase` (the shared helper that only connects and checks the schema): each suite passes it in. */
export async function makeFixture(tag: string, prepare: typeof prepareDatabase): Promise<Fixture> {
  const stamp = Date.now();
  const f = { reachable: false, leagueId: "", users: { a: `${tag}_a_${stamp}`, b: `${tag}_b_${stamp}`, out: `${tag}_out_${stamp}` }, aTeam: "GB", bTeam: "KC", aGm: "", baseline: "" } as Fixture;
  process.env.BETTING_ENABLED = "1"; // the server's switch is off by default, under test too
  setPrerequisitesForTest(allPrerequisites);
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  if (!url) {
    requireDatabaseInCi("DATABASE_URL is not set");
    return f;
  }
  const attempt = await prepare(pool);
  f.reachable = attempt.reachable;
  if (!attempt.reachable) {
    requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    return f;
  }
  for (const u of Object.values(f.users)) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  f.leagueId = (await createOnlineLeague(f.users.a, { name: `Betting ${tag}`, humanSlots: 2 })).leagueId;
  f.aGm = (await claimTeam(f.leagueId, f.users.a, f.aTeam)).gmId;
  await claimTeam(f.leagueId, f.users.b, f.bTeam);
  f.mutate = (change) => withLeague(f.leagueId, async ({ state }) => (change(state), { result: null, state, events: [] }));
  await f.mutate((s) => {
    fillRosterGaps(s);
    const sim = new MockSimulationService();
    if (!s.schedule?.length) s.schedule = sim.generateSchedule(s.season, Object.keys(s.teams));
    s.stage = "preseason";
    s.reveal = emptyReveal();
    s.games = s.games.filter((g) => g.phase !== "REG");
  });
  f.baseline = JSON.stringify((await readLeague(f.leagueId))!.state);
  f.raw = async () => (await readLeague(f.leagueId))!.state;
  f.restore = async () => {
    for (const t of ["betting_claims", "betting_drafts", "betting_market_locks", "betting_team_exclusions", "betting_game_voids", "bets", "points_ledger", "points_accounts"]) await pool.query(`DELETE FROM ${t} WHERE league_id = $1`, [f.leagueId]);
    await pool.query(`UPDATE franchises SET user_id = CASE team_code WHEN $2 THEN $3 WHEN $4 THEN $5 ELSE user_id END WHERE league_id = $1 AND team_code IN ($2, $4)`, [f.leagueId, f.aTeam, f.users.a, f.bTeam, f.users.b]);
    await withLeague(f.leagueId, async () => ({ result: null, state: JSON.parse(f.baseline) as LeagueState, events: [] }), { allowWhilePaused: true });
  };
  let n = 0;
  f.idem = () => `k-${stamp}-${++n}-${Math.random().toString(36).slice(2)}`;
  f.bet = async (user, legs, stake = 50, key = f.idem()) => {
    const q = await quoteBet(f.leagueId, user, { legs, stake });
    return { q, placed: await placeTurn(f.leagueId, user, { token: q.token, key }) };
  };
  f.snapshot = async (user) => {
    const a = await pool.query(`SELECT available, reserved, settled_net FROM points_accounts WHERE league_id=$1 AND user_id=$2`, [f.leagueId, user]);
    if (!a.rows[0]) return null;
    const l = await pool.query(`SELECT count(*)::int AS n FROM points_ledger WHERE league_id=$1 AND user_id=$2`, [f.leagueId, user]);
    const b = await pool.query(`SELECT count(*)::int AS n FROM bets WHERE league_id=$1 AND user_id=$2`, [f.leagueId, user]);
    return { ...a.rows[0], ledger: l.rows[0].n, bets: b.rows[0].n };
  };
  f.teardown = async () => {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [f.leagueId]).catch(() => {});
    for (const u of Object.values(f.users)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  };
  return f;
}
