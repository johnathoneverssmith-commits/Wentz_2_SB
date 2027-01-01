import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { openCoachingMarket } from "@/state/coachingMarket.ts";
import { cleanPlan } from "@/state/gamePlan.ts";
import { emptyReveal } from "@/state/reveal.ts";

import { revealThrough } from "../src/actions.js";
import { signSession } from "../src/auth.js";
import { regenerateBroadcast, simulateBlock } from "../src/blocks.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { readHiddenKey, withHiddenDraws } from "../src/hiddenDraws.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A league pull is a per-request copy: whatever a pull hides or reshapes, the stored results keep
 * the staff snapshots (and plans) the replay is derived from, the snapshots reach the client on
 * revealed and archived games, and a replay of every stored game stays the same game after the
 * coaches change, age, retire and leave the collection. Written to hold with or without a plan
 * privacy layer on the pull (a separate change strips `plans` from it): it never asserts about
 * what the pull does with `plans`, only that the stored copy is untouched.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const stamp = Date.now();
const users = { comm: `ps_c_${stamp}`, a: `ps_a_${stamp}`, b: `ps_b_${stamp}` };
let reachable = false;
let leagueId = "";
/** games are played under the league's secret, so a replay is given it, as the broadcast route does */
let hiddenKey: Buffer | null = null;
const replay = (state: LeagueState, id: string) =>
  hiddenKey ? withHiddenDraws(hiddenKey, () => regenerateBroadcast(state, id)) : regenerateBroadcast(state, id);
let baseUrl = "";
const teamA = "KC";
let teamB = "";
const PLAN_A = cleanPlan({ blitz: 55, passRate: -7 });
const PLAN_B = cleanPlan({ blitz: -80, passRate: 15 });

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of Object.values(users)) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1,$1,$1,'x','y') ON CONFLICT DO NOTHING`, [u]);
  }
  leagueId = (await createOnlineLeague(users.comm, { name: "Pull staffs", humanSlots: 3 })).leagueId;
  const s0 = (await readLeague(leagueId))!.state;
  const schedule = new MockSimulationService().generateSchedule(s0.season, Object.keys(s0.teams));
  const g = schedule.filter((x) => x.phase === "PRE" && (x.homeTeam === teamA || x.awayTeam === teamA)).sort((x, y) => x.week - y.week)[0]!;
  teamB = g.homeTeam === teamA ? g.awayTeam : g.homeTeam;
  await claimTeam(leagueId, users.a, teamA);
  await claimTeam(leagueId, users.b, teamB);
  await withLeague(leagueId, async (loaded) => {
    const state = loaded.state as LeagueState;
    state.schedule = schedule;
    state.stage = "preseason";
    state.week = 1;
    state.reveal = emptyReveal();
    state.gamePlans = { ...(state.gamePlans ?? {}), [teamA]: PLAN_A, [teamB]: PLAN_B };
    simulateBlock(state, "PRE", 1, 1);
    return { result: null, state };
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 240_000);

afterAll(async () => {
  if (reachable) {
    await new Promise<void>((r) => server.close(() => r()));
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of Object.values(users)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const pull = async (u: string) =>
  ((await (await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: { cookie: `sid=${signSession(u)}` } })).json()) as { state: LeagueState }).state;

it(
  url ? "pulls carry the staff snapshots, leave the stored results alone, and replays survive coach churn" : "pulls carry the staff snapshots — SKIPPED, no DATABASE_URL",
  async () => {
    if (!reachable) return;
    const raw = (await readLeague(leagueId))!.state;
    const pre = raw.games.filter((g) => g.phase === "PRE");
    expect(pre.length).toBeGreaterThan(10);
    expect(pre.every((g) => g.plans && g.staffs)).toBe(true);
    // a past season's copy of some of them
    await withLeague(leagueId, async (l) => {
      const st = l.state as LeagueState;
      st.gameArchive = structuredClone(pre.slice(0, 3)).map((g) => ({ ...g, season: 2025 })) as never;
      return { result: null, state: st };
    });
    const byId = (gs: typeof pre, k: "plans" | "staffs") => Object.fromEntries(gs.map((g) => [g.id, g[k]]));
    const storedPlans = byId(pre, "plans");
    const storedStaffs = byId(pre, "staffs");
    hiddenKey = await readHiddenKey(pool, leagueId);
    const before = pre.map((g) => JSON.stringify(replay(raw, g.id)));

    // each GM watches the block, so the pull carries real results
    for (const [u, team] of [[users.a, teamA], [users.b, teamB]] as const) {
      const gmId = raw.gms.find((g) => g.teamCode === team)!.id;
      for (const w of [1, 2, 3]) await revealThrough({ userId: u, leagueId, teamCode: team, gmId }, w).catch(() => undefined);
    }
    for (const u of [users.a, users.b]) {
      const s = await pull(u);
      const shown = s.games.filter((g) => g.played);
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.every((g) => g.staffs?.home.headCoach.name && g.staffs.away.oc.name)).toBe(true);
      expect((s.gameArchive ?? []).length).toBe(3);
      expect((s.gameArchive ?? []).every((g) => g.staffs)).toBe(true);
    }

    // the stored league is exactly as it was
    const after = (await readLeague(leagueId))!.state;
    const preAfter = after.games.filter((g) => g.phase === "PRE");
    expect(byId(preAfter, "plans")).toEqual(storedPlans);
    expect(byId(preAfter, "staffs")).toEqual(storedStaffs);

    // coaches move, age, retire, and finally leave the collection: every replay is the same game
    const staffed = Object.values(after.coaches).filter((c) => c.team);
    const teams = staffed.map((c) => c.team);
    staffed.forEach((c, i) => {
      c.team = teams[(i + 5) % teams.length]!;
    });
    const season = after.season;
    for (let i = 0; i < 6; i++) {
      after.season += 1;
      openCoachingMarket(after);
    }
    after.season = season;
    expect(preAfter.map((g) => JSON.stringify(replay(after, g.id)))).toEqual(before);
    for (const id of Object.keys(after.coaches)) delete after.coaches[id];
    expect(preAfter.map((g) => JSON.stringify(replay(after, g.id)))).toEqual(before);
  },
  300_000,
);
