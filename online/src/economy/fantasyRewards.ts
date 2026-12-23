/**
 * THE WALLET'S SIDE OF THE FANTASY FACTS INTERFACE. Fantasy publishes complete, revisioned FACTS in an append-only outbox and states
 * no amount; this module reads them and computes Credit entitlements under the pinned rules below, posting to the one shared wallet
 * (`ledger.ts`). Nothing here creates a second wallet.
 *
 * OFF. Rewards are not approved: `REWARDS_APPROVED` is false and `consumeLeague` does nothing (it does not even read the outbox or
 * move a cursor) unless it is flipped AND the server sets FANTASY_REWARDS_ENABLED=1. Agreeing this interface enables nothing.
 *
 * Rules (owner-approved for PLAYTESTING only; not proven balanced):
 *   - a human's week: win 20, tie 10, loss 5, plus 10 when they hold the week's top score (every tied holder);
 *   - season placement by the published unique rank: 200 120 70 70 40 20 10 10 0 0, only to an account that was a member at the
 *     completion checkpoint (`memberAtCompletion`, frozen by fantasy; later changes of membership do not change it);
 *   - an AI (or ownerless) team never receives Credits, and what it would have earned is unissued, never redistributed.
 *
 * DISCLOSURE. A fact is final inside the advance that simulates its block, but a result must not move a balance before the league has
 * moved past the block. The only trigger that makes a reward spendable is fantasy's `block.disclosable` event (the checkpoint that
 * LEAVES the block). `week.finalized` / `season.completed` only record the entitlement as pending; a correction (`*.revised`) of a
 * block that is already disclosed is applied at once as a signed difference.
 *
 * REVISIONS. Every revision is a complete restated fact for its logical reward. The highest revision wins; an equal or lower one is
 * an audit entry with no effect. The wallet applies `entitlement(latest) - recognised` once, under the key `reward:<logical id>:r<n>`.
 * A decrease the player can no longer cover becomes attributed recovery (`ledger.correct`), and a later increase of the SAME reward
 * cancels it at 100%. The first posting is a grant of an eligible category (50% of it collects unrelated recovery); a first posting
 * of 0 posts nothing.
 */
import type pg from "pg";

import { WalletRefusal, correct, ensureAccount, grant, lockAccount } from "./ledger.js";

export const REWARD_RULES = {
  version: "fantasy-playtest-v1",
  weekly: { W: 20, T: 10, L: 5 } as const,
  highScoreBonus: 10,
  placement: [200, 120, 70, 70, 40, 20, 10, 10, 0, 0] as readonly number[],
} as const;

/** The one visible switch. A change that turns rewards on has to flip this (with the owner's approval), not add a call quietly. */
export let REWARDS_APPROVED: boolean = false;
let override: boolean | null = null;
export const setRewardsEnabledForTest = (v: boolean | null): void => {
  override = v;
};
export const rewardsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => override ?? (REWARDS_APPROVED && env.FANTASY_REWARDS_ENABLED === "1");

export type RewardOwner = { kind: "user"; userId: string } | { kind: "ai" } | { kind: "none" };
export interface RewardWeekFact {
  kind: "fantasy-week";
  key: string;
  leagueId: string;
  season: number;
  week: number;
  teamId: string;
  owner: RewardOwner;
  result: "W" | "L" | "T";
  highScore: boolean;
  revision: number;
}
export interface RewardSeasonFact {
  kind: "fantasy-final";
  key: string;
  leagueId: string;
  season: number;
  teamId: string;
  owner: RewardOwner;
  rank: number;
  memberAtCompletion: boolean | null;
  revision: number;
}
export type RewardFact = RewardWeekFact | RewardSeasonFact;
export interface RewardEvent {
  leagueId: string;
  seq: number;
  eventId: string;
  kind: "week.finalized" | "week.revised" | "season.completed" | "season.revised" | "block.disclosable";
  batchId: string;
  season: number;
  week: number | null;
  facts: RewardFact[];
  block?: { first: number; last: number };
}

/** The fantasy read API (facts.ts), as the wallet uses it. The consumer name is the wallet's own. */
export interface FantasySource {
  readEvents(leagueId: string, afterSeq: number, limit: number): Promise<RewardEvent[]>;
  getCursor(consumer: string, leagueId: string): Promise<number>;
  advanceCursor(consumer: string, leagueId: string, seq: number): Promise<number>;
  leaguesWithUnread(consumer: string): Promise<{ leagueId: string; lastSeq: number; cursor: number }[]>;
}
export const CONSUMER = "wallet";

