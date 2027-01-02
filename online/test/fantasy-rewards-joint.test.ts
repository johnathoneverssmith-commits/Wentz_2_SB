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
import { checkpointToken, segmentEndsFor } from "@/state/seasonSegments.ts";
import { seasonShapeFor } from "@/state/leagueFormat.ts";

import { pool, withLeague } from "../src/db.js";
import {
  decideCoachingPick, decideDeadlineTurn, decideDraftPick, decideFreeAgencyTurn, decideRelease, decideReveal, decideRevealRound,
  decideRookieOutcome, decideStep, decideTrainingCamp,
} from "../src/decide.js";
import { claimTeam, createOnlineLeague } from "../src/leagues.js";
import { readyUp } from "../src/phases.js";
import { blockPlan, enableFantasy, enroll, fantasyView, humanPick, reconcileBlock, settleDraft, startDraft, submitLineup } from "../src/fantasy/store.js";
import { advanceCursor, currentSeasonFacts, currentWeekFacts, getCursor, leaguesWithUnread, readEvents, type FantasyEvent } from "../src/fantasy/facts.js";
import { CONSUMER, consumeLeague, setRewardsEnabledForTest, type FantasySource, type RewardEvent } from "../src/economy/fantasyRewards.js";
import { balanceOf, correct, ensureAccount } from "../src/economy/ledger.js";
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
/**
 * Three supported competitions, each a complete season through the REAL producer: ten fantasy teams (nine people + one CPU team),
 * six (five people + one CPU team) and four (four people, no CPU team).
 */
const FORMATS = [
  // `size` is the number of FANTASY teams; `nflTeams` is the number of teams in the NFL league underneath (a humans-only league: people + CPU
  // teams padded to an even count of at least four). Fantasy sizing is 4/6/8/10 fantasy teams from 4/6/8/10 NFL teams (12+ NFL teams give 10).
  { size: 10, nflTeams: 10, teams: ["GB", "KC", "PIT", "DAL", "SF", "NE", "MIA", "NYJ", "DEN"] },
  { size: 8, nflTeams: 8, teams: ["GB", "KC", "PIT", "DAL", "SF", "NE", "MIA"] },
  { size: 6, nflTeams: 6, teams: ["GB", "KC", "PIT", "DAL", "SF"] },
  { size: 4, nflTeams: 4, teams: ["GB", "KC", "PIT", "NE"] },
];
/** The approved placement tables, written out here independently of the reader (the economy designer's reference values). */
const PLACEMENT: Record<number, number[]> = {
  10: [200, 120, 70, 70, 40, 20, 10, 10, 0, 0],
  8: [184, 100, 70, 46, 18, 10, 4, 0],
  6: [168, 80, 52, 16, 8, 0],
  4: [142, 58, 14, 2],
};
let TEAMS: string[] = [];
let USERS: string[] = [];
const ALL_USERS = new Set<string>();
const USER_OF = new Map<string, string>();
const madeLeagues: string[] = [];

