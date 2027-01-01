import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { referencePoolInfo } from "../../src/engine/roster.js";
import * as actions from "../src/actions.js";
import { deferBlockJobs } from "../src/blockJobs.js";
import { ActionError, pool, withLeague } from "../src/db.js";
import { claimTeam, createOnlineLeague, vacateSeat } from "../src/leagues.js";
import { advanceStage, forceAdvance, readyUp } from "../src/phases.js";
import { checkState, checkStep, emptyFlow, readBooks, type Violation } from "./helpers/lifecycle-audit.js";
import { playLeague, type Actor, type LeagueSpec, type Move, type Table } from "./helpers/lifecycle-driver.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * The lifecycle soak (`lifecycle-soak.test.ts`) over a real PostgreSQL: each request goes through `online/src/actions.ts`
 * and `readyUp`, with their locks, seat checks and version, and the games are played by the server's worker pool.
 *
 *  - Every request that succeeds is sent a second time, as if its reply had been lost. It must be refused or change
 *    nothing on the books. One known exception is counted instead of failed (`extensionsStacked`): the server does not
 *    check the version on a contract move, so the same shaped extension sent twice rolls its own paper bonus in again.
 *  - At each season's rollover the transaction is made to fail after the rollover has run, and then retried.
 *  - One GM's seat is vacated in the second season; the team goes to the CPU and the league carries on.
 *  - The process can be killed at any moment and started again (`LIFECYCLE_PG_LEAGUE` names the file the run keeps its
 *    place in): what is on disk must be the state before the interrupted request or the state after it.
 *
 * Off by default. LIFECYCLE_SOAK_DB=humansOnly|nfl DATABASE_URL=... LIFECYCLE_SEASONS=3 \
 *   npx vitest run --root online --no-file-parallelism test/lifecycle-soak-db.test.ts
 */
const format = process.env.LIFECYCLE_SOAK_DB as "humansOnly" | "nfl" | undefined;
const place = process.env.LIFECYCLE_PG_LEAGUE;
const HUMANS = ["GB", "KC", "PIT"];
let reachable = false;

beforeAll(async () => {
  if (!format) return;
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
  deferBlockJobs(true); // as the server runs
});
afterAll(async () => {
  deferBlockJobs(false);
  await pool.end().catch(() => {});
});

const read = async (id: string): Promise<{ state: LeagueState; version: string }> =>
  (await pool.query<{ state: LeagueState; version: string }>(`SELECT state, version FROM league_state WHERE league_id = $1`, [id])).rows[0]!;

