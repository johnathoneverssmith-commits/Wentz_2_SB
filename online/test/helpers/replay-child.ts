/**
 * Child process for replay-inputs-db.test.ts: a freshly started "server" (no in-process cache of anything) that reads
 * the stored league and prints a digest of each requested game's replay.
 */
import { createHash } from "node:crypto";

import { regenerateBroadcast } from "../../src/blocks.js";
import { pool, readLeague } from "../../src/db.js";
import { readHiddenKey, withHiddenDraws } from "../../src/hiddenDraws.js";

const leagueId = process.env.LEAGUE_ID!;
const ids = JSON.parse(process.env.GAME_IDS!) as string[];
const loaded = (await readLeague(leagueId))!;
const key = await readHiddenKey(pool, leagueId);
const out: Record<string, string> = {};
for (const id of ids) {
  const b = key ? withHiddenDraws(key, () => regenerateBroadcast(loaded.state, id)) : regenerateBroadcast(loaded.state, id);
  out[id] = createHash("sha256").update(JSON.stringify(b)).digest("hex");
}
console.log(`REPLAYED ${JSON.stringify(out)}`);
await pool.end();
