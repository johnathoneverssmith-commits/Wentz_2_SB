import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal, markRevealed } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";

import { signSession } from "../src/auth.js";
import { simulateBlock } from "../src/blocks.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

describe("a GM who has watched nothing cannot forecast unrevealed results from their pull", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const users = { a: `rf_a_${stamp}`, b: `rf_b_${stamp}` };
  let reachable = false;
  let leagueId = "";
  let baseUrl = "";
  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`no db: ${attempt.failure}`);
    for (const u of Object.values(users)) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    leagueId = (await createOnlineLeague(users.a, { name: "Forecast", humanSlots: 2 })).leagueId;
    await claimTeam(leagueId, users.a, "GB");
    await claimTeam(leagueId, users.b, "KC");
    await withLeague(leagueId, async ({ state }) => {
      fillRosterGaps(state);
      if (!state.schedule?.length) state.schedule = new MockSimulationService().generateSchedule(state.season, Object.keys(state.teams));
      state.stage = "regularSeason";
      state.reveal = emptyReveal();
      simulateBlock(state, "REG", 1, 3);
      return { result: null, state, events: [] };
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  afterAll(async () => {
    if (reachable) {
      await new Promise<void>((r) => server.close(() => r()));
      await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
      for (const u of Object.values(users)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });
  it("forecast", async () => {
    if (!reachable) return;
    const pulled = ((await (await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: { cookie: `sid=${signSession(users.a)}` } })).json()) as { state: LeagueState }).state;
    const raw = (await readLeague(leagueId))!.state;
    expect(pulled.games.filter((g) => g.played)).toHaveLength(0); // nothing watched, nothing revealed
    const local = structuredClone(pulled);
    local.games = []; // the schedule is public; the results are what we are trying to forecast
    simulateBlock(local, "REG", 1, 3);
    let same = 0, total = 0, humanSame = 0, humanTotal = 0;
    for (const g of raw.games.filter((x) => x.played)) {
      const m = local.games.find((x) => x.id === g.id) ?? local.games.find((x) => x.week === g.week && x.homeTeam === g.homeTeam && x.awayTeam === g.awayTeam);
      const human = ["GB", "KC"].includes(g.homeTeam) || ["GB", "KC"].includes(g.awayTeam);
      total++; if (human) humanTotal++;
      if (m && m.homeScore === g.homeScore && m.awayScore === g.awayScore) { same++; if (human) humanSame++; }
    }
    // Every input is public (rosters, depth, staffs, CPU plans, the schedule) and the game engine is the shared one. Only
    // the dice kept it from being a forecast; the dice are now the league's secret, so a local run is another season.
    expect(total).toBeGreaterThan(40);
    expect(same / total, "exact scores reproduced from the pull alone").toBeLessThan(0.15);
    expect(humanSame / Math.max(1, humanTotal)).toBeLessThan(0.5);
    // the stored results themselves are the league's own, and the broadcast route still replays them exactly
    const watched = raw.games.find((g) => g.played)!;
    expect(watched.seedKeyed).toBe(true);
    // watching it replays it exactly: the server rebuilds the play-by-play from its own secret
    await withLeague(leagueId, async ({ state }) => {
      markRevealed(state, state.gms.find((g) => g.teamCode === "GB")!.id, "REG", 3);
      return { result: null, state, events: [] };
    });
    for (const g of raw.games.filter((x) => x.played && x.phase === "REG").slice(0, 6)) {
      const res = await fetch(`${baseUrl}/leagues/${leagueId}/games/${g.id}/broadcast`, { headers: { cookie: `sid=${signSession(users.a)}` } });
      expect(res.status).toBe(200);
      const { broadcast } = (await res.json()) as { broadcast: { finalScore: [number, number] } };
      expect(broadcast.finalScore, g.id).toEqual([g.homeScore, g.awayScore]);
    }
  });
});
