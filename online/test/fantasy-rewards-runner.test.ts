import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { pool } from "../src/db.js";
import { createOnlineLeague } from "../src/leagues.js";
import { balanceOf } from "../src/economy/ledger.js";
import { consumeLeague, currentRuleVersion, setRewardsEnabledForTest, weekEntitlement, type RewardWeekFact } from "../src/economy/fantasyRewards.js";
import { runRewardsPass, startRewardsRunner } from "../src/economy/rewardsRunner.js";
import { advanceCursor, getCursor, leaguesWithUnread, readEvents } from "../src/fantasy/facts.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/** The payout step over the REAL outbox tables. The facts in it are written by this file in the producer's shape. */
const stamp = Date.now();
let LEAGUE = "";
const U = { set: `rr_set_${stamp}`, idle: `rr_idle_${stamp}`, auto: `rr_auto_${stamp}`, clock: `rr_clock_${stamp}` };
let reachable = false;
let seq = 0;
let season = 0;

type Provenance = RewardWeekFact["lineup"]["provenance"];
const fact = (s: number, week: number, user: string, provenance: Provenance, at: string | null, revision = 1, result: "W" | "L" = "W") => ({
  kind: "fantasy-week", key: `fantasy:${LEAGUE}:${s}:w${week}:${user}:r${revision}`, leagueId: LEAGUE, season: s, week, teamId: user,
  owner: { kind: "user", userId: user }, result, highScore: false, lineup: { provenance, actor: user, at }, revision,
});
async function emit(s: number, facts: unknown[]): Promise<void> {
  seq++;
  await pool.query(
    `INSERT INTO fantasy_events (league_id, seq, event_id, kind, batch_id, dedupe_key, season, week, payload) VALUES ($1,$2,$3,'block.disclosable',$4,$4,$5,NULL,$6)`,
    [LEAGUE, seq, `${LEAGUE}-e${seq}`, `${LEAGUE}-b${seq}`, s, JSON.stringify({ facts, block: { first: 1, last: 4 } })],
  );
}
/** every human's week, each with a lineup made a different way */
const week = (s: number, w: number) => [
  fact(s, w, U.set, "human_submitted", "2026-09-01T00:00:00.000Z"),
  fact(s, w, U.idle, "automatic_fallback", "2026-09-01T00:00:00.000Z"),
  fact(s, w, U.auto, "human_delegated", "2026-09-01T00:00:00.000Z"),
  fact(s, w, U.clock, "human_delegated", null), // the server's autopilot after a missed draft clock
];
const available = async (u: string): Promise<number | null> => {
  const c = await pool.connect();
  try {
    return (await balanceOf(c, { leagueId: LEAGUE, userId: u })).available;
  } catch {
    return null;
  } finally {
    c.release();
  }
};
const count = async (sql: string) => Number((await pool.query<{ n: string }>(sql, [LEAGUE])).rows[0]!.n);
const START = 600;
/** Another suite's league in the same database, with unread events: nothing in this file may read it, mark it or pay it. */
let BYSTANDER = "";
const untouched = async () => {
  for (const table of ["reward_floors", "fantasy_event_cursors", "points_ledger", "reward_entitlements"]) {
    expect(Number((await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE league_id = $1`, [BYSTANDER])).rows[0]!.n), table).toBe(0);
  }
};

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return requireDatabaseInCi("DATABASE_URL is not set");
  const a = await prepareDatabase(pool);
  reachable = a.reachable;
  if (!a.reachable) return requireDatabaseInCi(`database: ${a.failure}`);
  for (const u of Object.values(U)) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  BYSTANDER = (await createOnlineLeague(U.set, { name: "Payout bystander", humanSlots: 4 })).leagueId;
  const s = (await pool.query<{ season: number }>(`SELECT season FROM league_state WHERE league_id = $1`, [BYSTANDER])).rows[0]!.season;
  await pool.query(`INSERT INTO fantasy_leagues (league_id, season, status) VALUES ($1, $2, 'active')`, [BYSTANDER, s]);
  await pool.query(
    `INSERT INTO fantasy_events (league_id, seq, event_id, kind, batch_id, dedupe_key, season, week, payload) VALUES ($1,1,$2,'block.disclosable',$3,$3,$4,NULL,$5)`,
    [BYSTANDER, `${BYSTANDER}-e1`, `${BYSTANDER}-b1`, s, JSON.stringify({ facts: [], block: { first: 1, last: 4 } })],
  );
});
afterEach(async () => {
  if (reachable) await untouched();
});
beforeEach(async () => {
  setRewardsEnabledForTest(true);
  process.env.FANTASY_REWARDS_PAY_UNSET_LINEUP = "0"; // most cases here watch who is NOT paid: the lineup rule, when a server sets it
  if (!reachable) return;
  if (LEAGUE) await pool.query(`DELETE FROM leagues WHERE id = $1`, [LEAGUE]);
  LEAGUE = (await createOnlineLeague(U.set, { name: "Payout runner", humanSlots: 4 })).leagueId;
  season = (await pool.query<{ season: number }>(`SELECT season FROM league_state WHERE league_id = $1`, [LEAGUE])).rows[0]!.season;
  await pool.query(`INSERT INTO fantasy_leagues (league_id, season, status) VALUES ($1, $2, 'active')`, [LEAGUE, season]);
  seq = 0;
});
afterAll(async () => {
  setRewardsEnabledForTest(null);
  delete process.env.FANTASY_REWARDS_PAY_UNSET_LINEUP;
  if (reachable) {
    await pool.query(`DELETE FROM leagues WHERE id = ANY($1)`, [[LEAGUE, BYSTANDER]]).catch(() => {});
    for (const u of Object.values(U)) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});
const maybe = (name: string, fn: () => Promise<void>) =>
  it(process.env.DATABASE_URL ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  }, 60_000);

/** a pass over this file's league only: with rewards on, an unscoped one would consume other suites' leagues */
const pass = () => runRewardsPass(pool, undefined, [LEAGUE]);

describe("who is paid a week (pure; a GM with no lineup is paid: owner-approved)", () => {
  const f = (provenance: Provenance, at: string | null) => ({ ...fact(2026, 1, "u", provenance, at), leagueId: "x" }) as unknown as RewardWeekFact;
  it("by default pays every human team, lineup or not", () => {
    const v = currentRuleVersion({});
    expect(v).toBe("fantasy-playtest-v2");
    expect(weekEntitlement(f("human_submitted", "t"), v)).toBe(20);
    expect(weekEntitlement(f("human_delegated", null), v)).toBe(20);
    expect(weekEntitlement(f("automatic_fallback", "t"), v)).toBe(20);
  });
  it("can be set to need a lineup the owner submitted or delegated", () => {
    const v = currentRuleVersion({ FANTASY_REWARDS_PAY_UNSET_LINEUP: "0" });
    expect(v).toBe("fantasy-playtest-v2-set-lineup");
    expect(weekEntitlement(f("human_submitted", "t"), v)).toBe(20);
    expect(weekEntitlement(f("human_delegated", "t"), v)).toBe(20);
    expect(weekEntitlement(f("human_delegated", null), v)).toBe(0);
    expect(weekEntitlement(f("automatic_fallback", "t"), v)).toBe(0);
  });
});

describe("the payout step", () => {
  maybe("off: no timer, no pass, nothing read or written", async () => {
    setRewardsEnabledForTest(null); // the real switches: REWARDS_APPROVED is false
    process.env.FANTASY_REWARDS_ENABLED = "1";
    try {
      await emit(season, week(season, 1));
      expect(await runRewardsPass()).toMatchObject({ skipped: "disabled", leagues: 0 });
      startRewardsRunner(10)();
      expect(await count(`SELECT count(*) AS n FROM reward_floors WHERE league_id = $1`)).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM fantasy_event_cursors WHERE league_id = $1`)).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM points_ledger WHERE league_id = $1`)).toBe(0);
    } finally {
      delete process.env.FANTASY_REWARDS_ENABLED;
    }
  });

  maybe("never pays seasons already played, and pays the current one and later", async () => {
    await emit(season - 2, week(season - 2, 1));
    await emit(season - 1, week(season - 1, 1));
    await emit(season, week(season, 1));
    const first = await pass();
    expect(first.failed).toEqual([]);
    expect(await available(U.set)).toBe(START + 20);
    expect(await count(`SELECT count(*) AS n FROM reward_entitlements WHERE league_id = $1 AND season < ${season}`)).toBe(0);
    expect(await getCursor("wallet", LEAGUE)).toBe(3); // the old ones are passed over, not left to be paid later
    // the floor does not move with the league
    await pool.query(`UPDATE league_state SET season = season + 1 WHERE league_id = $1`, [LEAGUE]);
    await emit(season + 1, week(season + 1, 1));
    await pass();
    expect(await available(U.set)).toBe(START + 40);
    expect(await count(`SELECT from_season AS n FROM reward_floors WHERE league_id = $1`)).toBe(season);
  });

  maybe("records the first season for a fantasy league that has no events yet", async () => {
    await pass();
    expect(await count(`SELECT from_season AS n FROM reward_floors WHERE league_id = $1`)).toBe(season);
  });

  maybe("run again, twice at once, or after a lost cursor, it pays once", async () => {
    await emit(season, week(season, 1));
    await emit(season, week(season, 2));
    const both = await Promise.all([pass(), pass()]);
    expect(both.flatMap((r) => r.failed)).toEqual([]);
    await pass();
    await pool.query(`DELETE FROM fantasy_event_cursors WHERE league_id = $1`, [LEAGUE]);
    await pass();
    await Promise.all([consumeLeague(pool, { readEvents, getCursor, advanceCursor, leaguesWithUnread }, LEAGUE), pass()]);
    expect(await available(U.set)).toBe(START + 40);
    expect(await available(U.auto)).toBe(START + 40);
    expect(await available(U.idle)).toBeNull(); // nothing earned: no account is even opened
    expect(await available(U.clock)).toBeNull();
    expect(await count(`SELECT count(*) AS n FROM points_ledger WHERE league_id = $1 AND idempotency_key LIKE 'reward:%'`)).toBe(4);
  });

  maybe("pays a block once, as the sum of its weeks; a corrected week posts only the difference, once", async () => {
    delete process.env.FANTASY_REWARDS_PAY_UNSET_LINEUP;
    const rows = async () => (await pool.query<{ idempotency_key: string; delta: string }>(`SELECT idempotency_key, available_delta AS delta FROM points_ledger WHERE league_id = $1 AND user_id = $2 AND idempotency_key LIKE 'reward:%' ORDER BY idempotency_key`, [LEAGUE, U.set])).rows.map((r) => [r.idempotency_key, Number(r.delta)]);
    const block = [...week(season, 1), ...week(season, 2), ...week(season, 3)];
    await emit(season, block);
    await pass();
    await emit(season, block); // the same facts again
    await pass();
    const id = `reward:${LEAGUE}:${season}:b1:${U.set}`;
    expect(await rows()).toEqual([[`${id}:r3`, 60]]);
    await emit(season, [fact(season, 2, U.set, "human_submitted", "t", 2, "L")]);
    await pass();
    await pass();
    expect(await rows()).toEqual([[`${id}:r3`, 60], [`${id}:r4`, -15]]);
    expect(await available(U.set)).toBe(START + 45);
  });

  maybe("by default every human team is paid; a correction keeps the rule it was first paid under", async () => {
    delete process.env.FANTASY_REWARDS_PAY_UNSET_LINEUP;
    await emit(season, week(season, 1));
    await pass();
    expect(await available(U.idle)).toBe(START + 20);
    process.env.FANTASY_REWARDS_PAY_UNSET_LINEUP = "0";
    await emit(season, [fact(season, 1, U.idle, "automatic_fallback", "t", 2, "L")]);
    await pass();
    expect(await available(U.idle)).toBe(START + 5);
  });

  maybe("one league that cannot be read does not stop the others, and is retried", async () => {
    await emit(season, week(season, 1));
    seq++; // a hole
    await emit(season, week(season, 3));
    const r = await pass();
    expect(r.failed).toContain(LEAGUE);
    expect(await available(U.set)).toBe(START + 20);
    expect((await pass()).failed).toContain(LEAGUE);
    expect(await available(U.set)).toBe(START + 20);
  });
});
