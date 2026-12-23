/**
 * Credit rewards are NOT enabled, and fantasy contains no reward logic at all: no amount, entitlement, rule version, wallet,
 * balance or `grant()` call. Fantasy only publishes FACTS (`facts.ts`) and an append-only outbox for a consumer that the wallet's
 * owner writes. That consumer stays off until the reward rules are approved. This constant exists so a test can pin the state, and
 * so a future change has to flip one visible switch (with the approval) rather than add a call quietly.
 */
export const REWARDS_APPROVED = false as const;
