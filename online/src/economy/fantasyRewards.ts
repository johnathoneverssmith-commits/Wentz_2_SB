/**
 * THE WALLET'S SIDE OF THE FANTASY FACTS INTERFACE. Fantasy publishes complete, revisioned FACTS in an append-only outbox and states
 * no amount; this module reads them and computes Credit entitlements under the pinned rules below, posting to the one shared wallet
 * (`ledger.ts`). Nothing here creates a second wallet.
 *
 * OFF. Rewards are not approved: `REWARDS_APPROVED` is false and `consumeLeague` (and the runner, `rewardsRunner.ts`) does nothing (it does not even read the outbox or
 * move a cursor) unless it is flipped AND the server sets FANTASY_REWARDS_ENABLED=1. Agreeing this interface enables nothing.
 *
 * Rules (owner-approved for PLAYTESTING only; not proven balanced):
 *   - a human's week: win 20, tie 10, loss 5, plus 10 when they hold the week's top score (every tied holder);
 *   - season placement by the published unique rank: 200 120 70 70 40 20 10 10 0 0, only to an account that was a member at the
 *     completion checkpoint (`memberAtCompletion`, frozen by fantasy; later changes of membership do not change it);
 *   - an AI (or ownerless) team never receives Credits, and what it would have earned is unissued, never redistributed.
 *
 * ONE PAYMENT PER GAME BLOCK (owner-approved). Entitlements are kept per week (the audit of what was earned, under the version first
 * pinned), but the wallet is posted once per human per block: the sum of the block's weeks. A later correction of any week posts
 * the block's difference. Placement is its own posting.
 *
 * DISCLOSURE. A fact is final inside the advance that simulates its block, but a result must not move a balance before the league has
 * moved past the block. The only trigger that makes a reward spendable is fantasy's `block.disclosable` event (the checkpoint that
 * LEAVES the block). `week.finalized` / `season.completed` only record the entitlement as pending; a correction (`*.revised`) of a
 * block that is already disclosed is applied at once as a signed difference.
 *
 * REVISIONS. Every revision is a complete restated fact for its logical entitlement. The highest revision wins; an equal or lower one is
 * an audit entry with no effect. The wallet applies `entitlement(latest) - recognised` once, under the key `reward:<reward id>:r<n>`
 * (a block's reward id is `<league>:<season>:b<first week>:<user>` and its `n` the sum of its weeks' revisions, which only rises).
 * A decrease the player can no longer cover becomes attributed recovery (`ledger.correct`), and a later increase of the SAME reward
 * cancels it at 100%. The first posting is a grant of an eligible category (50% of it collects unrelated recovery); a first posting
 * of 0 posts nothing.
 *
 * NO BACK PAY. The first time a league is read with rewards on, its current season is written to `reward_floors`; events of earlier
 * seasons are passed over (the cursor moves, nothing is posted). Without it, a cursor starting at 0 would pay every retained season.
 *
 * UNSET LINEUPS (owner-approved, see `weeklyPayNeedsLineup`): every human team is paid its week, whether or not its owner set a lineup.
 * The server can be set to withhold it; the choice is part of the pinned rule version, so a correction is computed as the reward first was.
 */
import type pg from "pg";

import { weeklyPayNeedsLineup } from "./config.js";
import { WalletRefusal, correct, ensureAccount, grant, lockAccount } from "./ledger.js";

/** Approved ten-place table (playtest values; rank 1 first). */
export const TEN_PLACE = [200, 120, 70, 70, 40, 20, 10, 10, 0, 0] as const;
/** The formula that turns the ten-place table into a table for a competition of F teams. Pinned with each placement entitlement. */
export const PLACEMENT_FORMULA = "equal-area-v1";

