import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { LeagueState, Stage } from "@/domain";
import { availableCoaches, coachingOnTheClock, vacantRoles } from "@/state/coachingDraft.ts";
import { reconciliationOnTheClock } from "@/state/reconciliationTurns.ts";
import { onTheClock as faOnTheClock } from "@/state/freeAgencyEvent.ts";
import { reconciliationIssues } from "@/state/reconciliation.ts";
import { revealedRounds } from "@/state/reveal.ts";
import { currentBlock } from "@/state/revealBlocks.ts";
import { bestAvailable } from "@/state/rules.ts";
import { pendingFor } from "@/state/tradeDeadline.ts";
import { bracketRounds } from "@/domain";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { pool, withLeague } from "../src/db.js";
import {
  decideCoachingPick, decideDeadlineTurn, decideDraftPick, decideFreeAgencyTurn, decideRelease, decideReveal, decideRevealRound,
  decideRookieOutcome, decideStep, decideTrainingCamp,
} from "../src/decide.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { readyUp } from "../src/phases.js";
import { blockPlan, enableFantasy, enroll, fantasyView, humanPick, settleDraft, startDraft, submitLineup } from "../src/fantasy/store.js";
import { currentSeasonFacts, currentWeekFacts, readEvents } from "../src/fantasy/facts.js";
import { countsOf, pickIsLegal } from "../src/fantasy/rules.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * A complete, supported humans-only league through its REAL paths, on a native PostgreSQL: nine people claim seats in a fresh
 * online league (so it forms a ten-team league with one CPU team as setup closes), the league's own player draft, coaching draft,
 * free agency and training camp are played with the same `decide*` actions the screens call, every advance is the real
 * `readyUp` transaction (block simulation, stage hooks and fantasy's commit hook all inside it), and fantasy is switched on, enrolled,
 * drafted turn by turn and scored along the way. It stops when the league leaves the regular season (the checkpoint that discloses
 * the last block). What it does not do: go through HTTP (the browser journey does that, for an NFL-format league).
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const TEAMS = ["GB", "KC", "PIT", "DAL", "SF", "NE", "MIA", "NYJ", "DEN"];
const USERS = TEAMS.map((_, i) => `fhj_${i}_${stamp}`);
const USER_OF = new Map<string, string>();
const madeLeagues: string[] = [];

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
}, 60_000);
afterAll(async () => {
  if (reachable) {
    for (const id of madeLeagues) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
    for (const u of USERS) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const humans = (s: LeagueState) => s.gms.filter((g) => g.isHuman);
const actor = (s: LeagueState, gmId: string) => {
  const g = s.gms.find((x) => x.id === gmId)!;
  return { leagueId: "t", gmId: g.id, teamCode: g.teamCode, userId: USER_OF.get(g.id) ?? `u-${g.id}` };
};
const actorForTeam = (s: LeagueState, team: string | null | undefined) => {
  const g = humans(s).find((x) => x.teamCode === team);
  return g ? actor(s, g.id) : null;
};

/** Each GM takes whatever this stage asks of them. */
function act(s: LeagueState): void {
  const stage = s.stage;
  switch (stage) {
    case "fantasyDraft":
    case "offseasonDraft":
      for (let i = 0; i < 400 && s.stage === stage; i++) {
        const d = s.draft;
        const a = d ? actorForTeam(s, d.pickOrder[d.currentPickIndex]) : null;
        const pick = a ? bestAvailable(s) : null;
        if (!a || !pick) break;
        decideDraftPick(s, a, pick);
      }
      break;
    case "coachingDraft":
      for (let i = 0; i < 200 && s.stage === stage; i++) {
        const a = actorForTeam(s, coachingOnTheClock(s));
        if (!a) break;
        const open = vacantRoles(s, a.teamCode);
        const c = availableCoaches(s).find((x) => open.includes(x.role));
        if (!c) break;
        decideCoachingPick(s, a, c.id);
      }
      break;
    case "freeAgency":
    case "midseasonFreeAgency":
      for (let i = 0; i < 200 && s.stage === stage; i++) {
        const a = actorForTeam(s, faOnTheClock(s));
        if (!a) break;
        decideFreeAgencyTurn(s, a, { pass: true });
      }
      break;
    case "tradeDeadline":
      for (let i = 0; i < 200 && s.stage === stage; i++) {
        const g = humans(s).find((h) => pendingFor(s, h.teamCode));
        if (!g) break;
        const duty = pendingFor(s, g.teamCode);
        decideDeadlineTurn(s, actor(s, g.id), { kind: duty === "propose" ? "skip" : "deny" });
      }
      break;
    case "trainingCamp":
      for (const g of humans(s)) {
        if (s.trainingCamp?.plans[g.teamCode]?.submitted) continue;
        decideTrainingCamp(s, actor(s, g.id), { offensiveFocus: "QB", defensiveFocus: "DL", submitted: true });
      }
      break;
    case "preseason":
    case "regularSeason": {
      // each GM watches the block the league is in, on their own
      const last = currentBlock(s)!.lastWeek;
      for (const g of humans(s)) decideReveal(s, actor(s, g.id), last);
      break;
    }
    case "playoffs":
      for (const g of humans(s)) {
        const rounds = s.bracket ? bracketRounds(s.bracket) : [];
        // watch what has been played so far; the readiness below plays the next round
        const played = rounds.filter((r) => s.bracket!.matchups.some((m) => m.round === r && m.winner != null));
        while (revealedRounds(s, g.id).length < played.length) decideRevealRound(s, actor(s, g.id));
      }
      break;
    case "offseasonDraftSummary":
      for (const g of humans(s)) {
        decideStep(s, actor(s, g.id), "rookieSignings");
        for (const r of s.draft?.results ?? []) {
          if (r.teamCode === g.teamCode && r.selectedId && !s.rookieOutcomes[r.selectedId]) {
            decideRookieOutcome(s, actor(s, g.id), r.selectedId, false);
          }
        }
      }
      break;
    default:
      break;
  }
}

/**
 * A human whose roster is illegal (over the cap, short at a position) releases players, most expensive first, until it is legal.
 * A release the rules refuse (it would leave a position short) is skipped in favour of the next most expensive, not given up on.
 */
function reconcile(s: LeagueState): void {
  for (const g of humans(s)) {
    const candidates = Object.values(s.players)
      .filter((p) => p.nfl_team === g.teamCode && !p.retired && !p.free_agent && p.contract)
      .sort((a, b) => (b.contract!.cap_hit_by_year[0] ?? 0) - (a.contract!.cap_hit_by_year[0] ?? 0));
    for (const p of candidates) {
      if (reconciliationIssues(s, g.teamCode).length === 0) break;
      try {
        decideRelease(s, actor(s, g.id), p.id);
      } catch {
        /* refused: try the next */
      }
    }
  }
}

const readState = async (id: string) => (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [id])).rows[0]!.state;
const BEFORE_PLAYOFFS = new Set(["preseason", "leagueDevelopments", "regularSeason", "tradeDeadline", "tradeDeadlineSummary", "midseasonFreeAgency", "midseasonFreeAgencySummary", "midseasonDepthChart"]);

it(url ? "a ten-team humans-only league: real setup, player draft, turn-based fantasy draft, and a regular season through disclosure" : "SKIPPED, no DATABASE_URL", async () => {
  if (!reachable) return;
  for (const u of USERS) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  const { leagueId } = await createOnlineLeague(USERS[0]!, { name: `Humans-only journey ${stamp}`, humanSlots: TEAMS.length, config: { leagueFormat: "humansOnly" } as never });
  madeLeagues.push(leagueId);
  const gmOfUser: string[] = [];
  for (let i = 0; i < TEAMS.length; i++) {
    const { gmId } = await claimTeam(leagueId, USERS[i]!, TEAMS[i]!);
    gmOfUser.push(gmId);
    USER_OF.set(gmId, USERS[i]!);
  }

  const mutate = (fn: (s: LeagueState) => void) => withLeague(leagueId, async ({ state }) => { fn(state); return { result: null, state }; }, { actorUserId: USERS[0]! });
  const seen: Stage[] = [];
  let refused = false, enabled = false, drafted = false, deadlineChecked = false;
  let state = await readState(leagueId);

  for (let guard = 0; guard < 700 && BEFORE_PLAYOFFS.has(state.stage) || guard < 700 && !seen.includes("regularSeason" as Stage); guard++) {
    const stage = state.stage;
    seen.push(stage);
    if (stage === "fantasyDraft" && !refused) {
      refused = true;
      // before the league has formed and drafted, the eligible pool is not knowable: refused, with the reason
      await expect(enableFantasy(leagueId, USERS[0]!, true)).rejects.toThrow(/once the league has formed and drafted/);
    }
    if (stage === "coachingDraft" && !enabled) {
      enabled = true;
      expect(Object.keys(state.teams)).toHaveLength(10); // 9 people + 1 CPU team
      await enableFantasy(leagueId, USERS[0]!, true);
      for (const u of USERS) await enroll(leagueId, u);
    }
    if (stage === "preseason" && enabled && !drafted) {
      drafted = true;
      await startDraft(leagueId, USERS[0]!);
      for (let i = 0; i < 400; i++) { // the turn-based draft: AI turns settle, each human takes their own turn
        await settleDraft(leagueId);
        const v: any = await fantasyView(leagueId, USERS[0]!);
        if (v.status !== "drafting") break;
        const idx = USERS.findIndex((u) => `u-${u}` === v.draft.onClock?.teamId);
        if (idx < 0) break;
        const mine: any = await fantasyView(leagueId, USERS[idx]!);
        const picks = mine.draft.picks.filter((p: any) => p.teamId === mine.draft.onClock.teamId);
        const counts = countsOf(picks.map((p: any) => p.position));
        const choice = [...mine.draft.available].sort((a: any, b: any) => b.projection - a.projection).find((p: any) => pickIsLegal(counts, picks.length, p.position).ok)!;
        await humanPick(leagueId, USERS[idx]!, choice.id, v.draft.pickNo);
      }
      const done: any = await fantasyView(leagueId, USERS[0]!);
      expect(done.status).toBe("active");
      // one human sets block 1's lineup before the advance that locks it; the others leave it to the rule
      const mine: any = await fantasyView(leagueId, USERS[1]!);
      await submitLineup(leagueId, USERS[1]!, { blockFirst: mine.nextLock.first, rev: 0, starters: mine.lineup.starters, bench: mine.lineup.bench });
    }

    await mutate((s) => act(s));
    state = await readState(leagueId);
    if (state.stage === stage) {
      await mutate((s) => reconcile(s));
      for (let i = 0; i < TEAMS.length; i++) {
        const s2 = await readState(leagueId);
        if (s2.stage !== stage) break;
        // after free agency rosters are squared one GM at a time: the one on the clock releases, then checks in
        const on = reconciliationOnTheClock(s2);
        const k = on ? (TEAMS as readonly string[]).indexOf(on) : i;
        if (on) await mutate((st) => reconcile(st));
        const press = () => readyUp(leagueId, gmOfUser[k]!, true, stage, { leagueId, userId: USERS[k]!, teamCode: TEAMS[k]!, gmId: gmOfUser[k]! }, checkpointToken(s2) ?? undefined);
        try {
          await press();
        } catch (e) {
          if (/roster isn't legal/.test(String(e))) { // a different random league can leave a GM over the cap: clean up once more and retry
            await mutate((st) => reconcile(st));
            await press();
          } else if (!/already moved on|reload to catch up|Only the commissioner advances/.test(String(e))) throw e;
        }
      }
      state = await readState(leagueId);
    }
    if (state.stage === "tradeDeadline" && !deadlineChecked) {
      // entering the deadline stage LEAVES the block that ends at the deadline (weeks 5-9): disclosed now, before weeks 10-13 are simulated
      deadlineChecked = true;
      const now = (await readEvents(leagueId, 0, 500)).filter((e) => e.kind === "block.disclosable").map((e) => [e.block!.first, e.block!.last]);
      expect(now).toEqual([[1, 4], [5, 9]]);
      expect(Math.max(...(await currentWeekFacts(leagueId)).map((w) => w.week))).toBe(9);
    }
    if (!BEFORE_PLAYOFFS.has(state.stage) && seen.includes("regularSeason" as Stage)) break;
    if (seen.length > 8 && seen.slice(-8).every((x) => x === stage) && state.stage === stage) throw new Error(`stuck at ${stage}; saw ${seen.slice(-12).join(" -> ")}`);
  }

  // ---- what happened -------------------------------------------------------------------------------------------------
  expect(["playoffs", "playoffsSummary"].includes(state.stage) || !BEFORE_PLAYOFFS.has(state.stage), `ended at ${state.stage}; saw ${seen.slice(-12).join(" -> ")}`).toBe(true);
  for (const st of ["fantasyDraft", "coachingDraft", "trainingCamp", "preseason", "regularSeason"] as Stage[]) expect(seen, `never played ${st}`).toContain(st);
  expect(refused && enabled && drafted && deadlineChecked).toBe(true);
  expect(Object.keys(state.teams)).toHaveLength(10);
  const plan = blockPlan(state);
  expect(plan).toEqual({ ends: [4, 9, 13, 18], weeks: 18 });

  const frow = (await pool.query(`SELECT status, note, season, hook_version, completed_at FROM fantasy_leagues WHERE league_id = $1`, [leagueId])).rows[0];
  const nflV = (await pool.query(`SELECT version::text AS v FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].v;
  expect(frow, `fantasy row ${JSON.stringify(frow)}; NFL season ${state.season} version ${nflV}; saw ${seen.slice(-14).join(" -> ")}`).toMatchObject({ status: "active" });
  const weeks = await currentWeekFacts(leagueId);
  expect([...new Set(weeks.map((w) => w.week))].sort((a, b) => a - b)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
  expect(weeks).toHaveLength(180); // every scheduled week, ten teams, once
  const events = await readEvents(leagueId, 0, 500);
  expect(events.filter((e) => e.kind === "week.finalized")).toHaveLength(18);
  expect(events.filter((e) => e.kind === "block.disclosable").map((e) => [e.block!.first, e.block!.last])).toEqual([[1, 4], [5, 9], [10, 13], [14, 18]]);
  expect(events.filter((e) => e.kind === "season.completed")).toHaveLength(1);
  expect((await currentSeasonFacts(leagueId)).map((f) => f.rank).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const blocks = (await pool.query(`SELECT first_week, last_week, stats_ok, exit_version FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [leagueId])).rows;
  expect(blocks.map((b: any) => [b.first_week, b.last_week, b.stats_ok, b.exit_version !== null])).toEqual([[1, 4, true, true], [5, 9, true, true], [10, 13, true, true], [14, 18, true, true]]);
  // the draft was turn-based: 9 people took 12 picks each, the one AI manager took its own
  const picks = (await pool.query<{ source: string; n: number }>(`SELECT source, count(*)::int AS n FROM fantasy_picks WHERE league_id = $1 GROUP BY source`, [leagueId])).rows;
  const bySource = Object.fromEntries(picks.map((p) => [p.source, p.n]));
  expect(bySource.ai).toBe(12);
  expect(Object.values(bySource).reduce((a, b) => a + b, 0)).toBe(120);
  // provenance: the person who submitted is recorded as such, the rest as the rule
  const prov = weeks.filter((w) => w.week <= 4 && w.owner.kind === "user").map((w) => [w.owner.kind === "user" ? w.owner.userId : "", w.lineup.provenance]);
  expect(prov.find(([u]) => u === USERS[1])![1]).toBe("human_submitted");
  expect(prov.filter(([u]) => u !== USERS[1]).every(([, p]) => p === "automatic_fallback")).toBe(true);
  // the NFL document carries nothing of fantasy
  expect(Object.keys(state).filter((k) => /^fantasy(Football|Journal|Capture)/.test(k))).toEqual([]);
}, 1_800_000);
