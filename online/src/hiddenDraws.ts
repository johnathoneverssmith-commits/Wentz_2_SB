/**
 * The server half of `ui-source/src/state/hiddenDraws.ts`: the per-league secret behind every hidden draw.
 *
 * The key is derived (HMAC) from the league's `league_secrets` salt, the row that already keeps online scouting's noise
 * out of the league document, so no schema changes. It is domain-separated from scouting's use of the same salt.
 * A draw is HMAC(key, label), the first 32 bits: a pure function of (secret, label), so a retry, a restart or a second
 * server process draws the same dice, and nothing but the salt has to persist.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";

import { setHiddenDrawProvider } from "@/state/hiddenDraws.ts";

const als = new AsyncLocalStorage<Buffer>();

/** The key every hidden draw of one league is made under, from its stored salt. */
export const hiddenKeyFrom = (salt: Buffer): Buffer => createHmac("sha256", salt).update("hidden-draws-v1").digest();

/** Run one league transaction (or the creation of a league) with its hidden draws in scope. */
export const withHiddenDraws = <T>(key: Buffer, fn: () => T): T => als.run(key, fn);

setHiddenDrawProvider((label) => {
  const key = als.getStore();
  return key ? createHmac("sha256", key).update(label).digest().readUInt32BE(0) : undefined;
});
