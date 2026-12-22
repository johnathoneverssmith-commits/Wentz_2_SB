import { spawn } from "node:child_process";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { beginDraft } from "@/state/rules.ts";

import { autopickFor } from "../src/actions.js";
import { pool } from "../src/db.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { sweep } from "../src/phases.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A human's pick and the deadline sweep arriving at the same moment from two server processes (a rolling deploy, or
 * two instances): the turn is taken exactly once, by whichever got the row lock, and the other is a clean no-op or
 * a refusal, never a second pick and never the next GM's turn spent. Real concurrent connections; needs PostgreSQL.
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const users = [`il_a_${stamp}`, `il_b_${stamp}`, `il_c_${stamp}`] as const;
const made: string[] = [];

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  if (process.env.DB_POOL_MAX === "1") throw new Error("This suite needs real concurrent connections; do not set DB_POOL_MAX=1.");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  for (const u of users) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y')`, [u]);
});
afterAll(async () => {
  if (reachable) {
    for (const id of made) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
    for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const snap = async (id: string) => (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [id])).rows[0]!.state;

describe("a human pick against a sweep, from two processes", () => {
  it(url ? "takes the expired GB turn exactly once, whichever arrives first" : "SKIPPED, no DATABASE_URL", async () => {
    if (!reachable) return;
    const { leagueId } = await createOnlineLeague(users[0], { name: "Interleave", humanSlots: 3 });
    made.push(leagueId);
    const gmGB = (await claimTeam(leagueId, users[0], "GB")).gmId;
    await claimTeam(leagueId, users[1], "KC");
    await claimTeam(leagueId, users[2], "PIT");
    for (let round = 0; round < 3; round++) {
      const state = await snap(leagueId);
      state.stage = "fantasyDraft";
      beginDraft(state, "fantasy");
      state.draft!.pickOrder = ["GB", "KC", "PIT", "GB", "KC", "PIT"];
      state.draft!.currentPickIndex = 0;
      state.draft!.results = [];
      const pick = autopickFor(state, "GB")!;
      await pool.query(
        `UPDATE league_state SET state = $2, stage = 'fantasyDraft', version = version + 1, phase_ends_at = now() - interval '1 minute' WHERE league_id = $1`,
        [leagueId, JSON.stringify(state)],
      );
      const startAt = Date.now() + 3000;
      const child = new Promise<string>((resolve) => {
        const c = spawn(process.execPath, ["--import", "tsx", "test/helpers/pick-child.ts"], {
          cwd: new URL("..", import.meta.url).pathname,
          env: {
            ...process.env,
            TSX_TSCONFIG_PATH: "tsconfig.json",
            START_AT: String(startAt),
            NODE_ENV: "development",
            PICK: pick,
            ACTOR: JSON.stringify({ userId: users[0], leagueId, teamCode: "GB", gmId: gmGB }),
          },
        });
        let out = "";
        c.stdout.on("data", (d: Buffer) => (out += d));
        c.stderr.on("data", (d: Buffer) => (out += d));
        c.on("close", () => resolve(out));
      });
      await new Promise((r) => setTimeout(r, Math.max(0, startAt - Date.now() + round * 15)));
      await sweep();
      const out = await child;
      expect(out, out).toMatch(/PICKED (ok|refused)/);
      const after = await snap(leagueId);
      expect(after.draft!.results.map((r) => r.teamCode), `round ${round}: GB's turn once, KC's turn not spent`).toEqual(["GB"]);
      expect(after.draft!.currentPickIndex).toBe(1);
      const ends = (await pool.query<{ t: Date }>(`SELECT phase_ends_at AS t FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.t;
      expect(ends.getTime(), "KC has a fresh clock").toBeGreaterThan(Date.now());
    }
  }, 90_000);
});
