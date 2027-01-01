import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState, Player } from "@/domain";
import { createLeague, DEFAULT_CONFIG, expireContracts, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";
import { ensureDraftPicks } from "@/state/draftPicks.ts";
import { beginTradeDeadline } from "@/state/tradeDeadline.ts";
import { releaseCharge } from "@/state/releaseCost.ts";

import { pool, readLeague, withLeague } from "../src/db.js";
import { decideDeadlineTurn, decideRelease, type Actor } from "../src/decide.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A guaranteed contract through the persisted, locked online path: a deadline trade (propose, accept), the GM's release
 * and the year rollover, each its own `withLeague` transaction, with the league read back from Postgres between them.
 * (The same flow without a database is `ui-source/src/state/guaranteeFlow.test.ts`; this is what JSON storage and the
 * row lock add: `cap.deadLater` and the contract's guarantee survive a round trip, and are charged once.)
 *
 * Trade rule under test: the contract moves with the player, guarantee included; dead money a team already owed stays
 * with that team; the team holding him when he is released owes what is unpaid then.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const leagueId = `gflow_${Date.now()}`;
let xId = "";
let yId = "";
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const owed = (s: LeagueState, t: string) => s.teams[t]!.cap.dead + sum(s.teams[t]!.cap.deadLater ?? []);
const actor = (teamCode: string): Actor => ({ userId: "u_" + teamCode, leagueId, teamCode, gmId: "gm_" + teamCode });
const stored = async (): Promise<LeagueState> => (await readLeague(leagueId))!.state;

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);

  const s = createLeague(5, { ...DEFAULT_CONFIG, humanGmCount: 2, fantasyDraft: false });
  fillRosterGaps(s);
  ensureDraftPicks(s, s.season);
  const mid = (t: string): Player =>
    Object.values(s.players)
      .filter((p) => p.nfl_team === t && !p.retired && p.position === "WR" && p.overall >= 60 && p.overall < 75)
      .sort((a, b) => a.overall - b.overall || a.id.localeCompare(b.id))[0]!;
  const x = mid("GB");
  const y = mid("KC");
  xId = x.id;
  yId = y.id;
  Object.assign(x.contract!, { years_remaining: 3, cap_hit_by_year: [10, 10, 10], total_value: 30, guaranteed: 24, signing_bonus: 0 });
  delete x.contract!.prorated_per_year;
  delete x.contract!.salary_by_year;
  delete x.contract!.guaranteed_by_year;
  s.teams.GB!.cap.dead = 2;
  s.teams.GB!.cap.deadLater = [4];
  const [g1, g2] = s.gms;
  Object.assign(g1!, { isHuman: true, teamCode: "GB" });
  Object.assign(g2!, { isHuman: true, teamCode: "KC" });
  for (const g of s.gms.slice(2)) g.isHuman = false;
  recomputeTeamRatings(s);
  s.stage = "tradeDeadline";
  beginTradeDeadline(s);
  s.tradeDeadline!.index = s.tradeDeadline!.order.indexOf("GB");
  await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ('gflow_u', 'G', 'gflow', 'x', 'y') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO leagues (id, name, commissioner, invite_code) VALUES ($1, 'Flow', 'gflow_u', $2)`, [leagueId, leagueId.slice(-8).toUpperCase()]);
  await pool.query(`INSERT INTO league_state (league_id, state, season, stage, week) VALUES ($1, $2, $3, $4, $5)`, [leagueId, s, s.season, s.stage, s.week]);
});

afterAll(async () => {
  if (reachable) await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]).catch(() => {});
  await pool.end().catch(() => {});
});

describe("a guaranteed contract through trade, release and rollover, persisted", () => {
  const maybe = (name: string, fn: () => Promise<void>) =>
    it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
      if (!reachable) return;
      await fn();
    });

  maybe("trade, release and the rollovers charge the guarantee once, on the releasing team, and clear it", async () => {
    const before = await stored();
    const gbOwed0 = owed(before, "GB");
    const kcOwed0 = owed(before, "KC");
    const usedBoth0 = before.teams.GB!.cap.used + before.teams.KC!.cap.used;

    await withLeague(leagueId, async ({ state }) => ({ result: decideDeadlineTurn(state, actor("GB"), { kind: "propose", toTeam: "KC", give: [xId], get: [yId] }), state }));
    await withLeague(leagueId, async ({ state }) => ({ result: decideDeadlineTurn(state, actor("KC"), { kind: "accept" }), state }));
    const traded = await stored();
    expect(traded.players[xId]!.nfl_team).toBe("KC");
    expect(traded.players[xId]!.contract!.team_id).toBe("KC");
    expect(traded.players[xId]!.contract!.guaranteed).toBe(24);
    expect(owed(traded, "GB")).toBe(gbOwed0); // the earlier dead money stayed put
    expect(traded.teams.GB!.cap.deadLater).toEqual([4]);
    expect(owed(traded, "KC")).toBe(kcOwed0);
    expect(traded.teams.GB!.cap.used + traded.teams.KC!.cap.used).toBeCloseTo(usedBoth0, 1);

    const ch = releaseCharge(traded.players[xId]!);
    expect(ch.now + sum(ch.later)).toBeCloseTo(24, 1);
    // mid-season a release is open only to a team that has to get legal, so KC is over its cap for the cut
    await withLeague(leagueId, async ({ state }) => {
      const total = state.teams.KC!.cap.total;
      state.teams.KC!.cap.total = 1;
      const result = decideRelease(state, actor("KC"), xId);
      state.teams.KC!.cap.total = total;
      return { result, state };
    });
    const released = await stored();
    expect(owed(released, "KC") - kcOwed0).toBeCloseTo(24, 1); // once
    expect(released.teams.KC!.cap.deadLater).toEqual(ch.later);
    expect(owed(released, "GB")).toBe(gbOwed0); // the seller owes nothing for him
    expect(released.teams.KC!.cap.used).toBeCloseTo(
      Object.values(released.players).filter((p) => p.nfl_team === "KC" && !p.retired).reduce((n, p) => n + (p.contract?.cap_hit_by_year[0] ?? 0), 0) + released.teams.KC!.cap.dead,
      1,
    );

    // each rollover is its own transaction on the stored league
    const dead: number[] = [];
    const gbDead: number[] = [];
    for (let i = 0; i < 4; i++) {
      await withLeague(leagueId, async ({ state }) => {
        expireContracts(state);
        return { result: null, state };
      });
      const s = await stored();
      dead.push(s.teams.KC!.cap.dead);
      gbDead.push(s.teams.GB!.cap.dead);
    }
    expect(dead[0]).toBeCloseTo(ch.later[0] ?? 0, 1);
    expect(dead[1]).toBeCloseTo(ch.later[1] ?? 0, 1);
    expect(dead.slice(2)).toEqual([0, 0]);
    expect(gbDead).toEqual([4, 0, 0, 0]); // GB's own earlier obligation lands once, then is gone
    const end = await stored();
    expect(end.teams.KC!.cap.deadLater ?? []).toEqual([]);
    expect(end.teams.GB!.cap.deadLater ?? []).toEqual([]);
  });
});