/**
 * Equal-area mapping (owner-approved for first-playtest modelling and playtesting only). View the ten-place table T as unit-width steps on
 * [0, 10). For F teams, rank r (1-based) takes the average of T over [10(r-1)/F, 10r/F). Exact rational arithmetic in integers: scaling every
 * length by F gives E_r = sum_k overlap'(r,k) * T[k] / 10 with overlap' = max(0, min(10r, (k+1)F) - max(10(r-1), kF)). Whole Credits by largest
 * remainder: floor every E_r, give +1 to as many ranks as the deficit to the scheduled total 54F requires, ordered by remainder descending, equal
 * remainders to the BETTER (lower-numbered) rank first. F=10 is the table unchanged. F outside 1..10 is refused. For every F in 1..10 each E_r is
 * already whole, so the remainder step is a no-op at these sizes; it is kept and tested for definition.
 */
export function placementTable(F: number): number[] {
  if (!Number.isInteger(F) || F < 1 || F > 10) throw new RewardRefusal(`competition size ${F} is outside the approved 1 to 10`);
  const num: number[] = [];
  for (let r = 1; r <= F; r++) {
    let n = 0;
    for (let k = 0; k < 10; k++) {
      const overlap = Math.min(10 * r, (k + 1) * F) - Math.max(10 * (r - 1), k * F);
      if (overlap > 0) n += overlap * TEN_PLACE[k]!;
    }
    num.push(n);
  }
  const floors = num.map((n) => Math.floor(n / 10));
  const target = 54 * F;
  const deficit = target - floors.reduce((a, b) => a + b, 0);
  if (deficit < 0 || deficit > F) throw new RewardRefusal(`equal-area table for F=${F} does not reach ${target}`);
  const order = num.map((n, i) => ({ i, rem: n % 10 })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let j = 0; j < deficit; j++) floors[order[j]!.i]! += 1;
  return floors;
}

/** The reward rules, by version. A reward keeps the version it was first recognised under; a later revision never changes it. */
const PLAYTEST = { weekly: { W: 20, T: 10, L: 5 } as const, highScoreBonus: 10, placement: placementTable };
export const RULE_VERSIONS = {
  /** every human team is paid its week (owner-approved, the default) */
  "fantasy-playtest-v2": { ...PLAYTEST, weeklyNeedsLineup: false },
  /** only if a server is set to it: no weekly pay without a lineup the owner set or delegated */
  "fantasy-playtest-v2-set-lineup": { ...PLAYTEST, weeklyNeedsLineup: true },
} as const;
export type RuleVersion = keyof typeof RULE_VERSIONS;
/** The version a NEW reward is pinned to, under the server's lineup setting. */
export const currentRuleVersion = (env: NodeJS.ProcessEnv = process.env): RuleVersion => (weeklyPayNeedsLineup(env) ? "fantasy-playtest-v2-set-lineup" : "fantasy-playtest-v2");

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
  /** how the block's lineup was made (fantasy's provenance); `at` is when the owner submitted it or switched autopilot on */
  lineup: { provenance: "human_submitted" | "human_delegated" | "automatic_fallback"; at: string | null };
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
  /** the number of teams in the fantasy competition: an explicit, immutable fact field (never inferred from how many facts were delivered) */
  competition: { size: number; humanTeams?: number; aiTeams?: number; formatVersion: string };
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

/**
 * Whether the owner had a hand in the lineup: submitted it, or switched autopilot on themselves. Autopilot the SERVER switched on (a
 * missed draft clock) reads `human_delegated` too but carries no time, so it does not count.
 */
export const ownerSetLineup = (f: RewardWeekFact): boolean => f.lineup.provenance === "human_submitted" || (f.lineup.provenance === "human_delegated" && f.lineup.at !== null);

/** What a human is owed for one week fact under a rule version. 0 for an AI or ownerless team. */
export function weekEntitlement(f: RewardWeekFact, version: RuleVersion = currentRuleVersion()): number {
  if (f.owner.kind !== "user") return 0;
  const r = RULE_VERSIONS[version];
  if (r.weeklyNeedsLineup && !ownerSetLineup(f)) return 0;
  return r.weekly[f.result] + (f.highScore ? r.highScoreBonus : 0);
}
/**
 * What a human is owed for the season placement under a rule version and the PINNED competition size. 0 for an AI, an ownerless team,
 * a non-member at completion, or a rank with no award. Overall ranking: AI teams take part in the ranking and their awards are unissued.
 */
