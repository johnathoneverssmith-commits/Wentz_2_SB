/**
 * Child process for coaching-market-db.test.ts: one "server instance" making
 * the same coaching-market request as its siblings at START_AT (epoch ms), so
 * the only thing that can order them is the database's row lock.
 */
import { coachingMarketTurn } from "../../src/actions.js";
import { pool } from "../../src/db.js";

const at = Number(process.env.START_AT ?? 0);
const actor = {
  userId: process.env.ACTOR_USER!,
  leagueId: process.env.LEAGUE!,
  teamCode: process.env.ACTOR_TEAM!,
  gmId: process.env.ACTOR_GM!,
};
await pool.query("SELECT 1");
await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
try {
  await coachingMarketTurn(actor, { coachId: process.env.COACH!, turn: process.env.TURN! });
  console.log("RESULT ok");
} catch (e) {
  console.log(`RESULT refused ${(e as Error).message}`);
}
await pool.end();
