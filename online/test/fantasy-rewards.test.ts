import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { pool } from "../src/db.js";
import { createOnlineLeague } from "../src/leagues.js";
import { balanceOf } from "../src/economy/ledger.js";
import {
  CONSUMER,
  REWARDS_APPROVED,
  PLACEMENT_FORMULA,
  TEN_PLACE,
  placementTable,
  applyEvent,
  consumeLeague,
  entitlementOf,
  rewardsEnabled,
  setRewardsEnabledForTest,
  type FantasySource,
  type RewardEvent,
  type RewardFact,
  type RewardOwner,
  type RewardSeasonFact,
  type RewardWeekFact,
} from "../src/economy/fantasyRewards.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The wallet's fantasy reader. The EVENTS here are fixtures built to the documented shape of fantasy's outbox (docs/fantasy_football.md,
 * online/src/fantasy/facts.ts on #157); they are NOT producer output. The joint test (fantasy-rewards-joint.test.ts) runs the same
 * reader against the real producer where that code exists. Native PostgreSQL, synthetic accounts, rewards switched on only inside this file.
 */
const stamp = Date.now();
let LEAGUE = `fr_${stamp}`;
const U = { a: `fr_a_${stamp}`, b: `fr_b_${stamp}`, c: `fr_c_${stamp}` };
let reachable = false;
let seq = 0;

const user = (id: string): RewardOwner => ({ kind: "user", userId: id });
const wk = (week: number, team: string, owner: RewardOwner, result: "W" | "L" | "T", highScore: boolean, revision = 1): RewardWeekFact => ({
  kind: "fantasy-week", key: `fantasy:${LEAGUE}:2026:w${week}:${team}:r${revision}`, leagueId: LEAGUE, season: 2026, week, teamId: team, owner, result, highScore, revision,
  lineup: { provenance: "human_submitted", at: "2026-09-01T00:00:00.000Z" },
});
const fin = (team: string, owner: RewardOwner, rank: number, member: boolean | null, revision = 1, size = 10): RewardSeasonFact => ({
  kind: "fantasy-final", key: `fantasy:${LEAGUE}:2026:final:${team}:r${revision}`, leagueId: LEAGUE, season: 2026, teamId: team, owner, rank, competition: { size, humanTeams: 0, aiTeams: 0, formatVersion: "fantasy-comp-1" }, memberAtCompletion: member, revision,
});
/** A COMPLETE competition of `size` teams at one revision: the named ranks are the given teams, every other rank is an AI manager. */
const comp = (size: number, named: Record<number, [string, RewardOwner, boolean | null]>, revision = 1): RewardSeasonFact[] =>
  Array.from({ length: size }, (_, i) => {
    const r = i + 1;
    const [team, owner, member] = named[r] ?? [`ai${r}`, { kind: "ai" } as RewardOwner, null];
    return fin(team, owner, r, member, revision, size);
  });
const ev = (kind: RewardEvent["kind"], facts: RewardFact[], extra: Partial<RewardEvent> = {}): RewardEvent => ({
  leagueId: LEAGUE, seq: ++seq, eventId: `evt-${seq}`, kind, batchId: `b-${seq}`, season: 2026, week: null, facts, ...extra,
});
const disclose = (facts: RewardFact[], first = 1, last = 4) => ev("block.disclosable", facts, { block: { first, last } });

