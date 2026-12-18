/**
 * Child process for reliability-interleave.test.ts: one "server instance" where a human presses their draft pick,
 * started together with a sweep in the parent at START_AT (epoch ms).
 */
import { makeDraftPick } from "../../src/actions.js";
import { pool } from "../../src/db.js";

const at = Number(process.env.START_AT ?? 0);
const actor = JSON.parse(process.env.ACTOR!) as { userId: string; leagueId: string; teamCode: string; gmId: string };
await pool.query("SELECT 1"); // connect before the starting gun
await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
try {
  await makeDraftPick(actor, process.env.PICK!);
  console.log("PICKED ok");
} catch (e) {
  console.log(`PICKED refused ${(e as { status?: number }).status ?? "?"} ${(e as Error).message}`);
}
await pool.end();