export function seasonEntitlement(f: RewardSeasonFact, version: RuleVersion = currentRuleVersion(), size: number = f.competition.size): number {
  if (f.owner.kind !== "user" || f.memberAtCompletion !== true) return 0;
  return RULE_VERSIONS[version].placement(size)[f.rank - 1] ?? 0;
}
export const entitlementOf = (f: RewardFact, version: RuleVersion = currentRuleVersion(), size?: number): number =>
  f.kind === "fantasy-week" ? weekEntitlement(f, version) : seasonEntitlement(f, version, size ?? f.competition.size);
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
    if (!f.lineup || typeof f.lineup.provenance !== "string") bad("lineup provenance missing");
  } else if (f.kind === "fantasy-final") {
    if (!Number.isInteger(f.rank) || f.rank < 1) bad("rank missing");
    const comp = f.competition as RewardSeasonFact["competition"] | undefined;
    if (!comp || !Number.isInteger(comp.size) || comp.size < 1 || comp.size > 10) bad("competition.size missing or outside 1 to 10");
    else if (typeof comp.formatVersion !== "string" || !comp.formatVersion) bad("competition.formatVersion missing");
    else if (f.rank > comp.size) bad("rank beyond the competition");
    if (f.owner.kind === "user" && typeof f.memberAtCompletion !== "boolean") bad("memberAtCompletion missing on a human season fact");
  } else bad("unknown kind");
}

interface Entitlement {
  logical_id: string;
  user_id: string;
  kind: "fantasy_weekly" | "fantasy_placement";
  season: number;
  week: number | null;
  rule_version: string;
  formula_version: string | null;
  competition_size: number | null;
  competition_format: string | null;
  last_revision: number;
  pending_amount: string;
  recognised: string;
  posted: boolean;
  disclosed: boolean;
  block_first: number | null;
}

/**
 * Applies one outbox event in ONE transaction (the caller's): entitlement rows are locked by logical id, wallet rows by ascending
 * user id, and every posting is idempotent under its reward key, so a duplicate, a retry after a crash, or a second consumer changes nothing.
 * Returns the number of ledger postings made.
 */
