/**
 * The shared points wallet's configuration. ONE object; nothing else in the server hard-codes an amount.
 *
 * EVERY VALUE IS PROVISIONAL AND NONE IS OWNER-APPROVED. Only "every human participant receives the same starting
 * balance" is approved; the amount is not.
 */
export const ECONOMY_CONFIG = {
  /** Points every human participant receives once per league. PROVISIONAL (the economy design's proposal). */
  startingBalance: 600,
} as const;
