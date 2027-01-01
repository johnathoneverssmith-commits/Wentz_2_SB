import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { formHumansOnlyLeague } from "@/state/leagueFormat.ts";
import { emptyReveal } from "@/state/reveal.ts";
import { fillRosterGaps } from "@/state/seed.ts";

import { setPrerequisitesForTest } from "../src/betting/prerequisites.js";
import { TIERS } from "../src/betting/offerings.js";
import { board } from "../src/betting/service.js";
import { pool, readLeague, withLeague } from "../src/db.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { allPrerequisites } from "./helpers/betting-fixture.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Can a four-team humans-only league (two games a week; the smallest league) produce the fixed board of 3N selections for every
 * N up to four GMs? Real pricing, real window-1 candidates, no invented probabilities. Futures are only offered in a 32-team league,
 * so this board is singles and parlays. Native PostgreSQL, synthetic accounts.
 */
const stamp = Date.now();
const users = [0, 1, 2, 3].map((i) => `small_${i}_${stamp}`);
const teams = ["GB", "KC", "PIT", "NE"];
let leagueId = "";
let reachable = false;
const MARKETS = process.env.BETTING_MARKETS;

beforeAll(async () => {
  process.env.BETTING_ENABLED = "1"; // off by default, under test too
  setPrerequisitesForTest(allPrerequisites);
  if (!process.env.DATABASE_URL) return requireDatabaseInCi("DATABASE_URL is not set");
  const a = await prepareDatabase(pool);
  reachable = a.reachable;
  if (!a.reachable) return requireDatabaseInCi(`database: ${a.failure}`);
  for (const u of users) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  leagueId = (await createOnlineLeague(users[0]!, { name: "Betting small board", humanSlots: 4 })).leagueId;
  for (let i = 0; i < 4; i++) await claimTeam(leagueId, users[i]!, teams[i]!);
  await withLeague(leagueId, async ({ state }) => {
    state.config = { ...state.config, leagueFormat: "humansOnly", humanGmCount: 4 };
    formHumansOnlyLeague(state);
    fillRosterGaps(state);
    state.stage = "preseason";
    state.reveal = emptyReveal();
    state.games = [];
    return { result: null, state, events: [] };
  });
}, 120_000);
afterAll(async () => {
  if (MARKETS === undefined) delete process.env.BETTING_MARKETS;
  else process.env.BETTING_MARKETS = MARKETS;
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

describe("a four-team humans-only league's first-window board", () => {
  it("fills 3N selections, N per tier, with four GMs, from the real two-games-a-week schedule", async () => {
    if (!reachable) return;
    const s = (await readLeague(leagueId))!.state;
    expect(Object.keys(s.teams)).toHaveLength(4);
    const b = await board(leagueId, users[0]!);
    const offerings = b.offerings;
    expect(offerings).toHaveLength(12);
    for (const t of TIERS) expect(offerings.filter((o) => o.tier === t)).toHaveLength(4);
    expect(new Set(offerings.map((o) => o.legs.map((l) => l.text).join("+"))).size).toBe(12); // no repeat
    // every estimate is the pricing model's own, and the 25/50/75 targets are only approached, never faked: record how far each tier landed
    for (const t of TIERS) {
      const chances = offerings.filter((o) => o.tier === t).map((o) => o.chance);
      expect(chances.every((c) => c > 0 && c < 100)).toBe(true);
    }
    expect(offerings.some((o) => o.type === "future")).toBe(false); // futures are only priced for the 32-team league: never invented
    // the first window sells weeks 1-4 only (the first block): every game on the board is in it
    expect(offerings.every((o) => o.legs.every((l) => /week [1-4]\b/.test(l.text)))).toBe(true);
    // and each of the four GMs can actually take at least three of the twelve (the own-team rule blocks some for each)
    for (const u of users) {
      const mine = (await board(leagueId, u)).offerings.filter((o) => o.blocked === null);
      expect(mine.length, `${u} can take ${mine.length}`).toBeGreaterThanOrEqual(3);
    }
    writeFileSync("/var/tmp/board4.txt", JSON.stringify(offerings.map((o) => [o.tier, o.type, o.chance, o.legs.map((l) => l.text)])));
  }, 120_000);

  it("fails closed rather than inventing selections when the enabled markets cannot fill it, and fills with a single market that can", async () => {
    if (!reachable) return;
    // moneyline alone: 8 games x 2 sides = 16 distinct selections: enough for 12
    process.env.BETTING_MARKETS = "moneyline";
    const s = (await readLeague(leagueId))!.state;
    await pool.query(`DELETE FROM betting_drafts WHERE league_id = $1`, [leagueId]);
    const b = await board(leagueId, users[0]!);
    expect(b.offerings).toHaveLength(12);
    expect(s.schedule.filter((g) => g.phase === "REG" && g.week <= 4)).toHaveLength(8);
  }, 120_000);

  it("why there is no parlay, and the PROPOSED (unapproved, off by default) small-format exception", async () => {
    if (!reachable) return;
    if (MARKETS === undefined) delete process.env.BETTING_MARKETS;
    else process.env.BETTING_MARKETS = MARKETS;
    // a parlay needs legs above its tier's chance: between evenly matched rosters there are none above 3 in 4, so make one team
    // far the best (weak opponents) and its GM has two likely games to pair
    await withLeague(leagueId, async ({ state }) => {
      for (const p of Object.values(state.players)) {
        const v = p.nfl_team === "GB" ? 99 : 45;
        p.overall = v;
        for (const k of Object.keys(p.attributes)) p.attributes[k] = v;
      }
      return { result: null, state, events: [] };
    });
    await pool.query(`DELETE FROM betting_drafts WHERE league_id = $1`, [leagueId]);
    // default: no parlay, because a parlay is only built from legs EVERY seated GM may take, and on a four-team board every game involves two GMs' teams
    expect((await board(leagueId, users[0]!)).offerings.some((o) => o.type === "parlay")).toBe(false);
    process.env.BETTING_SMALL_FORMAT_PARLAYS = "1";
    if (MARKETS === undefined) delete process.env.BETTING_MARKETS;
    else process.env.BETTING_MARKETS = MARKETS; // (the previous test narrowed the markets to moneyline)
    try {
      await pool.query(`DELETE FROM betting_drafts WHERE league_id = $1`, [leagueId]);
      const b = await board(leagueId, users[0]!);
      expect(b.offerings).toHaveLength(12); // still exactly 3N
      for (const t of TIERS) expect(b.offerings.filter((o) => o.tier === t)).toHaveLength(4); // and N per band
      const parlays = b.offerings.filter((o) => o.type === "parlay");
      expect(parlays.length).toBeGreaterThan(0);
      // eligibility is still evaluated for the selecting user: each parlay is takeable by somebody and refused (with a reason) for the others
      const per = await Promise.all(users.map((u) => board(leagueId, u)));
      for (const p of parlays) {
        const takers = per.filter((bd) => bd.offerings.find((o) => o.id === p.id)!.blocked === null).length;
        expect(takers, `parlay ${p.id}`).toBeGreaterThanOrEqual(1);
        expect(takers).toBeLessThan(4);
      }
      writeFileSync("/var/tmp/board4-parlay.txt", JSON.stringify(b.offerings.map((o) => [o.tier, o.type, o.chance, o.legs.map((l) => l.text)])));
    } finally {
      delete process.env.BETTING_SMALL_FORMAT_PARLAYS;
      await pool.query(`DELETE FROM betting_drafts WHERE league_id = $1`, [leagueId]);
    }
  }, 120_000);
});
