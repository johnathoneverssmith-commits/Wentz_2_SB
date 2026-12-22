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

import type pg from "pg";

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

/** The key in scope, as hex, so a block job can carry it to the simulation worker (a thread has its own scope). */
export const currentHiddenKeyHex = (): string | undefined => als.getStore()?.toString("hex");

/**
 * The league's key, read where no league transaction is open (a replay served from a plain read). Never creates the
 * row: a league with no salt has no game played under its secret.
 */
export async function readHiddenKey(db: Pick<pg.Pool, "query">, leagueId: string): Promise<Buffer | null> {
  const row = (await db.query<{ scout_salt: Buffer }>(`SELECT scout_salt FROM league_secrets WHERE league_id = $1`, [leagueId])).rows[0];
  return row && Buffer.isBuffer(row.scout_salt) ? hiddenKeyFrom(row.scout_salt) : null;
}