export class RewardRefusal extends Error {}

/** What a human is owed for one week fact. 0 for an AI or ownerless team. */
export function weekEntitlement(f: RewardWeekFact): number {
  if (f.owner.kind !== "user") return 0;
  return REWARD_RULES.weekly[f.result] + (f.highScore ? REWARD_RULES.highScoreBonus : 0);
}
/** What a human is owed for the season placement. 0 for an AI, an ownerless team, a non-member at completion, or a rank with no award. */
export function seasonEntitlement(f: RewardSeasonFact): number {
  if (f.owner.kind !== "user" || f.memberAtCompletion !== true) return 0;
  return REWARD_RULES.placement[f.rank - 1] ?? 0;
}
export const entitlementOf = (f: RewardFact): number => (f.kind === "fantasy-week" ? weekEntitlement(f) : seasonEntitlement(f));
export const logicalIdOf = (f: RewardFact): string =>
  f.kind === "fantasy-week" ? `${f.leagueId}:${f.season}:w${f.week}:${(f.owner as { userId: string }).userId}` : `${f.leagueId}:${f.season}:final:${(f.owner as { userId: string }).userId}`;
export const applicationKey = (logicalId: string, revision: number): string => `reward:${logicalId}:r${revision}`;

/** A fact the wallet will act on must be a COMPLETE restated fact: a partial one is refused, never guessed at. */
function assertComplete(f: RewardFact, ev: RewardEvent): void {
  const bad = (why: string): never => {
    throw new RewardRefusal(`fantasy event ${ev.leagueId}#${ev.seq}: incomplete fact (${why})`);
  };
  if (!f || typeof f !== "object") bad("not an object");
  if (f.leagueId !== ev.leagueId) bad("another league");
  if (!Number.isInteger(f.revision) || f.revision < 1 || !Number.isInteger(f.season) || typeof f.teamId !== "string" || !f.owner) bad("identity or revision missing");
  if (f.kind === "fantasy-week") {
    if (!Number.isInteger(f.week) || !["W", "L", "T"].includes(f.result) || typeof f.highScore !== "boolean") bad("week result missing");
  } else if (f.kind === "fantasy-final") {
    if (!Number.isInteger(f.rank) || f.rank < 1) bad("rank missing");
    if (f.owner.kind === "user" && typeof f.memberAtCompletion !== "boolean") bad("memberAtCompletion missing on a human season fact");
  } else bad("unknown kind");
}

interface Entitlement {
  logical_id: string;
  user_id: string;
  kind: "fantasy_weekly" | "fantasy_placement";
  season: number;
  week: number | null;
  last_revision: number;
  pending_amount: string;
  recognised: string;
  posted: boolean;
  disclosed: boolean;
}

/**
 * Applies one outbox event in ONE transaction (the caller's): entitlement rows are locked by logical id, wallet rows by ascending
 * user id, and every posting is idempotent under its reward key, so a duplicate, a retry after a crash, or a second consumer changes nothing.
 * Returns the number of ledger postings made.
 */
