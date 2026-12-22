/**
 * The shared-wallet interface (a PORT only; nothing here moves any points).
 *
 * Another workstream owns the wallet and ledger (`grant(wallet, amount, key, kind, refs)`, append-only, the key unique).
 * Fantasy's side is to expose authoritative, FINAL, idempotently-keyed facts and to call `grant` from its own
 * transaction. It does neither yet: `REWARDS_APPROVED` is a constant `false` and there is no amount anywhere in this
 * code, because the reward rules have not been approved. Do not turn it on without that approval; `settleRewards`
 * refuses to grant while it is false, whatever it is handed, and a test pins that.
 *
 * Facts:
 *  - a WEEK fact exists once the week's block is locked with statistics (committed results are final). Its `revision`
 *    is the block's correction counter, so a correction produces a NEW key (`...:r2`) and never rewrites the old one.
 *  - a SEASON fact exists once every block is locked with statistics (`fantasy_leagues.completed_at`).
 *  - only human teams (an account) can be paid; AI teams are flagged `human: false` and carry no wallet.
 *  - PRIVACY: a fact is true before anyone has watched the week. A payout is visible, so facts are `payable` only once
 *    every enrolled account that still holds a seat has revealed the week (`payableThrough`).
 */
export const REWARDS_APPROVED = false as const;

export interface FantasyWeekFact {
  key: string;
  kind: "fantasy-week";
  leagueId: string;
  season: number;
  week: number;
  teamId: string;
  /** the owning account; null for an AI manager (no wallet) */
  userId: string | null;
  human: boolean;
  /** points in hundredths */
  hundredths: number;
  opponentTeamId: string;
  result: "W" | "L" | "T";
  revision: number;
  /** every enrolled account with a seat has revealed this week */
  payable: boolean;
}

export interface FantasySeasonFact {
  key: string;
  kind: "fantasy-final";
  leagueId: string;
  season: number;
  teamId: string;
  userId: string | null;
  human: boolean;
  rank: number;
  wins: number;
  losses: number;
  ties: number;
  pointsHundredths: number;
  /** highest block revision of the season: a correction after completion changes it */
  revision: number;
  payable: boolean;
}

export const weekKey = (league: string, season: number, week: number, team: string, revision: number): string => `fantasy:${league}:${season}:w${week}:${team}:r${revision}`;
export const seasonKey = (league: string, season: number, team: string): string => `fantasy:${league}:${season}:final:${team}`;

export interface GrantRequest {
  wallet: string;
  amount: number;
  key: string;
  kind: FantasyWeekFact["kind"] | FantasySeasonFact["kind"];
  refs: Record<string, string | number>;
}
export interface WalletPort {
  grant(req: GrantRequest): Promise<{ applied: boolean }>;
}
/** Whatever the approved rules turn out to be: a pure function from a fact to an amount (or none). */
export type RewardPolicy = (fact: FantasyWeekFact | FantasySeasonFact) => number | null;

export async function settleRewards(
  port: WalletPort | null,
  facts: readonly (FantasyWeekFact | FantasySeasonFact)[],
  policy: RewardPolicy | null,
): Promise<{ granted: number; skipped: string | null }> {
  if (!REWARDS_APPROVED) return { granted: 0, skipped: "Credit rewards are not enabled: their rules have not been approved." };
  if (!port || !policy) return { granted: 0, skipped: "no wallet or policy supplied" };
  let granted = 0;
  for (const fact of facts) {
    if (!fact.human || !fact.userId || !fact.payable) continue;
    const amount = policy(fact);
    if (amount === null || amount <= 0) continue;
    const r = await port.grant({ wallet: fact.userId, amount, key: fact.key, kind: fact.kind, refs: { league: fact.leagueId, season: fact.season, team: fact.teamId } });
    if (r.applied) granted++;
  }
  return { granted, skipped: null };
}
