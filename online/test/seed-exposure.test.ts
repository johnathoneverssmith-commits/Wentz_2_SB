import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { classDnaForLeague } from "@/sim/leagueDna";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { draftClassTilt } from "@/state/draftSupply.ts";
import { leagueSalt } from "@/state/seed.ts";

import { signSession } from "../src/auth.js";
import { pool, readLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

describe("seeds in a member's pull", () => {
  const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
  const stamp = Date.now();
  const users = { comm: `se_comm_${stamp}`, a: `se_a_${stamp}` };
  let reachable = false;
  let leagueId = "";
  let baseUrl = "";
  beforeAll(async () => {
    if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
    const attempt = await prepareDatabase(pool);
    reachable = attempt.reachable;
    if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
    for (const u of Object.values(users)) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    leagueId = (await createOnlineLeague(users.comm, { name: "Seed Exposure", humanSlots: 2 })).leagueId;
    await claimTeam(leagueId, users.a, "KC");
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
  const pull = async (u: string) =>
    ((await (await fetch(`${baseUrl}/leagues/${leagueId}`, { headers: { cookie: `sid=${signSession(u)}` } })).json()) as { state: LeagueState }).state;

  it("a member cannot regenerate the hidden draft class from what a pull carries", async () => {
    if (!reachable) return;
    const s = await pull(users.a);
    const raw = (await readLeague(leagueId))!.state;
    expect(s.draftClass.every((p) => p.trueOverall === 0)).toBe(true); // masked in transit
    const sim = new MockSimulationService();
    const byId = new Map(raw.draftClass.map((p) => [p.id, p.trueOverall]));
    // everything a client holds: the league seed (and DNA record), the season, and the shared generator
    for (const seedArg of [s.seed ?? 0, s.season + leagueSalt(s)]) {
      const cls = sim.generateDraftClass(seedArg, s.season, draftClassTilt(s), classDnaForLeague(s.dna, s.season));
      const hits = cls.filter((p) => byId.get(p.id) === p.trueOverall).length;
      // chance agreement on a spread of ~6 rating points is ~10-15%; an exact regeneration is 100%
      expect(hits / cls.length).toBeLessThan(0.3);
    }
  });
});
