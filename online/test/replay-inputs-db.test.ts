import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";

import { revealThrough } from "../src/actions.js";
import { signSession } from "../src/auth.js";
import { simulateBlock } from "../src/blocks.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Stored replay inputs, end to end on a real database: the broadcast a member is served is the same game after the
 * league has moved on and after a server restart (a new process), and no client response ever carries the inputs.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const stamp = Date.now();
const users = { comm: `ri_c_${stamp}`, a: `ri_a_${stamp}`, b: `ri_b_${stamp}`, outsider: `ri_o_${stamp}` };
let reachable = false;
let leagueId = "";
let baseUrl = "";
const teamA = "KC";
let teamB = "";

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of Object.values(users)) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1,$1,$1,'x','y') ON CONFLICT DO NOTHING`, [u]);
  }
  leagueId = (await createOnlineLeague(users.comm, { name: "Replay inputs", humanSlots: 3 })).leagueId;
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
    fillRosterGaps(state); // a league that has not drafted yet has no players: give every team a roster to be replayed
    simulateBlock(state, "PRE", 1, 3);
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

const get = async (u: string, path: string) => {
  const r = await fetch(`${baseUrl}${path}`, { headers: { cookie: `sid=${signSession(u)}` } });
  return { status: r.status, text: await r.text() };
};
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function childReplay(ids: string[]): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["--import", "tsx", "test/helpers/replay-child.ts"], {
      env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.json", NODE_ENV: "development", LEAGUE_ID: leagueId, GAME_IDS: JSON.stringify(ids) },
      cwd: new URL("..", import.meta.url).pathname,
    });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", () => {
      const m = /REPLAYED (.*)/.exec(out);
      return m ? resolve(JSON.parse(m[1]!)) : reject(new Error(`child failed: ${out} ${err}`));
    });
  });
}

it(
  url ? "a member's replay is the same game after the league moves on and after a restart; no response carries the inputs" : "stored replay inputs — SKIPPED, no DATABASE_URL",
  async () => {
    if (!reachable) return;
    const raw = (await readLeague(leagueId))!.state;
    const mine = raw.games.filter((g) => g.homeTeam === teamA || g.awayTeam === teamA).map((g) => g.id);
    const unseen = raw.games.find((g) => g.week === 3)!; // the block's third week is not yet watched
    expect(raw.games.every((g) => g.replayInputs)).toBe(true);
    const gmA = raw.gms.find((g) => g.teamCode === teamA)!.id;
    const gm = { userId: users.a, leagueId, teamCode: teamA, gmId: gmA };
    // real reveal markers: this GM has watched weeks 1 and 2 of 3
    await revealThrough(gm, 2);
    const watched = mine.filter((id) => raw.games.find((g) => g.id === id)!.week <= 2);
    expect(watched.length).toBe(2);

    const served = async (id: string) => get(users.a, `/leagues/${leagueId}/games/${id}/broadcast`);
    const before: Record<string, string> = {};
    for (const id of watched) {
      const r = await served(id);
      expect(r.status).toBe(200);
      before[id] = r.text;
    }
    // a game this GM has not watched is still refused
    expect((await served(mine.find((id) => raw.games.find((g) => g.id === id)!.week === 3)!)).status).toBe(403);
    // a person outside the league gets nothing
    expect((await get(users.outsider, `/leagues/${leagueId}/games/${watched[0]!}/broadcast`)).status).toBe(403);

    // the league moves on: trade, cut, depth chart, ratings, settings, staff
    await withLeague(leagueId, async (l) => {
      const st = l.state as LeagueState;
      const roster = (t: string) => Object.values(st.players).filter((p) => p.nfl_team === t && !p.retired && !p.free_agent);
      const a = roster(teamA).sort((x, y) => y.overall - x.overall)[0]!;
      const b = roster(teamB).sort((x, y) => y.overall - x.overall)[0]!;
      a.nfl_team = teamB;
      b.nfl_team = teamA;
      const cut = roster(teamA).filter((p) => p.id !== b.id)[4]!;
      cut.free_agent = true;
      cut.nfl_team = "FA";
      for (const code of [teamA, teamB]) st.depthChart[code] = { QB: roster(code).filter((p) => p.position === "QB").map((p) => p.id).reverse() };
      for (const p of Object.values(st.players)) p.overall = Math.max(1, p.overall - 9);
      for (const c of Object.values(st.coaches)) c.gameManagement = 1;
      st.config.talentImpact = st.config.talentImpact === "extreme" ? "realistic" : "extreme";
      st.offenseAdjust = (st.offenseAdjust ?? 0) + 3;
      return { result: null, state: st };
    });
    for (const id of watched) expect((await served(id)).text).toBe(before[id]);

    // a restart: a new process, with no cache of anything, replays the same games
    const digests = await childReplay(mine);
    for (const id of watched) expect(digests[id]).toBe(sha(JSON.stringify(JSON.parse(before[id]!).broadcast)));

    // privacy: the pull a member receives, whole, carries neither the book nor a reference
    for (const u of [users.a, users.b]) {
      const pull = await get(u, `/leagues/${leagueId}`);
      expect(pull.status).toBe(200);
      expect(pull.text).not.toContain("replayBook");
      expect(pull.text).not.toContain("replayInputs");
      const s = JSON.parse(pull.text).state as LeagueState;
      // unwatched games are redacted down to a stub; the results shown are the watched ones only
      expect(s.games.find((g) => g.id === unseen.id)!.played).toBe(false);
    }
    const version = (JSON.parse((await get(users.a, `/leagues/${leagueId}`)).text) as { version: string }).version;
    const poll = await get(users.a, `/leagues/${leagueId}?have=${version}`);
    expect(poll.text).not.toContain("replayBook");
    expect(poll.text).not.toContain("replayInputs");
    expect((await get(users.a, `/leagues/${leagueId}/feed`)).text).not.toContain("replay");
    // a commissioner without a team sees nothing of them either
    const comm = await get(users.comm, `/leagues/${leagueId}`);
    expect(comm.text).not.toContain("replayBook");
    expect(comm.text).not.toContain("replayInputs");

    // the pull did not mutate what is stored
    const after = (await readLeague(leagueId))!.state;
    expect(after.replayBook).toBeDefined();
    expect(after.games.every((g) => g.replayInputs)).toBe(true);
  },
  300_000,
);
