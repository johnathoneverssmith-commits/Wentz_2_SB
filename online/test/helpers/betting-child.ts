/**
 * Child process for betting-locking.test.ts: a second "server process" that places bets against the same database and
 * league, started together with its parent at START_AT (epoch ms). Prints one JSON line per attempt.
 */
import { setPrerequisitesForTest } from "../../src/betting/prerequisites.js";
import { quoteBet } from "../../src/betting/service.js";
import { placeTurn } from "./betting-turn.js";
import { placeBet } from "../../src/betting/service.js";
import { pool } from "../../src/db.js";

setPrerequisitesForTest(async () => [
  { id: "private_randomness_module", label: "Private per-league randomness (#152)", ok: true, detail: "test" },
  { id: "private_randomness_league", label: "This league plays under its own secret", ok: true, detail: "test" },
  { id: "precompute_interface", label: "Precompute interface (#155)", ok: true, detail: "test" },
]);
const league = process.env.LEAGUE!;
const user = process.env.BET_USER!;
const legs = JSON.parse(process.env.LEGS!) as unknown[];
const stake = Number(process.env.STAKE ?? 10);
const count = Number(process.env.COUNT ?? 1);
const start = Number(process.env.START_AT ?? 0);
await pool.query("SELECT 1");
await new Promise((r) => setTimeout(r, Math.max(0, start - Date.now())));
const results: { ok: boolean; status?: number | undefined; message?: string; ms: number; at: number }[] = [];
for (let i = 0; i < count; i++) {
  const t = Date.now();
  try {
    const q = await quoteBet(league, user, { legs, stake });
    if (process.env.DIRECT === "1") {
      // production's shape: the turn is whatever the draft shows now (a plain read, no helper, no lock of its own)
      const v = await pool.query<{ version: number }>(`SELECT version FROM betting_drafts WHERE league_id = $1 ORDER BY window_key LIMIT 1`, [league]);
      await placeBet(league, user, { token: q.token, key: `child-${process.pid}-${i}-${t}`, turn: v.rows[0]!.version });
    } else {
      await placeTurn(league, user, { token: q.token, key: `child-${process.pid}-${i}-${t}` });
    }
    results.push({ ok: true, ms: Date.now() - t, at: t });
  } catch (e) {
    results.push({ ok: false, status: (e as { status?: number }).status, message: (e as Error).message, ms: Date.now() - t, at: t });
  }
}
console.log(`RESULT ${JSON.stringify(results)}`);
await pool.end();