function memorySource(events: RewardEvent[]): FantasySource & { reads: number } {
  const cursors = new Map<string, number>();
  const src = {
    reads: 0,
    async readEvents(l: string, after: number, limit: number) {
      src.reads++;
      return events.filter((e) => e.leagueId === l && e.seq > after).slice(0, limit);
    },
    async getCursor(c: string, l: string) {
      return cursors.get(`${c}|${l}`) ?? 0;
    },
    async advanceCursor(c: string, l: string, to: number) {
      const last = Math.max(0, ...events.filter((e) => e.leagueId === l).map((e) => e.seq));
      const v = Math.max(cursors.get(`${c}|${l}`) ?? 0, Math.min(to, last));
      cursors.set(`${c}|${l}`, v);
      return v;
    },
    async leaguesWithUnread() {
      return [];
    },
  };
  return src;
}
const bal = async (u: string) => {
  const c = await pool.connect();
  try {
    return await balanceOf(c, { leagueId: LEAGUE, userId: u });
  } catch {
    return null;
  } finally {
    c.release();
  }
};
const ledgerN = async (u: string) => Number((await pool.query(`SELECT count(*) AS n FROM points_ledger WHERE league_id=$1 AND user_id=$2`, [LEAGUE, u])).rows[0].n);
const START = 600;

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return requireDatabaseInCi("DATABASE_URL is not set");
  const a = await prepareDatabase(pool);
  reachable = a.reachable;
  if (!a.reachable) return requireDatabaseInCi(`database: ${a.failure}`);
  for (const u of Object.values(U)) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  LEAGUE = (await createOnlineLeague(U.a, { name: "Fantasy rewards", humanSlots: 3 })).leagueId; // a real league row: the wallet's accounts belong to one
});
beforeEach(async () => {
  setRewardsEnabledForTest(true);
  if (!reachable) return;
  for (const t of ["reward_floors", "reward_applications", "reward_entitlements", "points_recovery_items", "points_ledger", "points_accounts"]) await pool.query(`DELETE FROM ${t} WHERE league_id = $1`, [LEAGUE]);
  seq = 0;
});
afterAll(async () => {
  setRewardsEnabledForTest(null);
  if (reachable) {
    for (const t of ["reward_applications", "reward_entitlements"]) await pool.query(`DELETE FROM ${t} WHERE league_id = $1`, [LEAGUE]);
    await pool.query(`DELETE FROM leagues WHERE id = $1`, [LEAGUE]).catch(() => {});
    for (const u of Object.values(U)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});
const maybe = (name: string, fn: () => Promise<void>) =>
  it(process.env.DATABASE_URL ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  }, 60_000);

describe("pinned reward rules (pure)", () => {
  it("weekly: win 20, tie 10, loss 5, +10 for every holder of the top score; AI and ownerless teams earn nothing", () => {
    expect(entitlementOf(wk(1, "t", user("x"), "W", false))).toBe(20);
    expect(entitlementOf(wk(1, "t", user("x"), "T", false))).toBe(10);
    expect(entitlementOf(wk(1, "t", user("x"), "L", false))).toBe(5);
    expect(entitlementOf(wk(1, "t", user("x"), "L", true))).toBe(15);
    expect(entitlementOf(wk(1, "t", user("x"), "W", true))).toBe(30);
    expect(entitlementOf(wk(1, "t", { kind: "ai" }, "W", true))).toBe(0);
    expect(entitlementOf(wk(1, "t", { kind: "none" }, "W", true))).toBe(0);
  });
  it("placement: 200 120 70 70 40 20 10 10 0 0 by the unique rank, only for a member at completion; an AI's place is unissued", () => {
    const got = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((r) => entitlementOf(fin("t", user("x"), r, true)));
    expect(got).toEqual([...TEN_PLACE]);
    expect(entitlementOf(fin("t", user("x"), 1, false))).toBe(0); // not a member at the completion checkpoint
    expect(entitlementOf(fin("t", { kind: "ai" }, 1, null))).toBe(0);
  });
  it("equal-area mapping: the approved ten-place table is unchanged and every smaller competition matches the shared examples", () => {
    // the economy designer's reference table (docs/points_economy_model.py map_equal_area), one row per competition size
    const SHARED: Record<number, number[]> = {
      1: [54], 2: [100, 8], 3: [124, 34, 4], 4: [142, 58, 14, 2], 5: [160, 70, 30, 10, 0], 6: [168, 80, 52, 16, 8, 0], 7: [176, 90, 64, 30, 12, 6, 0],
      8: [184, 100, 70, 46, 18, 10, 4, 0], 9: [192, 110, 70, 58, 30, 14, 10, 2, 0], 10: [200, 120, 70, 70, 40, 20, 10, 10, 0, 0],
    };
    for (const [F, want] of Object.entries(SHARED)) {
      const got = placementTable(Number(F));
      expect(got, `F=${F}`).toEqual(want);
      expect(got.reduce((a, b) => a + b, 0), `F=${F} total`).toBe(54 * Number(F)); // the scheduled total, not a guaranteed human payout
      expect(got.every((v, i) => Number.isInteger(v) && v >= 0 && (i === 0 || v <= got[i - 1]!))).toBe(true); // whole, non-negative, non-increasing
    }
    expect(placementTable(10)).toEqual([...TEN_PLACE]);
    for (const bad of [0, 11, 3.5, -1, NaN]) expect(() => placementTable(bad)).toThrow(/outside the approved/);
    expect(PLACEMENT_FORMULA).toBe("equal-area-v1");
    // a four-team competition: rank 1 of 4 is 142, an AI-held or non-member rank pays nothing
    expect(entitlementOf(fin("t", user("x"), 1, true, 1, 4))).toBe(142);
    expect(entitlementOf(fin("t", user("x"), 4, true, 1, 4))).toBe(2);
    expect(entitlementOf(fin("t", user("x"), 1, false, 1, 4))).toBe(0);
    expect(entitlementOf(fin("t", { kind: "ai" }, 1, null, 1, 4))).toBe(0);
  });
  it("is off: the approval switch is false and the reader does nothing unless it is flipped", async () => {
    setRewardsEnabledForTest(null);
    expect(REWARDS_APPROVED).toBe(false);
    expect(rewardsEnabled({ FANTASY_REWARDS_ENABLED: "1" })).toBe(false);
    const src = memorySource([ev("week.finalized", [wk(1, "t", user("x"), "W", false)])]);
    expect(await consumeLeague(pool, src, LEAGUE)).toMatchObject({ skipped: "disabled", events: 0 });
    expect(src.reads).toBe(0); // it did not even read, and moved no cursor
  });
});

describe("the reader against the wallet", () => {
  maybe("a finalized fact moves nothing; the block's disclosure credits it, once, whoever watched", async () => {
    const week = [wk(1, "ta", user(U.a), "W", true), wk(1, "tb", user(U.b), "L", false), wk(1, "tai", { kind: "ai" }, "L", false)];
    const events = [ev("week.finalized", week, { week: 1 })];
    const src = memorySource(events);
    expect((await consumeLeague(pool, src, LEAGUE)).postings).toBe(0);
    // internally final and READ: no balance, no ledger row, no account opened (reveal privacy)
    expect(await bal(U.a)).toBeNull();
    expect(await ledgerN(U.a)).toBe(0);
    expect(Number((await pool.query(`SELECT count(*) AS n FROM reward_entitlements WHERE league_id=$1 AND disclosed`, [LEAGUE])).rows[0].n)).toBe(0);
    // the checkpoint that leaves the block
    events.push(disclose(week));
    const r = await consumeLeague(pool, src, LEAGUE);
    expect(r.postings).toBe(2); // the AI team produced none
    expect((await bal(U.a))!.available).toBe(START + 30);
    expect((await bal(U.b))!.available).toBe(START + 5);
    expect(Number((await pool.query(`SELECT count(*) AS n FROM reward_entitlements WHERE league_id=$1`, [LEAGUE])).rows[0].n)).toBe(2);
    // replaying everything from zero (a lost cursor, a second consumer) changes nothing
    const again = memorySource(events);
    expect((await consumeLeague(pool, again, LEAGUE)).postings).toBe(0);
    expect((await bal(U.a))!.available).toBe(START + 30);
    expect(await ledgerN(U.a)).toBe(2); // the starting grant and the one reward
  });

  maybe("a duplicate delivery and a restart between commit and cursor advance are no-ops", async () => {
    const disclosed = disclose([wk(1, "ta", user(U.a), "W", false)]);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await applyEvent(c, disclosed); // committed ...
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const n = await ledgerN(U.a);
    // ... but the process died before it moved its cursor: the next run reads the same event again
    const r = await consumeLeague(pool, memorySource([disclosed]), LEAGUE);
    expect(r).toMatchObject({ events: 1, postings: 0 });
    expect(await ledgerN(U.a)).toBe(n);
    expect((await bal(U.a))!.available).toBe(START + 20);
  });

  maybe("out-of-order revisions end where in-order delivery would: the latest wins and a stale one is a zero audit entry", async () => {
    const r1 = wk(1, "ta", user(U.a), "W", false, 1); // 20
    const r2 = wk(1, "ta", user(U.a), "L", false, 2); // 5
    const r3 = wk(1, "ta", user(U.a), "W", true, 3); // 30
    const events = [disclose([r1]), ev("week.revised", [r3], { week: 1 }), ev("week.revised", [r2], { week: 1 })];
    await consumeLeague(pool, memorySource(events), LEAGUE);
    expect((await bal(U.a))!.available).toBe(START + 30);
    const stale = (await pool.query(`SELECT outcome, delta FROM reward_applications WHERE league_id=$1 AND revision = 2`, [LEAGUE])).rows[0];
    expect(stale).toMatchObject({ outcome: "stale_revision" });
    expect(Number(stale.delta)).toBe(0);
  });

  maybe("a correction before disclosure is simply the entitlement at disclosure (no leak, no double posting)", async () => {
    const events = [ev("week.finalized", [wk(2, "ta", user(U.a), "L", false, 1)], { week: 2 }), ev("week.revised", [wk(2, "ta", user(U.a), "W", false, 2)], { week: 2 }), disclose([wk(2, "ta", user(U.a), "W", false, 2)], 1, 4)];
    await consumeLeague(pool, memorySource(events), LEAGUE);
    expect((await bal(U.a))!.available).toBe(START + 20);
    expect(await ledgerN(U.a)).toBe(2);
  });

  maybe("a batch that cannot be applied whole is applied not at all (incomplete fact refused, nothing half-posted)", async () => {
    const bad = { ...wk(1, "tb", user(U.b), "W", false), result: undefined } as unknown as RewardFact;
    const events = [disclose([wk(1, "ta", user(U.a), "W", false), bad])];
    await expect(consumeLeague(pool, memorySource(events), LEAGUE)).rejects.toThrow(/incomplete fact/);
    expect(await bal(U.a)).toBeNull();
    expect(await ledgerN(U.a)).toBe(0);
  });

  maybe("a hole in the outbox sequence stops the reader and moves nothing", async () => {
    const events = [ev("week.finalized", [wk(1, "ta", user(U.a), "W", false)], { week: 1 })];
    events.push({ ...disclose([wk(1, "ta", user(U.a), "W", false)]), seq: 5 });
    const src = memorySource(events);
    await expect(consumeLeague(pool, src, LEAGUE)).rejects.toThrow(/hole/);
    expect(await src.getCursor(CONSUMER, LEAGUE)).toBe(1); // the first event applied, the hole did not
    expect(await bal(U.a)).toBeNull(); // (the first event was only a finalized fact)
  });

  maybe("season placement: members are paid at disclosure; AI places are unissued; a non-member at completion gets nothing", async () => {
    const final = comp(10, { 2: ["ta", user(U.a), true], 3: ["tb", user(U.b), true], 4: ["tc", user(U.c), false], 1: ["tai", { kind: "ai" }, null] });
    const events = [ev("season.completed", final), disclose(final, 14, 18)];
    await consumeLeague(pool, memorySource(events), LEAGUE);
    expect((await bal(U.a))!.available).toBe(START + 120);
    expect((await bal(U.b))!.available).toBe(START + 70);
    expect(await bal(U.c)).toBeNull(); // 4th, but not a member at completion: no award, no account opened
  });

  maybe("a four-team competition pays the equal-area table (142/58/14/2); the size and rule are pinned and a correction is only the difference", async () => {
    const r1 = comp(4, { 2: ["ta", user(U.a), true], 3: ["tb", user(U.b), true], 1: ["tai", { kind: "ai" }, null] }, 1); // AI 1st: 142 unissued
    const events: RewardEvent[] = [ev("season.completed", r1), disclose(r1, 14, 18)];
    const src = memorySource(events);
    await consumeLeague(pool, src, LEAGUE);
    expect((await bal(U.a))!.available).toBe(START + 58);
    expect((await bal(U.b))!.available).toBe(START + 14);
    const pinned = (await pool.query(`SELECT rule_version, formula_version, competition_size, competition_format FROM reward_entitlements WHERE league_id=$1 AND user_id=$2`, [LEAGUE, U.a])).rows[0];
    expect(pinned).toMatchObject({ rule_version: "fantasy-playtest-v2-set-lineup", formula_version: "equal-area-v1", competition_size: 4, competition_format: "fantasy-comp-1" });
    // a correction restates the whole competition: U.a moves 2nd -> 1st (142), the AI 2nd, U.b stays 3rd: only +84 posts for U.a, nothing for U.b
    const r2 = comp(4, { 1: ["ta", user(U.a), true], 3: ["tb", user(U.b), true], 2: ["tai", { kind: "ai" }, null] }, 2);
    events.push(ev("season.revised", r2));
    await consumeLeague(pool, src, LEAGUE);
    expect((await bal(U.a))!.available).toBe(START + 142);
    expect((await bal(U.b))!.available).toBe(START + 14);
    expect(await ledgerN(U.b)).toBe(2); // the start and the one award: unchanged by the correction
  });

  maybe("a season that is not the complete, consistent competition is refused whole (size is an explicit fact, never counted from what arrived)", async () => {
    const partial = comp(10, { 1: ["ta", user(U.a), true] }).slice(0, 4); // 4 of 10 delivered
    await expect(consumeLeague(pool, memorySource([disclose(partial, 14, 18)]), LEAGUE)).rejects.toThrow(/not the complete competition/);
    seq = 0;
    const noSize = { ...comp(4, { 1: ["ta", user(U.a), true] })[0]!, competition: undefined } as unknown as RewardFact;
    await expect(consumeLeague(pool, memorySource([disclose([noSize], 14, 18)]), LEAGUE)).rejects.toThrow(/incomplete fact/);
    seq = 0;
    const dupRank = comp(4, { 1: ["ta", user(U.a), true] }); dupRank[3] = { ...dupRank[3]!, rank: 1 };
    await expect(consumeLeague(pool, memorySource([disclose(dupRank, 14, 18)]), LEAGUE)).rejects.toThrow(/not the complete competition/);
    expect(await bal(U.a)).toBeNull();
    seq = 0;
    // the size is immutable once pinned
    const ok = comp(4, { 1: ["ta", user(U.a), true] }, 1);
    const resized = comp(6, { 1: ["ta", user(U.a), true] }, 2);
    await expect(consumeLeague(pool, memorySource([disclose(ok, 14, 18), ev("season.revised", resized)]), LEAGUE)).rejects.toThrow(/competition size changed/);
  });

  maybe("a reward corrected down after spending becomes attributed recovery, and the SAME reward corrected back cancels it at 100% (E1)", async () => {
    const rev = (rank: number, revision: number) => ev("season.revised", comp(10, { [rank]: ["ta", user(U.a), true] }, revision));
    const events: RewardEvent[] = [disclose(comp(10, { 1: ["ta", user(U.a), true] }, 1), 14, 18)];
    const src = memorySource(events);
    await consumeLeague(pool, src, LEAGUE); // +200
    expect((await bal(U.a))!.available).toBe(START + 200);
    // the player has since spent down to 60 available with 100 reserved on a bet
    await pool.query(`UPDATE points_accounts SET available = 60, reserved = 100 WHERE league_id=$1 AND user_id=$2`, [LEAGUE, U.a]);
    // revision 2: 3rd place (70): -130, of which only the 60 available is taken; the reserved stake is never debited
    events.push(rev(3, 2));
    await consumeLeague(pool, src, LEAGUE);
    expect(await bal(U.a)).toMatchObject({ available: 0, reserved: 100, recoveryDue: 70 });
    // revision 3: 2nd (120): +50 cancels recovery first
    events.push(rev(2, 3));
    await consumeLeague(pool, src, LEAGUE);
    expect(await bal(U.a)).toMatchObject({ available: 0, reserved: 100, recoveryDue: 20 });
    // revision 4: 1st (200): +80 cancels the last 20 and the remaining 60 is spendable again: exactly the pre-error state
    events.push(rev(1, 4));
    await consumeLeague(pool, src, LEAGUE);
    expect(await bal(U.a)).toMatchObject({ available: 60, reserved: 100, recoveryDue: 0 });
  });

  maybe("a first posting is an eligible grant: half of it repays unrelated recovery (floor, capped)", async () => {
    // an unrelated debt of 70 on U.b, recorded the way a correction would
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const { ensureAccount, correct } = await import("../src/economy/ledger.js");
      await ensureAccount(c, { leagueId: LEAGUE, userId: U.b });
      await c.query(`UPDATE points_accounts SET available = 0 WHERE league_id=$1 AND user_id=$2`, [LEAGUE, U.b]);
      await correct(c, { leagueId: LEAGUE, userId: U.b }, { delta: -70, key: "seed-debt", rewardKey: "other-reward" });
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    expect((await bal(U.b))!.recoveryDue).toBe(70);
    await consumeLeague(pool, memorySource([disclose([wk(1, "tb", user(U.b), "W", false)])]), LEAGUE); // 20 earned
    expect(await bal(U.b)).toMatchObject({ available: 10, recoveryDue: 60 }); // 10 collected (50%), 10 spendable
  });
});