export async function applyEvent(c: pg.PoolClient, ev: RewardEvent): Promise<number> {
  for (const f of ev.facts) assertComplete(f, ev);
  // one applier per league at a time, until this transaction ends: two of them (overlapping passes, a second server) on different
  // events of one block lock its weeks' rows in opposite order, and Postgres ends one as a deadlock
  await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`fantasy-rewards:${ev.leagueId}`]);
  // a season restated in one event is the WHOLE competition: as many facts as the explicit size, ranks exactly 1..F, one size throughout
  const seasonFacts = ev.facts.filter((f): f is RewardSeasonFact => f.kind === "fantasy-final");
  if (seasonFacts.length) {
    const size = seasonFacts[0]!.competition.size;
    const format = seasonFacts[0]!.competition.formatVersion;
    const ranks = seasonFacts.map((f) => f.rank).sort((a, b) => a - b);
    if (seasonFacts.some((f) => f.competition.size !== size || f.competition.formatVersion !== format) || seasonFacts.length !== size || ranks.some((r, i) => r !== i + 1)) {
      throw new RewardRefusal(`fantasy event ${ev.leagueId}#${ev.seq}: the season facts are not the complete competition (size ${size}, ${seasonFacts.length} facts)`);
    }
  }
  const touched = new Set<string>();
  for (const f of ev.facts) {
    if (f.owner.kind !== "user") continue; // an AI or ownerless team has no account: no entitlement is ever created
    const logical = logicalIdOf(f);
    const kind = f.kind === "fantasy-week" ? "fantasy_weekly" : "fantasy_placement";
    await c.query(
      `INSERT INTO reward_entitlements (league_id, logical_id, user_id, kind, season, week, rule_version, formula_version, competition_size, competition_format, last_revision, pending_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0) ON CONFLICT (league_id, logical_id) DO NOTHING`,
      [ev.leagueId, logical, f.owner.userId, kind, f.season, f.kind === "fantasy-week" ? f.week : null, currentRuleVersion(), f.kind === "fantasy-final" ? PLACEMENT_FORMULA : null, f.kind === "fantasy-final" ? f.competition.size : null, f.kind === "fantasy-final" ? f.competition.formatVersion : null],
    );
    const row = (await c.query<Entitlement>(`SELECT * FROM reward_entitlements WHERE league_id = $1 AND logical_id = $2 FOR UPDATE`, [ev.leagueId, logical])).rows[0]!;
    // the rule version and the competition size were pinned when this reward was FIRST recognised; a correction is computed under them
    if (f.kind === "fantasy-final" && row.competition_size !== null && (row.competition_size !== f.competition.size || row.competition_format !== f.competition.formatVersion)) {
      throw new RewardRefusal(`fantasy event ${ev.leagueId}#${ev.seq}: competition size changed from ${row.competition_size} to ${f.competition.size} (format ${f.competition.formatVersion}) after it was pinned`);
    }
    const amount = entitlementOf(f, row.rule_version as RuleVersion, row.competition_size ?? undefined);
    if (f.revision < row.last_revision) {
      // out of order: an older revision than one already seen is a zero audit entry (its own key, so it never stands in for a real application)
      await c.query(`INSERT INTO reward_applications (league_id, key, logical_id, revision, outcome, delta) VALUES ($1,$2,$3,$4,'stale_revision',0) ON CONFLICT DO NOTHING`, [ev.leagueId, `${applicationKey(logical, f.revision)}:stale:${ev.eventId}`, logical, f.revision]);
    } else if (f.revision > row.last_revision) {
      await c.query(`UPDATE reward_entitlements SET last_revision = $3, pending_amount = $4 WHERE league_id = $1 AND logical_id = $2`, [ev.leagueId, logical, f.revision, amount]);
    } // an equal revision is the same fact delivered again (or carried by the disclosure): nothing to record
    if (ev.kind === "block.disclosable") {
      const block = f.kind === "fantasy-week" ? (ev.block?.first ?? f.week) : null;
      await c.query(`UPDATE reward_entitlements SET disclosed = TRUE, block_first = COALESCE(block_first, $3) WHERE league_id = $1 AND logical_id = $2`, [ev.leagueId, logical, block]);
    }
    touched.add(logical);
  }
  // post whatever is disclosed and differs from what the wallet has recognised: a block's weeks together, wallet rows in ascending user id
  const rows = (
    await c.query<Entitlement>(
      `SELECT * FROM reward_entitlements e WHERE league_id = $1 AND disclosed AND (logical_id = ANY($2)
         OR EXISTS (SELECT 1 FROM reward_entitlements t WHERE t.league_id = e.league_id AND t.logical_id = ANY($2) AND t.kind = 'fantasy_weekly' AND e.kind = 'fantasy_weekly'
                     AND t.user_id = e.user_id AND t.season = e.season AND t.block_first = e.block_first))
       ORDER BY user_id, season, block_first, logical_id FOR UPDATE`,
      [ev.leagueId, [...touched]],
    )
  ).rows;
  const rewards = new Map<string, Entitlement[]>();
  for (const r of rows) {
    const id = r.kind === "fantasy_weekly" ? `${ev.leagueId}:${r.season}:b${r.block_first}:${r.user_id}` : r.logical_id;
    rewards.set(id, [...(rewards.get(id) ?? []), r]);
  }
  let posted = 0;
  let lastUser = "";
  for (const [id, parts] of rewards) {
    const first = parts[0]!;
    const w = { leagueId: ev.leagueId, userId: first.user_id };
    const revision = parts.reduce((a, r) => a + r.last_revision, 0);
    const key = applicationKey(id, revision);
    const done = await c.query(`SELECT 1 FROM reward_applications WHERE league_id = $1 AND key = $2`, [ev.leagueId, key]);
    if (done.rowCount) continue;
    const delta = parts.reduce((a, r) => a + Number(r.pending_amount) - Number(r.recognised), 0);
    const paidBefore = parts.some((r) => r.posted);
    let outcome: "posted" | "unchanged" = "unchanged";
    if (delta !== 0) {
      // a wallet is opened (and locked) only for a real posting: a zero entitlement never creates an account
      if (first.user_id !== lastUser) {
        await ensureAccount(c, w);
        await lockAccount(c, w);
        lastUser = first.user_id;
      }
      const ref: [string, string] = ["reward", id];
      if (!paidBefore && delta > 0) await grant(c, w, { amount: delta, key, kind: first.kind, ref });
      else await correct(c, w, { delta, key, rewardKey: id, ref, meta: { rule: first.rule_version, formula: first.formula_version, competitionSize: first.competition_size, competitionFormat: first.competition_format, revision } });
      outcome = "posted";
      posted++;
    }
    await c.query(`UPDATE reward_entitlements SET recognised = pending_amount, posted = posted OR $3 WHERE league_id = $1 AND logical_id = ANY($2)`, [ev.leagueId, parts.map((r) => r.logical_id), outcome === "posted"]);
    await c.query(`INSERT INTO reward_applications (league_id, key, logical_id, revision, outcome, delta) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [ev.leagueId, key, id, revision, outcome, delta]);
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
 * The first season this consumer may pay in this league: the season the league was in the first time it was read with rewards on.
 * Written once and never moved, so a restart, a second server or a later rollover changes nothing.
 */
export async function recordFloor(pool: pg.Pool, leagueId: string): Promise<number> {
  await pool.query(`INSERT INTO reward_floors (league_id, consumer, from_season) SELECT league_id, $2, season FROM league_state WHERE league_id = $1 ON CONFLICT DO NOTHING`, [leagueId, CONSUMER]);
  const r = await pool.query<{ from_season: number }>(`SELECT from_season FROM reward_floors WHERE league_id = $1 AND consumer = $2`, [leagueId, CONSUMER]);
  if (!r.rows[0]) throw new RewardRefusal(`no first reward season for league ${leagueId}: nothing is paid without one`);
  return r.rows[0].from_season;
}

/**
 * Reads the league's outbox from the wallet's own cursor, applies each event in its own transaction, and advances the cursor only
 * after that transaction commits (a crash in between replays the event, which is a no-op by key). A hole in `seq` stops it, loudly.
 * Events of seasons before the league's floor are passed over. Does nothing at all while rewards are off.
 */
export async function consumeLeague(pool: pg.Pool, source: FantasySource, leagueId: string, limit = 200): Promise<ConsumeResult> {
  if (!rewardsEnabled()) return { skipped: "disabled", events: 0, postings: 0, cursor: 0 };
  const floor = await recordFloor(pool, leagueId);
  let cursor = await source.getCursor(CONSUMER, leagueId);
  let events = 0;
  let postings = 0;
  /** another server read past us while we held a batch: what it took is done */
  let takenElsewhere = 0;
  for (;;) {
    const batch = await source.readEvents(leagueId, cursor, limit);
    if (!batch.length) break;
    for (const ev of batch) {
      if (ev.seq <= takenElsewhere) continue;
      if (ev.seq !== cursor + 1) throw new WalletRefusal(`fantasy outbox for ${leagueId} has a hole after ${cursor} (next is ${ev.seq})`, "ledger");
      if (ev.season >= floor) {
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
      }
      cursor = await source.advanceCursor(CONSUMER, leagueId, ev.seq);
      if (cursor > ev.seq) takenElsewhere = cursor;
      events++;
    }
  }
  return { events, postings, cursor };
}
