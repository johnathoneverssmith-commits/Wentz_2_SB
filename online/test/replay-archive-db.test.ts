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
import { forceEngineStampForTest } from "../src/engineStamp.js";
import { archiveSeasonGames } from "@/state/gameHistory.ts";
import { applySeasonAging } from "@/state/seed.ts";
import { pruneReplayBook } from "../src/replayBook.js";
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
const users = { comm: `ra_c_${stamp}`, a: `ra_a_${stamp}`, b: `ra_b_${stamp}`, outsider: `ra_o_${stamp}` };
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
  leagueId = (await createOnlineLeague(users.comm, { name: "Replay archive", humanSlots: 3 })).leagueId;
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
  url ? "an archived game replays after rollover, across a restart, only for GMs who watched it; a different engine is refused; nothing leaks" : "archived replay — SKIPPED, no DATABASE_URL",
  async () => {
    if (!reachable) return;
    const raw = (await readLeague(leagueId))!.state;
    const mine = raw.games.filter((g) => g.homeTeam === teamA || g.awayTeam === teamA).map((g) => g.id);
    const gmA = raw.gms.find((g) => g.teamCode === teamA)!.id;
    await revealThrough({ userId: users.a, leagueId, teamCode: teamA, gmId: gmA }, 2);
    const watched = mine.filter((id) => raw.games.find((g) => g.id === id)!.week <= 2);
    const hidden = mine.filter((id) => !watched.includes(id));
    const url_ = (id: string) => `/leagues/${leagueId}/games/${id}/broadcast`;
    const before: Record<string, string> = {};
    for (const id of watched) { const r = await get(users.a, url_(id)); expect(r.status).toBe(200); before[id] = r.text; }

    // the rollover, as phases.ts runs it, on the stored league
    await withLeague(leagueId, async (l) => {
      const st = l.state as LeagueState;
      archiveSeasonGames(st, { gated: true });
      st.season += 1;
      applySeasonAging(st, st.season);
      for (const p of Object.values(st.players)) if (p.age >= 30) { p.retired = true; p.nfl_team = "FA"; }
      for (const c of Object.values(st.coaches)) c.gameManagement = 1;
      st.games = [];
      pruneReplayBook(st);
      return { result: null, state: st };
    });
    const after = (await readLeague(leagueId))!.state;
    expect(after.games.length).toBe(0);
    expect(after.gameArchive!.every((g) => g.replayInputs)).toBe(true);

    // after rollover: the watched ones are the same game; the unwatched ones are still refused for this GM
    for (const id of watched) expect((await get(users.a, url_(id))).text).toBe(before[id]);
    for (const id of hidden) expect((await get(users.a, url_(id))).status).toBe(403);
    expect((await get(users.outsider, url_(watched[0]!))).status).toBe(403);
    // the other team's GM never watched these: no entry for them
    expect((await get(users.b, url_(watched[0]!))).status).toBe(403);

    // a restart: a new process replays the archive identically
    const digests = await childReplay(watched);
    for (const id of watched) expect(digests[id]).toBe(sha(JSON.stringify(JSON.parse(before[id]!).broadcast)));

    // a different engine: refused with the accurate message, and the box score stands (the pull still has it)
    forceEngineStampForTest("1111111111111111");
    const refused = await get(users.a, url_(watched[0]!));
    forceEngineStampForTest(undefined);
    expect(refused.status).toBe(409);
    expect(refused.text).toMatch(/different engine version/);
    expect(refused.text).not.toMatch(/replayBook|replayInputs|squads/);

    // privacy: pull, poll, feed, and errors carry nothing; stored state is untouched
    const logs: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
    try {
      for (const u of [users.a, users.b, users.comm]) {
        const pull = await get(u, `/leagues/${leagueId}`);
        expect(pull.text).not.toMatch(/replayBook|replayInputs/);
        const arch = (JSON.parse(pull.text).state as LeagueState).gameArchive ?? [];
        if (u === users.a) expect(arch.length).toBeGreaterThan(0);
        if (u === users.b) expect(arch.length).toBe(0);
      }
      const version = (JSON.parse((await get(users.a, `/leagues/${leagueId}`)).text) as { version: string }).version;
      expect((await get(users.a, `/leagues/${leagueId}?have=${version}`)).text).not.toMatch(/replayBook|replayInputs/);
      expect((await get(users.a, `/leagues/${leagueId}/feed`)).text).not.toMatch(/replayBook|replayInputs/);
      await get(users.a, url_("no-such-game"));
    } finally {
      console.log = orig.log; console.warn = orig.warn; console.error = orig.error;
    }
    expect(logs.join("\n")).not.toMatch(/replayBook|replayInputs|squads/);
    const stored = (await readLeague(leagueId))!.state;
    expect(stored.replayBook).toBeDefined();
    expect(stored.gameArchive!.every((g) => g.replayInputs)).toBe(true);
  },
  300_000,
);
