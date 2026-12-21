/**
 * Betting configuration: ONE object. EVERY VALUE IS PROVISIONAL AND NONE IS OWNER-APPROVED.
 *
 * The wallet figures follow the economy design's proposal (not approved); the pricing figures are this module's own defaults
 * pending a calibration study. Change a number here and nowhere else.
 */
export const BETTING_CONFIG = {
  /** Smallest and largest stake on one slip; a parlay's stake is capped lower; and a stake may not exceed this share of available points. */
  minStake: 10,
  maxStake: 100,
  maxParlayStake: 50,
  maxShareOfAvailable: 0.25,
  /** The most a participant may have reserved across every open bet at once. */
  maxOpenExposure: 250,
  /** The most any one bet can return in total (stake included); a bet that would pay more is capped and says so. */
  maxPayout: 800,
  /** Parlay size. Legs must be in different games (see rules.ts). */
  minParlayLegs: 2,
  maxParlayLegs: 3,
  /** Margin of the book, as a share of fair price, per market kind. */
  hold: { game: 0.045, future: 0.15 },
  /** Odds are decimal, to two places, kept as integers of hundredths. Floor and ceiling per leg. */
  minOddsX100: 105,
  maxOddsX100: 10_000,
  /** How long a quote may be accepted. A quote is never a promise past the lock or past a price move. */
  quoteTtlMs: 120_000,
  /** Pricing model (see pricing.ts for what each means). */
  pricing: {
    marginSd: 13.2,
    totalSd: 13.4,
    meanTotal: 40.9,
    strengthSdPoints: 5.0,
    totalPerPoint: 0.4,
    futuresIterations: 2_000,
    futuresFloor: 0.002,
  },
} as const;

export const MIN_STAKE = BETTING_CONFIG.minStake;
export const MAX_STAKE = BETTING_CONFIG.maxStake;
export const MAX_OPEN_EXPOSURE = BETTING_CONFIG.maxOpenExposure;
export const MAX_PAYOUT = BETTING_CONFIG.maxPayout;
export const MIN_PARLAY_LEGS = BETTING_CONFIG.minParlayLegs;
export const MAX_PARLAY_LEGS = BETTING_CONFIG.maxParlayLegs;
export const HOLD = BETTING_CONFIG.hold;
export const MIN_ODDS_X100 = BETTING_CONFIG.minOddsX100;
export const MAX_ODDS_X100 = BETTING_CONFIG.maxOddsX100;
export const QUOTE_TTL_MS = BETTING_CONFIG.quoteTtlMs;
export const PRICING = BETTING_CONFIG.pricing;

/** Betting is off unless a server turns it on (BETTING_ENABLED=1), and always on under test. Release 1 ships it off. */
export const bettingEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.BETTING_ENABLED === "1" || env.NODE_ENV === "test" || env.VITEST === "true";
