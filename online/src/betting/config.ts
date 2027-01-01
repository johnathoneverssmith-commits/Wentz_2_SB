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
  /**
   * Season futures reserve against their OWN limit, so a future never uses up single-game room (and the other way round).
   * `maxOpenExposure` above counts only singles and parlays.
   */
  maxOpenFuturesExposure: 200,
  /** A future's stake may not exceed this share of available points (the single-game share is `maxShareOfAvailable`). */
  maxFuturesShareOfAvailable: 0.25,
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
    /** standard deviation of a result around the book's expected margin and total: game noise and what the book can't see */
    marginSd: 12.0,
    totalSd: 12.2,
    /** a team's expected points never go below this */
    minTeamPoints: 3,
    /**
     * Expected points of one offense, linear in `matchup.ts`'s terms. Fitted by `analysis/economy/betting-fit/fit.mjs` on replays
     * of league seeds 8101-8108 (amplified), 8201-8204 (realistic) and 8401-8404 (8-player reference); re-run it after an engine
     * change that moves scoring or what ratings are worth.
     */
    model: {
      base: 22.076,
      perTalent: 2.474,
      home: 0.703,
      complete: 2.446,
      sack: -2.646,
      interception: 0.803,
      rushYards: 1.329,
      yac: 2.728,
      fg: 0.628,
      edge: -0.062,
      completeSq: -0.729,
      sackSq: 0.221,
      rushSq: -1.068,
      blitzSack: 0.737,
      blitzComplete: 19.188,
      blitzUndefined: -2.204,
    },
    futuresIterations: 2_000,
    futuresFloor: 0.002,
  },
  /**
   * The simulating book (`bookSim.ts`, `bookPrice.ts`): game markets priced from the engine's own replays of the next week of
   * games. `hold` is its margin (it replaces `hold.game`, which is the linear model's) and `replays` how often each game is
   * played before the board opens. Both were chosen on the study in docs/POINTS_BETTING.md; neither is owner-approved.
   */
  book: {
    replays: 400,
    hold: 0.1,
    /** the chances spread and total lines are set at (and their complements): the three tiers, and two parlay legs */
    lineTargets: [0.25, 0.293, 0.5, 0.707, 0.75],
    /** a moneyline is listed only while the chance is inside this: a long shot's few wins cannot be estimated from the replays */
    moneylineRange: [0.3, 0.7] as readonly [number, number],
    /** an offering is shown under a tier only within this of it */
    maxTierGap: 0.095,
    /** offerings this close to a tier are equally good, so the board mixes kinds of bet instead of always taking the exact line */
    tierTolerance: 0.03,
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

/** Betting is off unless a server turns it on (BETTING_ENABLED=1). Release 1 ships it off, and the tests that need it turn it on themselves. */
export const bettingEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.BETTING_ENABLED === "1";

/* ------------------------------ per-market gates ------------------------------ */

/**
 * Every kind of market has its OWN gate. Validating or approving one never turns on another: the gate list is a plain
 * allow-list of names, off by default. `BETTING_MARKETS=moneyline,total` opens exactly those two. `all` is accepted and
 * means every kind (the tests use it). A parlay needs the `parlay` gate AND the gate of every leg's own market.
 */
export const MARKET_KINDS = ["moneyline", "spread", "total", "future", "parlay"] as const;
export type MarketKind = (typeof MARKET_KINDS)[number];

export function enabledMarkets(env: NodeJS.ProcessEnv = process.env): ReadonlySet<MarketKind> {
  const raw = (env.BETTING_MARKETS ?? (env.NODE_ENV === "test" || env.VITEST === "true" ? "all" : "")).toLowerCase();
  const names = raw.split(",").map((x) => x.trim()).filter(Boolean);
  if (names.includes("all")) return new Set(MARKET_KINDS);
  return new Set(MARKET_KINDS.filter((k) => names.includes(k)));
}

/**
 * THE ONE RULE for which markets a league is offered, whatever BETTING_MARKETS names. Above Amplified (talent scale 1.5: Extreme,
 * or anything unknown) only totals: moneyline, spread and parlay failed the accuracy bar at Extreme. Owner exception (2026-12-31),
 * not a pass of the bar. Season futures are off there too: nothing but totals has been accepted at that setting.
 */
export function marketsFor(talentScale: number, env: NodeJS.ProcessEnv = process.env): ReadonlySet<MarketKind> {
  const on = enabledMarkets(env);
  return talentScale <= 1.5 ? on : new Set([...on].filter((k) => k === "total"));
}

export const TOTALS_ONLY =
  "This league's Talent impact setting is Extreme, where only totals (over/under) are offered: moneyline, spread and parlay odds weren't accurate enough there.";

/** The gate a leg belongs to: both season futures share the one `future` gate. */
export const gateOfLeg = (kind: "moneyline" | "spread" | "total" | "division" | "champion"): MarketKind => (kind === "division" || kind === "champion" ? "future" : kind);

/**
 * The two exposure limits, with optional per-server overrides (whole numbers only; a bad value is ignored). Every number
 * stays provisional; these exist so an operator can tune one without a code change.
 */
export function exposureLimits(env: NodeJS.ProcessEnv = process.env): { singles: number; futures: number } {
  const pick = (raw: string | undefined, dflt: number): number => {
    const n = Number(raw);
    return raw !== undefined && Number.isInteger(n) && n >= 0 && n <= 100_000 ? n : dflt;
  };
  return { singles: pick(env.BETTING_MAX_OPEN_EXPOSURE, BETTING_CONFIG.maxOpenExposure), futures: pick(env.BETTING_MAX_FUTURES_EXPOSURE, BETTING_CONFIG.maxOpenFuturesExposure) };
}
