/**
 * The shared points wallet's configuration. ONE object; nothing else in the server hard-codes an amount.
 *
 * Amounts are config values. Owner-approved: every human participant receives the same starting balance, a 240-Credit
 * seasonal allowance split exactly across the format's windows, and general recovery of 50% (rounded down) of each eligible grant.
 * Everything else is provisional.
 */
export const ECONOMY_CONFIG = {
  /** Points every human participant receives once per league. PROVISIONAL (the economy design's proposal). */
  startingBalance: 600,
  /** The same TOTAL seasonal allowance for every eligible human, whatever the number of windows (owner-approved playtest value). */
  seasonAllowance: 240,
  /** The share of each ELIGIBLE grant that repays recovery_due (floor, capped at what is owed). */
  recoveryRate: 0.5,
} as const;

/**
 * Whether a team's WEEKLY fantasy pay (result and top-score bonus) needs a lineup its owner set or explicitly delegated for that block.
 * NOT APPROVED BY THE OWNER: undecided, and on by default because the calibration review recommended it (a GM who never opens fantasy
 * would otherwise earn every week). `FANTASY_REWARDS_PAY_UNSET_LINEUP=1` pays every human team instead. It only matters once rewards
 * are on, which they are not. Season placement is not affected.
 */
export const weeklyPayNeedsLineup = (env: NodeJS.ProcessEnv = process.env): boolean => env.FANTASY_REWARDS_PAY_UNSET_LINEUP !== "1";

/** Grant categories that collect general recovery. Refunds, released reservations, wager payouts, relief grants and unrelated corrections never do. */
export const RECOVERY_ELIGIBLE = new Set(["block_allowance", "fantasy_weekly", "fantasy_placement"]);

let allowanceOverride: boolean | null = null;
/** The seasonal allowance is credited unless a server sets BETTING_ALLOWANCE=0. Tests may force it either way. */
export const allowanceOn = (env: NodeJS.ProcessEnv = process.env): boolean => allowanceOverride ?? env.BETTING_ALLOWANCE !== "0";
export const setAllowanceForTest = (v: boolean | null): void => {
  allowanceOverride = v;
};
