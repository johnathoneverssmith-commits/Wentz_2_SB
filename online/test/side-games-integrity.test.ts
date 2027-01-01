/**
 * Integrity of the two side games across failures and season boundaries, on a real PostgreSQL (docs/audit/betting-fantasy-review.md):
 * F2 a season that cannot be finalized must not strand stakes; F3 a new fantasy season must not erase the last one;
 * F7 a non-member's request must not move the draft;
 * F8 (found in the rehearsal) a competition drafted before a new league's first rollover must still score the season that follows.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MockSimulationService } from "@/sim/MockSimulationService";

import type { AddressInfo } from "node:net";
import { signSession } from "../src/auth.js";
import { simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";
import { pool, withLeague } from "../src/db.js";
import { server } from "../src/index.js";
import { setSideGames, sideGamesView } from "../src/sideGamesService.js";
import { enableFantasy, enroll, startDraft } from "../src/fantasy/store.js";
import { appendEvent, readEvents } from "../src/fantasy/facts.js";
import { advanceStage } from "../src/phases.js";
import { makeFixture, type Fixture } from "./helpers/betting-fixture.js";
import { prepareDatabase } from "./requireDatabase.js";

const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let f: Fixture;
beforeAll(async () => {
  f = await makeFixture("integ", (db) => prepareDatabase(db));
});
afterAll(async () => {
  if (f?.reachable) await f.teardown();
  await pool.end();
});
const maybe = (name: string, fn: () => Promise<void>) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!f.reachable) return;
    await fn();
  });

describe("F2: stakes of a season that could not be finalized", () => {
  maybe("are posted at a later checkpoint, from what the season really was", async () => {
    await f.restore();
    await f.bet(f.users.b, [{ kind: "champion", team: f.bTeam }], 40);
    const bad = (await f.bet(f.users.b, [{ kind: "division", team: f.bTeam }], 25)).placed.bet.id;
    const fn = `integ_fail_${Date.now()}`;
    await pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
    await pool.query(`CREATE TRIGGER ${fn} BEFORE UPDATE ON bets FOR EACH ROW WHEN (OLD.league_id = '${f.leagueId}') EXECUTE FUNCTION ${fn}()`);
    let champion = "";
    const next = () => withLeague(f.leagueId, async ({ state }) => ({ result: advanceStage(state), state, events: [] }));
    const season = (await f.raw()).season;
    try {
      const sim = new MockSimulationService();
      await f.mutate((s) => {
        simulateBlock(s, "REG", 1, 18);
        s.stage = "playoffs";
        s.bracket = sim.seedBracket(s);
        simulatePlayoffBlock(s);
      });
      champion = (await f.raw()).bracket!.champion!;
      await f.mutate((s) => void (s.stage = "offseasonDepthChart"));
      await next(); // the fault never blocks the league
      expect((await f.raw()).season).toBeGreaterThan(season);
      expect((await pool.query<{ status: string }>(`SELECT status FROM bets WHERE league_id = $1`, [f.leagueId])).rows[0]!.status).toBe("open");
    } finally {
      await pool.query(`DROP TRIGGER ${fn} ON bets`);
      await pool.query(`DROP FUNCTION ${fn}()`);
    }
    // one bet that still cannot be written does not hold the other
    await pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$`);
    await pool.query(`CREATE TRIGGER ${fn} BEFORE UPDATE ON bets FOR EACH ROW WHEN (OLD.id = '${bad}') EXECUTE FUNCTION ${fn}()`);
    const statuses = async () => Object.fromEntries((await pool.query<{ id: string; status: string }>(`SELECT id, status FROM bets WHERE league_id = $1`, [f.leagueId])).rows.map((r) => [r.id === bad ? "bad" : "title", r.status]));
    try {
      await next(); // any later checkpoint
      expect(await statuses()).toEqual({ title: champion === f.bTeam ? "won" : "lost", bad: "open" });
      expect(Number((await f.snapshot(f.users.b))!.reserved)).toBe(25);
    } finally {
      await pool.query(`DROP TRIGGER ${fn} ON bets`);
      await pool.query(`DROP FUNCTION ${fn}()`);
    }
    await next();
    expect((await statuses()).bad).toMatch(/won|lost/);
    expect(Number((await f.snapshot(f.users.b))!.reserved)).toBe(0);
  });
});

describe("F3: switching fantasy on for a new season", () => {
  maybe("keeps last season's events and facts, and the new season's events are not mistaken for them", async () => {
    await f.restore();
    await pool.query(`DELETE FROM fantasy_leagues WHERE league_id = $1`, [f.leagueId]);
    const season = (await f.raw()).season;
    await pool.query(`INSERT INTO fantasy_leagues (league_id, season, status) VALUES ($1, $2, 'closed')`, [f.leagueId, season - 1]);
    await appendEvent(pool, { leagueId: f.leagueId, season: season - 1, kind: "season.completed", week: null, batchId: `${f.leagueId}:${season - 1}:season`, dedupeKey: "season:r1", facts: [] });
    // the commissioner is told it is waiting, and the one press opens it (it never opens by itself)
    expect((await sideGamesView(f.leagueId, f.users.a)).fantasy).toMatchObject({ status: null, again: true });
    await setSideGames(f.leagueId, f.users.a, { fantasy: true });
    expect((await sideGamesView(f.leagueId, f.users.a)).fantasy).toMatchObject({ status: "enrollment", again: false });
    expect((await readEvents(f.leagueId)).map((e) => e.season)).toEqual([season - 1]);
    // switching it off again before the draft must not erase history either
    await enroll(f.leagueId, f.users.a);
    await enableFantasy(f.leagueId, f.users.a, false);
    expect(await readEvents(f.leagueId)).toHaveLength(1);
  });
});

describe("F7: the fantasy page", () => {
  maybe("is refused to a non-member before it can move the draft", async () => {
    await f.restore();
    await pool.query(`DELETE FROM fantasy_leagues WHERE league_id = $1`, [f.leagueId]);
    await enableFantasy(f.leagueId, f.users.a, true);
    await enroll(f.leagueId, f.users.a);
    await f.mutate((s) => void (s.stage = "trainingCamp"));
    await startDraft(f.leagueId, f.users.a);
    // whoever is on the clock has run out of time
    await pool.query(`UPDATE fantasy_leagues SET pick_deadline = now() - interval '1 hour' WHERE league_id = $1`, [f.leagueId]);
    const picks = async () => (await pool.query<{ pick_no: number }>(`SELECT pick_no FROM fantasy_leagues WHERE league_id = $1`, [f.leagueId])).rows[0]!.pick_no;
    const before = await picks();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/leagues/${f.leagueId}/fantasy`, { headers: { cookie: `sid=${signSession(f.users.out)}` } });
      expect(res.status).toBe(403);
      expect(await picks()).toBe(before);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("F8: a new league drafts its fantasy teams before its season number rolls over", () => {
  maybe("scores the season that follows", async () => {
    await f.restore();
    await pool.query(`DELETE FROM fantasy_leagues WHERE league_id = $1`, [f.leagueId]);
    await f.mutate((s) => void (s.stage = "trainingCamp"));
    await enableFantasy(f.leagueId, f.users.a, true);
    await enroll(f.leagueId, f.users.a);
    await startDraft(f.leagueId, f.users.a);
    const row = async () => (await pool.query<{ season: number; status: string }>(`SELECT season, status FROM fantasy_leagues WHERE league_id = $1`, [f.leagueId])).rows[0]!;
    const drafted = await row();
    expect(drafted.status).not.toBe("enrollment");
    // the rollover into the first season that is actually played
    await f.mutate((s) => {
      s.season += 1;
      s.stage = "preseason";
      s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
    });
    expect((await row()).season).toBe(drafted.season + 1);
    await f.mutate((s) => {
      s.stage = "regularSeason";
      simulateBlock(s, "REG", 1, 4);
    });
    expect((await row()).status).toBe("active");
    expect((await pool.query(`SELECT 1 FROM fantasy_blocks WHERE league_id = $1`, [f.leagueId])).rowCount).toBeGreaterThan(0);
  });
});

describe("R169-2: a competition still in enrollment", () => {
  maybe("follows the league even once games have been played", async () => {
    await f.restore();
    await pool.query(`DELETE FROM fantasy_leagues WHERE league_id = $1`, [f.leagueId]);
    await enableFantasy(f.leagueId, f.users.a, true);
    await enroll(f.leagueId, f.users.a);
    await pool.query(`UPDATE fantasy_leagues SET season = season - 1 WHERE league_id = $1`, [f.leagueId]);
    await f.mutate((s) => {
      s.stage = "regularSeason";
      simulateBlock(s, "REG", 1, 4);
    });
    const row = (await pool.query<{ season: number }>(`SELECT season FROM fantasy_leagues WHERE league_id = $1`, [f.leagueId])).rows[0]!;
    expect(row.season).toBe((await f.raw()).season);
  });
});