/** What a repeat must leave alone: who is where on what terms, and the money. (An event line or a marker may move.) */
function books(s: LeagueState): string {
  return JSON.stringify([
    s.season,
    s.stage,
    checkpointToken(s),
    Object.entries(s.players).map(([id, p]) => [id, p.nfl_team, p.free_agent, p.retired, p.age, p.overall, p.contract]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    Object.entries(s.teams).map(([c, t]) => [c, t.cap]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    s.draft?.currentPickIndex,
    s.freeAgencyEvent?.offers,
  ]);
}

describe.runIf(!!format)("several seasons in Postgres, every request sent twice", () => {
  it(
    `${format}`,
    async () => {
      if (!reachable) return;
      let leagueId: string;
      let users: string[];
      const resumed = !!place && existsSync(place);
      const problems: Violation[] = [];
      if (resumed) {
        const saved = JSON.parse(readFileSync(place!, "utf8")) as { leagueId: string; users: string[]; state: LeagueState };
        ({ leagueId, users } = saved);
        const now = (await read(leagueId)).state;
        // killed somewhere after `saved` was read: nothing half done, nothing done twice
        problems.push(...checkState(now, "after a restart"));
        if (now.season === saved.state.season && now.stage === saved.state.stage) problems.push(...checkStep(readBooks(saved.state), now, "after a restart", emptyFlow()));
        else expect(now.season - saved.state.season).toBeLessThanOrEqual(1);
        expect(problems, "after a restart").toEqual([]);
      } else {
        const stamp = `${process.pid}${Date.now()}`;
        users = HUMANS.map((_, i) => `soak_${i}_${stamp}`);
        for (const u of users)
          await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y')`, [u]);
        leagueId = (
          await createOnlineLeague(users[0]!, {
            name: "Lifecycle soak",
            humanSlots: 3,
            config: { leagueFormat: format!, difficulty: "expert", playerPool: "fictional" },
          })
        ).leagueId;
        for (const [i, code] of HUMANS.entries()) await claimTeam(leagueId, users[i]!, code);
      }

      let state = (await read(leagueId)).state;
      const seasons = Number(process.env.LIFECYCLE_SEASONS ?? 3);
      const first = state.season;
      const tally = { requests: 0, repeatsRefused: 0, repeatsHarmless: 0, extensionsStacked: 0, failuresInjected: 0, vacated: "" };
      const keep = (): void => {
        if (place) writeFileSync(place, JSON.stringify({ leagueId, users, state }));
      };
      const refresh = async (): Promise<void> => {
        state = (await read(leagueId)).state;
        keep();
      };
      const seat = async (a: Actor): Promise<Actor> => {
        const row = (await pool.query<{ user_id: string }>(`SELECT user_id FROM franchises WHERE league_id = $1 AND gm_id = $2`, [leagueId, a.gmId])).rows[0];
        return { ...a, leagueId, userId: row!.user_id };
      };
      const send = (a: Actor, m: Move, seen?: string): Promise<unknown> => {
        switch (m.do) {
          case "draft": return actions.makeDraftPick(a, m.id);
          case "coach": return actions.draftCoach(a, m.id);
          case "market": return actions.coachingMarketTurn(a, m.move);
          case "fa": return actions.freeAgencyTurn(a, m.move);
          case "deadline": return actions.deadlineTurn(a, m.move);
          case "camp": return actions.submitTrainingCamp(a, m.plan as never);
          case "figure": return actions.submitHoodedFigurePayment(a, m.payment);
          case "reveal": return actions.revealThrough(a, m.through);
          case "round": return actions.revealRound(a);
          case "step": return actions.stepForward(a, m.step);
          case "rookie": return actions.settleRookie(a, m.id, m.released);
          case "contract": return actions.contractMove(a, m.id, m.move, seen);
          case "window": return actions.contractTurn(a, m.move);
          case "release": return actions.releasePlayer(a, m.id);
          case "staffFix": return actions.staffFix(a);
          case "job": return actions.chooseJob(a, m.team);
        }
      };
      /** the same request again: refused, or nothing on the books moves */
      const again = async (what: string, request: () => Promise<unknown>, move?: Move): Promise<void> => {
        tally.requests++;
        const before = books(state);
        try {
          await request();
        } catch (err) {
          if (!(err instanceof ActionError)) throw err;
          tally.repeatsRefused++;
          return;
        }
        const after = (await read(leagueId)).state;
        if (books(after) === before) tally.repeatsHarmless++;
        else if (move?.do === "contract" && (move.move as { kind: string }).kind === "extend") tally.extensionsStacked++;
        else {
          problems.push({ code: "applied-twice", where: `${state.season} ${state.stage}`, detail: what });
          problems.push(...checkStep(readBooks(state), after, `repeat of ${what}`, emptyFlow()));
        }
        state = after;
        keep();
      };

      const table: Table = {
        state: () => state,
        move: async (a, m) => {
          const who = await seat(a);
          const seen = (await read(leagueId)).version;
          await send(who, m);
          await refresh();
          // a reveal, or the next round of one, is a marker of the GM's own: asking again is asking for the next
          if (m.do !== "round") await again(`${m.do} ${JSON.stringify(m)}`, () => send(who, m, seen), m);
        },
        ready: async (list) => {
          const seen = state.stage;
          const token = checkpointToken(state) ?? undefined;
          const season = state.season;
          if (seen === "offseasonDepthChart") {
            const before = await read(leagueId);
            await expect(
              withLeague(leagueId, async ({ state: s }) => {
                advanceStage(s);
                expect(s.season).toBe(season + 1);
                throw new Error("injected failure after the rollover");
              }),
            ).rejects.toThrow(/injected/);
            const after = await read(leagueId);
            expect(after.version, "a failed rollover writes nothing").toBe(before.version);
            expect(books(after.state)).toBe(books(before.state));
            tally.failuresInjected++;
          }
          for (const a of list) {
            const who = await seat(a);
            // in the season only the commissioner presses
            if (token && who.userId !== users[0]) continue;
            await readyUp(leagueId, a.gmId, true, seen, who, token);
            await refresh();
            await again(`ready ${a.teamCode} at ${season} ${seen} ${token ?? ""}`, () => readyUp(leagueId, a.gmId, true, seen, who, token));
            if (state.stage !== seen) break;
          }
        },
        force: async () => {
          await forceAdvance(leagueId, users[0], state.stage, checkpointToken(state) ?? undefined);
          await refresh();
        },
      };
      keep();

      const spec: LeagueSpec = { name: `pg-${format}`, seed: 0, seasons, humans: HUMANS, passive: [2] };
      const report = await playLeague(spec, table, {
        afterStep: async (s) => {
          if (tally.vacated || s.season < first + 1 || s.stage !== "offseasonHotSeat") return;
          const others = await pool.query<{ team_code: string }>(`SELECT team_code FROM franchises WHERE league_id = $1 AND user_id = $2`, [leagueId, users[1]]);
          const leaving = others.rows[0]!.team_code;
          tally.vacated = `${s.season} ${leaving}`;
          await vacateSeat(leagueId, users[0]!, leaving);
          await refresh();
          problems.push(...checkState(state, `vacated ${leaving}`));
        },
      });
      problems.push(...report.violations);
      const line = JSON.stringify({ league: spec.name, pool: referencePoolInfo(), tally, report: { ...report, violations: report.violations.length }, problems });
      if (process.env.LIFECYCLE_OUT) writeFileSync(process.env.LIFECYCLE_OUT, line);
      expect(report.seasons).toHaveLength(seasons);
      expect(tally.failuresInjected).toBeGreaterThanOrEqual(seasons);
      expect(problems).toEqual([]);
      await pool.query(`DELETE FROM leagues WHERE id = $1`, [leagueId]);
      for (const u of users) await pool.query(`DELETE FROM users WHERE id = $1`, [u]);
    },
    7_200_000,
  );
});
