import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { seasonShape } from "@/state/leagueFormat.ts";
import { emptyReveal, markRevealed } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";
import { applyEvent, rollCheckpointEvents } from "@/state/randomEvents.ts";

import { signSession } from "../src/auth.js";
import { simulateBlock } from "../src/blocks.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Random events over the real pull. The league already holds every checkpoint's events and every game's modifiers once a
 * block is simulated; what a GM may read is decided on the way out. Needs a database (skips loudly without one; fails in CI).
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = { watcher: `ev_watcher_${stamp}`, sleeper: `ev_sleeper_${stamp}` };
let leagueId = "";
let baseUrl = "";
let watcherGm = "";
let storedBefore = "";

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of Object.values(users)) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  }
  leagueId = (await createOnlineLeague(users.watcher, { name: "Events Visibility", humanSlots: 2 })).leagueId;
  watcherGm = (await claimTeam(leagueId, users.watcher, "GB")).gmId;
  await claimTeam(leagueId, users.sleeper, "KC");
  await withLeague(leagueId, async ({ state }) => {
    fillRosterGaps(state);
    state.config.eventFrequency = "high";
    state.simEngine = "engine";
    state.schedule = new MockSimulationService().generateSchedule(state.season, Object.keys(state.teams));
    state.stage = "regularSeason";
    state.reveal = emptyReveal();
    // the first two checkpoints rolled and played; a CPU team's owner event and a human team's, and a sit-out, are on record
    rollCheckpointEvents(state, "preseason");
    const cpu = Object.keys(state.teams).find((t) => t !== "GB" && t !== "KC")!;
    const mk = (team: string, category: "owner" | "fans", id: string) => ({ id, season: state.season, checkpoint: "deadline" as const, teamCode: team, slot: 9, category, sign: 1 as const, tier: "major" as const, variant: 0, amount: 10 });
    const roll = rollCheckpointEvents(state, "deadline");
    for (const e of [mk(cpu, "owner", `${state.season}|deadline|${cpu}|9`), mk("KC", "fans", `${state.season}|deadline|KC|9`)]) {
      roll[e.teamCode]!.events.push(e);
      applyEvent(state, e);
    }
    const kcPlayer = Object.values(state.players).find((p) => p.nfl_team === "KC" && p.position === "WR" && !p.retired)!;
    applyEvent(state, { id: `${state.season}|deadline|KC|8`, season: state.season, checkpoint: "deadline", teamCode: "KC", slot: 8, category: "availability", sign: -1, tier: "moderate", variant: 0, playerId: kcPlayer.id, amount: -3, weeks: 3 });
    roll["KC"]!.events.push({ id: `${state.season}|deadline|KC|8`, season: state.season, checkpoint: "deadline", teamCode: "KC", slot: 8, category: "availability", sign: -1, tier: "moderate", variant: 0, playerId: kcPlayer.id, amount: -3, weeks: 3 });
    simulateBlock(state, "REG", 1, seasonShape(state).deadlineWeek + 2);
    markRevealed(state, watcherGm, "REG", 1);
    return { result: null, state, events: [] };
  });
  storedBefore = JSON.stringify((await readLeague(leagueId))!.state);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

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
  });
const league = async (user: string) => {
  const res = await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: { cookie: `sid=${signSession(user)}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { state: LeagueState }).state;
};

describe("what the pull sends about random events", () => {
  maybe("the fixture really holds both checkpoints, the sit-out and the per-game shifts", async () => {
    const raw = (await readLeague(leagueId))!.state;
    expect(Object.keys(raw.randomEvents!.rolls)).toHaveLength(2);
    expect(raw.randomEvents!.absences.length).toBeGreaterThan(0);
    expect(raw.games.some((g) => g.sidelined && [...g.sidelined.home, ...g.sidelined.away].length > 0)).toBe(true);
  });

  maybe("sends nothing of an unreached checkpoint, in rolls, records, injuries or games", async () => {
    const s = await league(users.sleeper); // has watched nothing
    expect(Object.keys(s.randomEvents?.rolls ?? {})).toHaveLength(0);
    expect(s.randomEvents?.absences ?? []).toHaveLength(0);
    expect(s.randomEvents?.ratingMods ?? []).toHaveLength(0);
    expect(s.randomEvents?.capEntries ?? []).toHaveLength(0);
    // the sleeper's own meters are theirs to read, but carry none of what the unreached checkpoint added
    for (const rep of Object.values(s.randomEvents?.reputation ?? {})) expect([rep.owner, rep.fans]).toEqual([0, 0]);
    expect(Object.keys(s.randomEvents?.reputation ?? {}).filter((t) => t !== "KC")).toHaveLength(0);
    expect(s.games.every((g) => g.eventRatings === undefined)).toBe(true);
    const raw = (await readLeague(leagueId))!.state;
    const hurt = raw.randomEvents!.absences.map((a) => a.playerId);
    for (const id of hurt) expect(s.players[id]?.injury_status?.description).not.toBe("undisclosed");
  });

  maybe("never shows a CPU team's owner or fan events to anyone, and keeps its meters out of every pull", async () => {
    for (const user of [users.watcher, users.sleeper]) {
      const s = await league(user);
      for (const roll of Object.values(s.randomEvents?.rolls ?? {})) {
        for (const r of Object.values(roll)) {
          for (const e of r.events) {
            if (e.category === "owner" || e.category === "fans") expect(["GB", "KC"]).toContain(e.teamCode);
          }
        }
      }
      const mine = user === users.watcher ? "GB" : "KC";
      for (const team of Object.keys(s.randomEvents?.reputation ?? {})) expect(team).toBe(mine);
    }
  });

  maybe("reading changes nothing that is stored", async () => {
    await league(users.watcher);
    await league(users.sleeper);
    expect(JSON.stringify((await readLeague(leagueId))!.state)).toBe(storedBefore);
  });
});
