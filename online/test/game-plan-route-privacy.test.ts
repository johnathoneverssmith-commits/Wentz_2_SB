import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { cleanPlan } from "@/state/gamePlan.ts";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";

import { signSession } from "../src/auth.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The game plan over the real routes: a member's pull carries their own plan and nobody else's, a
 * stranger gets nothing, a commissioner with no team has no plan to see and no preview to run, the
 * preseason lab cannot be moved by the other person's private plan, and none of this touches the
 * authoritative stored plans. Needs a database (skipped, and said so, without one).
 */
const A_PLAN = cleanPlan({ blitz: 55, passRate: -7 });
const B_PLAN = cleanPlan({ blitz: -80, passRate: 15, qbRun: 100, fourthOpp: 100 });
const B_PLAN_2 = cleanPlan({ blitz: 100, passRate: -15, p11: 30, p12: 40, p13: 30 });

describe("game plans over the routes", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const users = { comm: `gp_comm_${stamp}`, a: `gp_a_${stamp}`, b: `gp_b_${stamp}`, stranger: `gp_x_${stamp}` };
  let reachable = false;
  let leagueId = "";
  let baseUrl = "";
  let teamA = "KC";
  let teamB = "";

  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    for (const u of Object.values(users)) {
      await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    }
    leagueId = (await createOnlineLeague(users.comm, { name: "Plan Privacy", humanSlots: 3 })).leagueId;
    // KC's first preseason opponent, found from the schedule the league will be given, becomes the other person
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
      return { result: null, state };
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
      for (const u of Object.values(users)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    }, 240_000);
  const cookie = (u: string) => ({ cookie: `sid=${signSession(u)}`, "content-type": "application/json" });
  const pull = (u: string) => fetch(`${baseUrl}/leagues/${leagueId}`, { headers: cookie(u) });
  const save = (u: string, plan: unknown) => fetch(`${baseUrl}/leagues/${leagueId}/actions/gameplan`, { method: "POST", headers: cookie(u), body: JSON.stringify({ plan }) });
  const preview = (u: string) => fetch(`${baseUrl}/leagues/${leagueId}/plan-preview`, { method: "POST", headers: cookie(u), body: JSON.stringify({ plan: { blitz: 40, passRate: -5 } }) });
  const plansIn = async (u: string) => ((await (await pull(u)).json()) as { state: LeagueState }).state.gamePlans ?? {};

  maybe("each person saves their own plan, and a pull carries only their own", async () => {
    expect((await save(users.a, A_PLAN)).status).toBe(200);
    expect((await save(users.b, B_PLAN)).status).toBe(200);
    expect(await plansIn(users.a)).toEqual({ [teamA]: A_PLAN });
    expect(await plansIn(users.b)).toEqual({ [teamB]: B_PLAN });
    // the authoritative league keeps both
    const raw = (await readLeague(leagueId))!.state;
    expect(raw.gamePlans).toEqual({ [teamA]: A_PLAN, [teamB]: B_PLAN });
  });

  maybe("a stranger gets nothing, and a commissioner with no team has no plan to read or preview to run", async () => {
    expect((await pull(users.stranger)).status).toBe(403);
    expect((await preview(users.stranger)).status).toBe(403);
    const comm = (await pull(users.comm));
    if (comm.status === 200) expect(((await comm.json()) as { state: LeagueState }).state.gamePlans ?? {}).toEqual({});
    expect((await preview(users.comm)).status).toBe(403);
  });

  maybe("the preseason lab's answer for A does not move when B rewrites their private plan", async () => {
    const first = await preview(users.a);
    expect(first.status).toBe(200);
    const a1 = (await first.json()) as { preview: Record<string, unknown> };
    expect(a1.preview.opponent).toBe(teamB);
    expect((await save(users.b, B_PLAN_2)).status).toBe(200);
    const a2 = (await (await preview(users.a)).json()) as { preview: Record<string, unknown> };
    const strip = (p: Record<string, unknown>) => ({ ...p, snapshot: undefined });
    expect(strip(a2.preview)).toEqual(strip(a1.preview));
    // B's saved plan really did change in the authoritative league, so the answer was not simply stale
    expect((await readLeague(leagueId))!.state.gamePlans![teamB]).toEqual(B_PLAN_2);
  });

  maybe("no pull carries a stored game's plans, whoever asks and whatever the teams' control is now", async () => {
    const plans = { home: A_PLAN, away: B_PLAN };
    const past = (id: string, home: string, away: string) =>
      ({ id, week: 1, phase: "REG", homeTeam: home, awayTeam: away, played: true, homeScore: 3, awayScore: 0, plans, season: 2025 }) as never;
    await withLeague(leagueId, async (loaded) => {
      const state = loaded.state as LeagueState;
      // last season's games, visible to everyone: the two people, and two CPU teams
      state.gameArchive = [past("old-ab", teamA, teamB), past("old-cpu", "BUF", "MIA")];
      return { result: null, state };
    });
    for (const u of [users.a, users.b, users.comm]) {
      const res = await pull(u);
      if (res.status !== 200) continue; // a commissioner with no team may be refused (asserted above)
      const { state } = (await res.json()) as { state: LeagueState };
      const archive = state.gameArchive ?? [];
      expect(archive.map((g) => g.id).sort()).toEqual(["old-ab", "old-cpu"]); // the games are there, so an absent plan means something
      expect(archive.filter((g) => g.plans)).toEqual([]);
      expect(state.games.filter((g) => g.plans)).toEqual([]);
    }
    // the stored league keeps them: the replay needs them
    expect((await readLeague(leagueId))!.state.gameArchive!.every((g) => g.plans)).toBe(true);
  });

  maybe("a person's own plan stays theirs to read and rewrite after others have changed theirs", async () => {
    expect(await plansIn(users.a)).toEqual({ [teamA]: A_PLAN });
    expect(await plansIn(users.b)).toEqual({ [teamB]: B_PLAN_2 });
  });
});