// most of these GMs never set a fantasy lineup: the default pays them all the same
beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
}, 60_000);
afterAll(async () => {
  if (reachable) {
    for (const id of madeLeagues) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
    for (const u of ALL_USERS) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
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

for (const fmt of FORMATS) it(url ? `JOINT: a ${fmt.size}-team humans-only fantasy season through the real producer and the wallet's reader` : "SKIPPED, no DATABASE_URL", async () => {
  if (!reachable) return;
  setRewardsEnabledForTest(null); // a failed earlier format must not leave rewards on
  TEAMS = fmt.teams;
  const shape = seasonShapeFor("humansOnly", fmt.size);
  const ends = segmentEndsFor(shape) ?? [shape.deadlineWeek, shape.regularSeasonWeeks];
  const BLOCKS = ends.map((end, i) => [i === 0 ? 1 : ends[i - 1]! + 1, end] as [number, number]);
  USERS = TEAMS.map((_, i) => `fhj${fmt.size}_${i}_${stamp}`);
  for (const u of USERS) ALL_USERS.add(u);
  for (const u of USERS) await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
  const { leagueId } = await createOnlineLeague(USERS[0]!, { name: `Humans-only journey ${stamp}`, humanSlots: TEAMS.length, config: { leagueFormat: "humansOnly" } as never, sideGames: { betting: false } }); // fantasy and the wallet only: no betting allowance in the ledger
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
      expect(Object.keys(state.teams)).toHaveLength(fmt.nflTeams); // the NFL league underneath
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
      expect(now).toEqual(BLOCKS.filter((b) => b[1] <= shape.deadlineWeek));
      expect(Math.max(...(await currentWeekFacts(leagueId)).map((w) => w.week))).toBe(shape.deadlineWeek);
    }
    if (!BEFORE_PLAYOFFS.has(state.stage) && seen.includes("regularSeason" as Stage)) break;
    if (seen.length > 8 && seen.slice(-8).every((x) => x === stage) && state.stage === stage) throw new Error(`stuck at ${stage}; saw ${seen.slice(-12).join(" -> ")}`);
  }

  // ---- what happened -------------------------------------------------------------------------------------------------
  expect(["playoffs", "playoffsSummary"].includes(state.stage) || !BEFORE_PLAYOFFS.has(state.stage), `ended at ${state.stage}; saw ${seen.slice(-12).join(" -> ")}`).toBe(true);
  for (const st of ["fantasyDraft", "coachingDraft", "trainingCamp", "preseason", "regularSeason"] as Stage[]) expect(seen, `never played ${st}`).toContain(st);
  expect(refused && enabled && drafted && deadlineChecked).toBe(true);
  expect(Object.keys(state.teams)).toHaveLength(fmt.nflTeams); // the NFL league underneath
  const plan = blockPlan(state);
  expect(plan).toEqual({ ends, weeks: shape.regularSeasonWeeks });

  const frow = (await pool.query(`SELECT status, note, season, hook_version, completed_at FROM fantasy_leagues WHERE league_id = $1`, [leagueId])).rows[0];
  const nflV = (await pool.query(`SELECT version::text AS v FROM league_state WHERE league_id = $1`, [leagueId])).rows[0].v;
  expect(frow, `fantasy row ${JSON.stringify(frow)}; NFL season ${state.season} version ${nflV}; saw ${seen.slice(-14).join(" -> ")}`).toMatchObject({ status: "active" });
  const weeks = await currentWeekFacts(leagueId);
  expect([...new Set(weeks.map((w) => w.week))].sort((a, b) => a - b)).toEqual(Array.from({ length: shape.regularSeasonWeeks }, (_, i) => i + 1));
  expect(weeks).toHaveLength(fmt.size * shape.regularSeasonWeeks); // every scheduled week, every team, once
  const events = await readEvents(leagueId, 0, 500);
  expect(events.filter((e) => e.kind === "week.finalized")).toHaveLength(shape.regularSeasonWeeks);
  expect(events.filter((e) => e.kind === "block.disclosable").map((e) => [e.block!.first, e.block!.last])).toEqual(BLOCKS);
  expect(events.filter((e) => e.kind === "season.completed")).toHaveLength(1);
  expect((await currentSeasonFacts(leagueId)).map((f) => f.rank).sort((a, b) => a - b)).toEqual(Array.from({ length: fmt.size }, (_, i) => i + 1));
  const blocks = (await pool.query(`SELECT first_week, last_week, stats_ok, exit_version FROM fantasy_blocks WHERE league_id = $1 ORDER BY first_week`, [leagueId])).rows;
  expect(blocks.map((b: any) => [b.first_week, b.last_week, b.stats_ok, b.exit_version !== null])).toEqual(BLOCKS.map(([a, b]) => [a, b, true, true]));
  // the draft was turn-based: each person took 12 picks, the AI manager (when there is one) took its own
  const picks = (await pool.query<{ source: string; n: number }>(`SELECT source, count(*)::int AS n FROM fantasy_picks WHERE league_id = $1 GROUP BY source`, [leagueId])).rows;
  const bySource = Object.fromEntries(picks.map((p) => [p.source, p.n]));
  expect(bySource.ai ?? 0).toBe(fmt.size > TEAMS.length ? 12 : 0);
  expect(Object.values(bySource).reduce((a, b) => a + b, 0)).toBe(12 * fmt.size);
  // provenance: the person who submitted is recorded as such, the rest as the rule
  const prov = weeks.filter((w) => w.week <= BLOCKS[0]![1] && w.owner.kind === "user").map((w) => [w.owner.kind === "user" ? w.owner.userId : "", w.lineup.provenance]);
  expect(prov.find(([u]) => u === USERS[1])![1]).toBe("human_submitted");
  expect(prov.filter(([u]) => u !== USERS[1]).every(([, p]) => p === "automatic_fallback")).toBe(true);
  // =======================================================================================================================
  // JOINT CONTRACT: the wallet's ACTUAL reader (economy/fantasyRewards.ts) on THIS producer's real output, through fantasy's real read API.
  // =======================================================================================================================
  // compile-time contract: fantasy's real read functions are exactly what the reader asks for
  const real: FantasySource = { readEvents, getCursor, advanceCursor, leaguesWithUnread };
  const humansUsers = new Set(USERS);
  const bal = async (u: string) => {
    const c = await pool.connect();
    try { return (await balanceOf(c, { leagueId, userId: u })).available; } catch { return null; } finally { c.release(); }
  };
  const ledgerRows = async () => Number((await pool.query(`SELECT count(*) AS n FROM points_ledger WHERE league_id = $1`, [leagueId])).rows[0].n);
  const upTo = (maxSeq: number): FantasySource => ({ ...real, readEvents: async (l, after, lim) => (await real.readEvents(l, after, lim)).filter((e) => e.seq <= maxSeq) });
  const all = (await readEvents(leagueId, 0, 500)) as FantasyEvent[];
  const firstDisc = all.find((e) => e.kind === "block.disclosable")!;

  // 0. rewards are OFF: the reader neither reads nor posts
  expect(await consumeLeague(pool, real, leagueId)).toMatchObject({ skipped: "disabled" });
  expect(await getCursor(CONSUMER, leagueId)).toBe(0);
  expect(await ledgerRows()).toBe(0);
  setRewardsEnabledForTest(true);

  // an independent expectation (not the reader's own functions): week W 20 / T 10 / L 5, +10 for the top score; placement table for members
  const PLACE = PLACEMENT[fmt.size]!;
  const earned = async (maxWeek: number, withSeason: boolean) => {
    const out = new Map<string, number>();
    for (const w of await currentWeekFacts(leagueId)) {
      if (w.week > maxWeek || w.owner.kind !== "user") continue;
      out.set(w.owner.userId, (out.get(w.owner.userId) ?? 0) + (w.result === "W" ? 20 : w.result === "T" ? 10 : 5) + (w.highScore ? 10 : 0));
    }
    if (withSeason) for (const f of await currentSeasonFacts(leagueId)) if (f.owner.kind === "user" && f.memberAtCompletion === true) out.set(f.owner.userId, (out.get(f.owner.userId) ?? 0) + (PLACE[f.rank - 1] ?? 0));
    return out;
  };
  const START = 600;

  // 1. REVEAL PRIVACY: every week is final and READ, none disclosed yet: no balance, no account, no ledger row
  const before = await consumeLeague(pool, upTo(firstDisc.seq - 1), leagueId);
  expect(before.events).toBeGreaterThan(0);
  expect(before.postings).toBe(0);
  expect(await ledgerRows()).toBe(0);
  for (const u of USERS) expect(await bal(u)).toBeNull();

  // 2. the first disclosure credits block 1 (weeks 1-4) only
  const afterOne = await consumeLeague(pool, upTo(firstDisc.seq), leagueId);
  expect(afterOne.postings).toBeGreaterThan(0);
  const w14 = await earned(BLOCKS[0]![1], false);
  for (const u of USERS) expect(await bal(u), `after block 1: ${u}`).toBe(START + (w14.get(u) ?? 0));

  // 3. a REAL correction (an audited repair of block 1) BEFORE the rest is read: damage one fact, repair it, so a complete restated
  //    batch (week.revised + season.revised) sits in the outbox with the later events
  //    (facts are immutable, so the trigger is skipped for this setup transaction only, as fantasy's own test does)
  const victim = (await currentWeekFacts(leagueId)).find((w) => w.week === 1 && w.owner.kind === "user")!;
  const tc = await pool.connect();
  try {
    await tc.query("BEGIN");
    await tc.query("SET LOCAL session_replication_role = replica");
    await tc.query(`UPDATE fantasy_week_facts SET hundredths = hundredths + 100000, result = 'W', high_score = true WHERE league_id = $1 AND week = 1 AND team_id = $2 AND revision = 1`, [leagueId, victim.teamId]);
    await tc.query("COMMIT");
  } finally { tc.release(); }
  const stats = (await pool.query(`SELECT player_id, stats FROM fantasy_week_stats WHERE league_id = $1 AND week = 1 AND (stats->>'recYds')::int > 0 LIMIT 1`, [leagueId])).rows[0];
  await pool.query(`UPDATE fantasy_week_stats SET stats = jsonb_set(stats, '{recYds}', '9999') WHERE league_id = $1 AND week = 1 AND player_id = $2`, [leagueId, stats.player_id]);
  const repaired = await reconcileBlock(leagueId, USERS[0]!, 1, "joint contract: restore after a bad write", "joint-1");
  expect(repaired.changed).toBeGreaterThan(0);

  // 4. the rest, in order, through the real cursor: the correction arrives AFTER the wallet recognised revision 1
  const rest = await consumeLeague(pool, real, leagueId);
  expect(rest.cursor).toBe((await readEvents(leagueId, 0, 500)).at(-1)!.seq);
  const final = await earned(shape.regularSeasonWeeks, true);
  for (const u of USERS) expect(await bal(u), `final: ${u}`).toBe(START + (final.get(u) ?? 0));
  // the AI manager has no account and nothing was issued for it
  const owners = new Set((await pool.query(`SELECT DISTINCT user_id FROM points_ledger WHERE league_id = $1`, [leagueId])).rows.map((r) => r.user_id as string));
  expect([...owners].every((u) => humansUsers.has(u))).toBe(true);
  expect(owners.size).toBe(USERS.length);
  // the competition size is an explicit, pinned fact: every real season fact carries it, and the reward pinned it with the formula
  for (const f of await currentSeasonFacts(leagueId)) { expect(f.competition.size).toBe(fmt.size); expect(f.competition.formatVersion).toBe("fantasy-comp-1"); }
  const pins = (await pool.query(`SELECT DISTINCT rule_version, formula_version, competition_size, competition_format FROM reward_entitlements WHERE league_id = $1 AND kind = 'fantasy_placement'`, [leagueId])).rows;
  expect(pins).toEqual([{ rule_version: "fantasy-playtest-v2", formula_version: "equal-area-v1", competition_size: fmt.size, competition_format: "fantasy-comp-1" }]);

  // 5. duplicate delivery and a restart: forget the cursor, read everything again: nothing moves
  const n = await ledgerRows();
  await pool.query(`DELETE FROM fantasy_event_cursors WHERE consumer = $1 AND league_id = $2`, [CONSUMER, leagueId]);
  const replay = await consumeLeague(pool, real, leagueId);
  expect(replay.postings).toBe(0);
  expect(await ledgerRows()).toBe(n);
  for (const u of USERS) expect(await bal(u)).toBe(START + (final.get(u) ?? 0));

  // =======================================================================================================================
  // REPLAY OF CAPTURED REAL EVENTS: the producer's own outbox for this season, delivered badly, to FRESH wallets
  // =======================================================================================================================
  // Production safeguards stay on (the reader's sequence check and per-event transaction); only the DELIVERY is wrong. Each scenario runs in its own real league so
  // its wallet starts empty, with one unrelated debt seeded on the first person so recovery collection is exercised too.
  {
    const captured = (await readEvents(leagueId, 0, 500)) as FantasyEvent[];
    expect(captured.map((e) => e.seq)).toEqual(captured.map((_, i) => i + 1)); // the real outbox is gapless and ordered
    const firstDisc = captured.find((e) => e.kind === "block.disclosable")!;
    const firstRevised = captured.find((e) => e.kind === "week.revised" || e.kind === "season.revised")!;
    expect(firstRevised.seq).toBeGreaterThan(firstDisc.seq);
    // COMPLETE correction batch: every season.revised restates the whole competition, at one size
    for (const e of captured.filter((x) => x.kind === "season.revised")) {
      const fs = e.facts.filter((f) => f.kind === "fantasy-final");
      expect(fs).toHaveLength(fmt.size);
      expect(new Set(fs.map((f) => (f as { rank: number }).rank)).size).toBe(fmt.size);
      expect(new Set(fs.map((f) => JSON.stringify((f as { competition: unknown }).competition))).size).toBe(1);
    }
    const mainBalances = new Map<string, number>();
    for (const u of USERS) mainBalances.set(u, (await bal(u))!);

    const ledgerCount = async (L2: string) => Number((await pool.query(`SELECT count(*) AS n FROM points_ledger WHERE league_id = $1`, [L2])).rows[0].n);
    const mkLeague = async () => {
      const { leagueId: L2 } = await createOnlineLeague(USERS[0]!, { name: `Joint replay ${fmt.size} ${Math.random()}`, humanSlots: 2 } as never);
      madeLeagues.push(L2);
      const events = JSON.parse(JSON.stringify(captured).split(leagueId).join(L2)) as RewardEvent[];
      // an unrelated debt of 70 on the first person (nothing to cover it), recorded the way a correction would
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await ensureAccount(c, { leagueId: L2, userId: USERS[0]! });
        await c.query(`UPDATE points_accounts SET available = 0 WHERE league_id = $1 AND user_id = $2`, [L2, USERS[0]!]);
        await correct(c, { leagueId: L2, userId: USERS[0]! }, { delta: -70, key: "seed-debt", rewardKey: "other-reward" });
        await c.query("COMMIT");
      } finally { c.release(); }
      return { L2, events, seedOnly: await ledgerCount(L2) }; // the seeded account's rows are all there is before any reward
    };
    /** a delivery layer over the real events: order and content are the test's, the cursor is a store that outlives a "restart" */
    const deliver = (events: RewardEvent[], store: { c: number }, opts: { crashAt?: { seq: number; once: boolean } } = {}): FantasySource => ({
      leaguesWithUnread: async () => [],
      getCursor: async () => store.c,
      readEvents: async (_l, after, limit) => events.filter((e) => e.seq > after).slice(0, limit),
      advanceCursor: async (_c, _l, seq) => {
        if (opts.crashAt && opts.crashAt.once && opts.crashAt.seq === seq) { opts.crashAt.once = false; throw new Error("simulated crash between commit and cursor advance"); }
        store.c = Math.max(store.c, seq);
        return store.c;
      },
    });
    const snap = async (L2: string) => {
      const q = async (sql: string) => (await pool.query(sql, [L2])).rows;
      const raw = {
        accounts: await q(`SELECT user_id, available::int, reserved::int, recovery_due::int FROM points_accounts WHERE league_id = $1 ORDER BY user_id`),
        ledger: await q(`SELECT user_id, count(*)::int AS n, sum(available_delta)::int AS av, sum(reserved_delta)::int AS rs FROM points_ledger WHERE league_id = $1 GROUP BY user_id ORDER BY user_id`),
        entitlements: await q(`SELECT logical_id, kind, rule_version, formula_version, competition_size, competition_format, last_revision, posted::int, recognised::int FROM reward_entitlements WHERE league_id = $1 ORDER BY logical_id`),
        applications: await q(`SELECT key, outcome FROM reward_applications WHERE league_id = $1 ORDER BY key`),
        recovery: await q(`SELECT user_id, reward_key, owed::int FROM points_recovery_items WHERE league_id = $1 ORDER BY user_id, reward_key`),
      };
      return JSON.parse(JSON.stringify(raw).split(L2).join("LEAGUE")) as typeof raw; // keys embed the league id: compare the two wallets as if they were one league
    };
    const accountOf = async (L2: string, u: string) => { const c = await pool.connect(); try { return await balanceOf(c, { leagueId: L2, userId: u }); } catch { return null; } finally { c.release(); } };

    // ---- S1: reversed delivery, a duplicated head, a missing disclosure, a missing correction, then everything -----------------------------
    const s1 = await mkLeague();
    const st1 = { c: 0 };
    await expect(consumeLeague(pool, deliver([...s1.events].reverse(), st1), s1.L2)).rejects.toThrow(/hole/); // reversed: nothing is applied
    expect(st1.c).toBe(0);
    expect(await ledgerCount(s1.L2)).toBe(s1.seedOnly);
    await expect(consumeLeague(pool, deliver([s1.events[0]!, ...s1.events], st1), s1.L2)).rejects.toThrow(/hole/); // a duplicated head: the copy is refused after the original is applied
    expect(st1.c).toBe(1);
    // the block's disclosure has not arrived: every later event is refused at the hole, so nothing can be rewarded early
    const withoutDisc = s1.events.filter((e) => e.seq !== firstDisc.seq);
    await expect(consumeLeague(pool, deliver(withoutDisc, st1), s1.L2)).rejects.toThrow(/hole after/);
    expect(st1.c).toBe(firstDisc.seq - 1);
    expect(await ledgerCount(s1.L2)).toBe(s1.seedOnly); // every week was FINAL and read; none was disclosed, so no grant exists
    for (const u of USERS.slice(1)) expect(await accountOf(s1.L2, u)).toBeNull();
    // the disclosure arrives but the correction is missing: it credits block 1 and later blocks up to the hole, never the correction
    const withoutFix = s1.events.filter((e) => e.seq !== firstRevised.seq);
    await expect(consumeLeague(pool, deliver(withoutFix, st1), s1.L2)).rejects.toThrow(/hole after/);
    expect(st1.c).toBe(firstRevised.seq - 1);
    const beforeFix = await snap(s1.L2);
    expect(beforeFix.ledger.length).toBeGreaterThan(0);
    // and now everything: it converges to exactly what in-order delivery of the same events gave the real league
    await consumeLeague(pool, deliver(s1.events, st1), s1.L2);
    expect(st1.c).toBe(captured.at(-1)!.seq);
    const done1 = await snap(s1.L2);

    // ---- S2: a crash between commit and cursor advance at the disclosure (duplicate delivery of an applied event) ----------------------
    const s2 = await mkLeague();
    const st2 = { c: 0 };
    const crash = { seq: firstDisc.seq, once: true };
    await expect(consumeLeague(pool, deliver(s2.events, st2, { crashAt: crash }), s2.L2)).rejects.toThrow(/simulated crash/);
    expect(st2.c).toBe(firstDisc.seq - 1); // applied and committed, but the cursor did not move
    const afterCrash = await ledgerCount(s2.L2);
    expect(afterCrash).toBeGreaterThan(s2.seedOnly);
    await consumeLeague(pool, deliver(s2.events, st2), s2.L2); // the restart re-delivers that event
    const done2 = await snap(s2.L2);
    expect(done2.ledger.map((r) => r.n).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(afterCrash);
    expect(done2).toEqual(done1); // the re-delivery posted nothing twice: same ledger, entitlements, applications and recovery as the other path

    // ---- S3: restart with the cursor lost, after convergence: nothing moves --------------------------------------------------------------
    st2.c = 0;
    const replayed = await consumeLeague(pool, deliver(s2.events, st2), s2.L2);
    expect(replayed.postings).toBe(0);
    const again = await snap(s2.L2);
    // wallet, entitlements, recovery and the postings/no-change application records are identical; the only thing a replay may add is a zero-valued stale_revision AUDIT row
    const posting = (a: { key: string; outcome: string }[]) => a.filter((r) => r.outcome !== "stale_revision");
    expect({ ...again, applications: posting(again.applications) }).toEqual({ ...done1, applications: posting(done1.applications) });
    expect(again.applications.length).toBeGreaterThanOrEqual(done1.applications.length);

    // ---- what they converged to ----------------------------------------------------------------------------------------------------
    for (const [i, u] of USERS.entries()) {
      const b = (await accountOf(s1.L2, u))!;
      if (i > 0) expect(b.available + b.reserved - b.recoveryDue, `${u} matches the real league`).toBe(mainBalances.get(u));
    }
    // the person with the seeded debt: conservation. available - due == earned - 70 (the account started empty, the debt never grew), and half of
    // the first grants went to the debt until it was repaid
    const owed = (await accountOf(s1.L2, USERS[0]!))!;
    expect(owed.available - owed.recoveryDue).toBe((final.get(USERS[0]!) ?? 0) - 70);
    expect(owed.recoveryDue).toBeLessThan(70);
    // per-account conservation on the ledger for everyone else: the sum of the postings is the balance
    for (const row of done1.ledger.filter((r) => r.user_id !== USERS[0]!)) {
      const a = done1.accounts.find((x) => x.user_id === row.user_id)!;
      expect(a.available, `ledger sum ${row.user_id}`).toBe(row.av);
    }
    // AI exclusion and privacy: only the people have ledger rows; nobody else has an account
    expect(done1.accounts.every((a) => humansUsers.has(a.user_id as string))).toBe(true);
    // every entitlement is pinned to the competition: rule, formula, SIZE and format version
    const pinned = new Set(done1.entitlements.filter((e) => e.kind === "fantasy_placement").map((e) => `${e.rule_version}|${e.formula_version}|${e.competition_size}|${e.competition_format}`));
    expect([...pinned]).toEqual([`fantasy-playtest-v2|equal-area-v1|${fmt.size}|fantasy-comp-1`]);
    expect(done1.entitlements.filter((e) => e.kind === "fantasy_weekly").every((e) => e.competition_size === null)).toBe(true);
    // the size-dependent reward the people actually got is the table for THIS competition (written out independently above)
    const placed = (await currentSeasonFacts(leagueId)).filter((f) => f.owner.kind === "user" && f.memberAtCompletion === true);
    const pay = (await pool.query(`SELECT user_id, pending_amount::int AS amt FROM reward_entitlements WHERE league_id = $1 AND kind = 'fantasy_placement'`, [s1.L2])).rows;
    for (const f of placed) expect(pay.find((r) => r.user_id === (f.owner as { userId: string }).userId)!.amt, `rank ${f.rank} of ${fmt.size}`).toBe(PLACEMENT[fmt.size]![f.rank - 1]);
  }
  setRewardsEnabledForTest(null);
  void ({} as RewardEvent);

  // the NFL document carries nothing of fantasy
  expect(Object.keys(state).filter((k) => /^fantasy(Football|Journal|Capture)/.test(k))).toEqual([]);
}, 1_800_000);