export async function applyEvent(c: pg.PoolClient, ev: RewardEvent): Promise<number> {
  for (const f of ev.facts) assertComplete(f, ev);
  const touched = new Set<string>();
  for (const f of ev.facts) {
    if (f.owner.kind !== "user") continue; // an AI or ownerless team has no account: no entitlement is ever created
    const logical = logicalIdOf(f);
    const amount = entitlementOf(f);
    const kind = f.kind === "fantasy-week" ? "fantasy_weekly" : "fantasy_placement";
    await c.query(
      `INSERT INTO reward_entitlements (league_id, logical_id, user_id, kind, season, week, rule_version, last_revision, pending_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,0) ON CONFLICT (league_id, logical_id) DO NOTHING`,
      [ev.leagueId, logical, f.owner.userId, kind, f.season, f.kind === "fantasy-week" ? f.week : null, REWARD_RULES.version],
    );
    const row = (await c.query<Entitlement>(`SELECT * FROM reward_entitlements WHERE league_id = $1 AND logical_id = $2 FOR UPDATE`, [ev.leagueId, logical])).rows[0]!;
    if (f.revision < row.last_revision) {
      // out of order: an older revision than one already seen is a zero audit entry (its own key, so it never stands in for a real application)
      await c.query(`INSERT INTO reward_applications (league_id, key, logical_id, revision, outcome, delta) VALUES ($1,$2,$3,$4,'stale_revision',0) ON CONFLICT DO NOTHING`, [ev.leagueId, `${applicationKey(logical, f.revision)}:stale:${ev.eventId}`, logical, f.revision]);
    } else if (f.revision > row.last_revision) {
      await c.query(`UPDATE reward_entitlements SET last_revision = $3, pending_amount = $4 WHERE league_id = $1 AND logical_id = $2`, [ev.leagueId, logical, f.revision, amount]);
    } // an equal revision is the same fact delivered again (or carried by the disclosure): nothing to record
    if (ev.kind === "block.disclosable") {
      await c.query(`UPDATE reward_entitlements SET disclosed = TRUE WHERE league_id = $1 AND logical_id = $2`, [ev.leagueId, logical]);
    }
    touched.add(logical);
  }
  // post whatever is disclosed and differs from what the wallet has recognised: wallet rows in ascending user id
  const rows = (
    await c.query<Entitlement>(
      `SELECT * FROM reward_entitlements WHERE league_id = $1 AND logical_id = ANY($2) AND disclosed ORDER BY user_id, logical_id`,
      [ev.leagueId, [...touched]],
    )
  ).rows;
  let posted = 0;
  let lastUser = "";
  for (const r of rows) {
    const w = { leagueId: ev.leagueId, userId: r.user_id };
    const key = applicationKey(r.logical_id, r.last_revision);
    const done = await c.query(`SELECT 1 FROM reward_applications WHERE league_id = $1 AND key = $2`, [ev.leagueId, key]);
    if (done.rowCount) continue;
    const delta = Number(r.pending_amount) - Number(r.recognised);
    let outcome: "posted" | "unchanged" = "unchanged";
    if (delta !== 0) {
      // a wallet is opened (and locked) only for a real posting: a zero entitlement never creates an account
      if (r.user_id !== lastUser) {
        await ensureAccount(c, w);
        await lockAccount(c, w);
        lastUser = r.user_id;
      }
      const ref: [string, string] = ["reward", r.logical_id];
      if (!r.posted && delta > 0) await grant(c, w, { amount: delta, key, kind: r.kind, ref });
      else await correct(c, w, { delta, key, rewardKey: r.logical_id, ref, meta: { rule: REWARD_RULES.version, revision: r.last_revision } });
      outcome = "posted";
      posted++;
    }
    await c.query(`UPDATE reward_entitlements SET recognised = pending_amount, posted = posted OR $3 WHERE league_id = $1 AND logical_id = $2`, [ev.leagueId, r.logical_id, outcome === "posted"]);
    await c.query(`INSERT INTO reward_applications (league_id, key, logical_id, revision, outcome, delta) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [ev.leagueId, key, r.logical_id, r.last_revision, outcome, delta]);
  }
  return posted;
}

export interface ConsumeResult {
  skipped?: "disabled";
  events: number;
  postings: number;
  cursor: number;
}

/**
 * Reads the league's outbox from the wallet's own cursor, applies each event in its own transaction, and advances the cursor only
 * after that transaction commits (a crash in between replays the event, which is a no-op by key). A hole in `seq` stops it, loudly.
 * Does nothing at all while rewards are off.
 */
export async function consumeLeague(pool: pg.Pool, source: FantasySource, leagueId: string, limit = 200): Promise<ConsumeResult> {
  if (!rewardsEnabled()) return { skipped: "disabled", events: 0, postings: 0, cursor: 0 };
  let cursor = await source.getCursor(CONSUMER, leagueId);
  let events = 0;
  let postings = 0;
  for (;;) {
    const batch = await source.readEvents(leagueId, cursor, limit);
    if (!batch.length) break;
    for (const ev of batch) {
      if (ev.seq !== cursor + 1) throw new WalletRefusal(`fantasy outbox for ${leagueId} has a hole after ${cursor} (next is ${ev.seq})`, "ledger");
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        postings += await applyEvent(c, ev);
        await c.query("COMMIT");
      } catch (err) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
      cursor = await source.advanceCursor(CONSUMER, leagueId, ev.seq);
      events++;
    }
  }
  return { events, postings, cursor };
}
