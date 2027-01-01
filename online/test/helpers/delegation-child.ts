/**
 * Child process for coaching-delegation-sweep-race.test.ts: one "server instance" where a human presses a delegation
 * button (staff handle the market / take it back), started at START_AT (epoch ms) while the parent runs the sweep.
 */
import { delegateMarket, resumeMarket } from "../../src/actions.js";
import { pool } from "../../src/db.js";

const at = Number(process.env.START_AT ?? 0);
const actor = JSON.parse(process.env.ACTOR!) as { userId: string; leagueId: string; teamCode: string; gmId: string };
await pool.query("SELECT 1"); // connect before the starting gun
await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
try {
  if (process.env.ACTION === "delegate") await delegateMarket(actor);
  else await resumeMarket(actor);
  console.log("DONE ok");
} catch (e) {
  console.log(`DONE refused ${(e as { status?: number }).status ?? "?"} ${(e as Error).message}`);
}
await pool.end();
