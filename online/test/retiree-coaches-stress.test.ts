import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { Coach, CoachRole, LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { ratingOf } from "@/state/coachingDraft.ts";
import { COACH_CANDIDATE_SOURCES } from "@/state/coachingMarket.ts";
import { ELIGIBLE_GAP, ENTRY_BASE, type RetireeEvidence } from "@/state/retireeCoaches.ts";
import { beginDraft, completeDraft } from "@/state/rules.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";

import { advanceStage, clearReadinessOnline, finishPlayedWeek } from "../src/phases.js";

/**
 * Opt-in multi-season stress of retired-player coaches through the server's own stage machine
 * (real retirements, evidence capture, player compaction, delayed entry, hiring, coach pruning):
 *
 *   RETIREE_STRESS=1 RETIREE_OUT=out.json RETIREE_SEEDS=7001,7002 RETIREE_SEASONS=12 npx vitest run --root online test/retiree-coaches-stress.test.ts
 *
 * Off unless RETIREE_STRESS is set (a league-year takes about a minute), so it reports as skipped in CI.
 */
const ON = !!process.env.RETIREE_STRESS;
const SEEDS = (process.env.RETIREE_SEEDS ?? "7001,7002").split(",").map(Number);
const SEASONS = Number(process.env.RETIREE_SEASONS ?? 12);
const sim = new MockSimulationService();
/** RETIREE_PLAYOFFS=1 plays the postseason through the engine (the default run forces a champion, as the League DNA long run does). */
const PLAY_PLAYOFFS = !!process.env.RETIREE_PLAYOFFS;

function league(seed: number): LeagueState {
  const s = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: 2 });
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  s.gms[1]!.teamCode = "BUF";
  s.gms[1]!.isHuman = true;
  beginDraft(s, "fantasy");
  completeDraft(s);
  fillRosterGaps(s);
  recomputeTeamRatings(s);
  s.schedule = sim.generateSchedule(s.season, Object.keys(s.teams));
  s.stage = "preseason";
  s.week = 1;
  clearReadinessOnline(s);
  return s;
}

function rollOver(s: LeagueState): void {
  const ending = s.season;
  let g = 0;
  while (s.stage !== "playoffs") {
    if (g++ > 60) throw new Error("never reached the playoffs");
    finishPlayedWeek(s);
  }
  if (!PLAY_PLAYOFFS) s.bracket!.champion = "KC";
  g = 0;
  while (s.season === ending) {
    if (g++ > 60) throw new Error(`stuck in ${s.stage}`);
    for (const x of s.gms) s.readiness[x.id] = true;
    if (s.stage === "playoffs" && !PLAY_PLAYOFFS) finishPlayedWeek(s);
    else advanceStage(s);
  }
  g = 0;
  while ((s.stage as string) !== "preseason" && g++ < 60) {
    for (const x of s.gms) s.readiness[x.id] = true;
    advanceStage(s);
  }
}

const retireeCoaches = (s: LeagueState): Coach[] => Object.values(s.coaches).filter((c) => c.origin === "retiredPlayer");

describe.skipIf(!ON)("retired-player coaches, multi-season", () => {
  it("plays seasons and checks the invariants and measurements", { timeout: 3_600_000 }, () => {
    const out: Record<string, unknown> = {};
    for (const seed of SEEDS) {
      const s = league(seed);
      const firstEvidence = new Map<string, string>(); // playerId -> JSON at first sight
      const evidenceById = new Map<string, RetireeEvidence>();
      const ledgerSeen = new Set<string>();
      const everMinted = new Set<string>(); // coach ids ever present
      const prunedIds = new Set<string>();
      const hiredEver = new Set<string>();
      const rows: Record<string, unknown>[] = [];
      const markets = new Map<number, Record<CoachRole, number>>();
      const spy = (_s: Readonly<LeagueState>, ctx: { season: number; need: Record<CoachRole, number> }): Coach[] => {
        markets.set(ctx.season, { ...ctx.need });
        return [];
      };
      COACH_CANDIDATE_SOURCES.unshift(spy);
      let retiredSeen = 0;
      for (let y = 0; y < SEASONS; y++) {
        const seasonBefore = s.season;
        const prevIds = new Set(Object.keys(s.coaches));
        rollOver(s);
        // ---- evidence: never rewritten, never lost early
        for (const e of s.retireeEvidence ?? []) {
          const json = JSON.stringify(e);
          const first = firstEvidence.get(e.playerId);
          if (first === undefined) {
            firstEvidence.set(e.playerId, json);
            evidenceById.set(e.playerId, e);
          } else expect(json, `evidence for ${e.playerId} unchanged`).toBe(first);
        }
        for (const [id, json] of firstEvidence) {
          const e = JSON.parse(json) as RetireeEvidence;
          const live = (s.retireeEvidence ?? []).some((x) => x.playerId === id);
          if (s.season - e.retiredSeason <= ELIGIBLE_GAP.max) expect(live, `evidence for ${id} still kept in-window`).toBe(true);
        }
        // ---- ledger: append-only
        for (const id of ledgerSeen) expect(s.coachSourcePlayerIds, `ledger kept ${id}`).toContain(id);
        for (const id of s.coachSourcePlayerIds ?? []) ledgerSeen.add(id);
        // ---- coaches
        const rc = retireeCoaches(s);
        const bySource = new Map<string, number>();
        for (const c of rc) bySource.set(c.sourcePlayerId!, (bySource.get(c.sourcePlayerId!) ?? 0) + 1);
        expect([...bySource.values()].every((n) => n === 1), "one coach per player").toBe(true);
        for (const id of Object.keys(s.coaches)) everMinted.add(id);
        for (const id of prevIds) if (!s.coaches[id] && id.startsWith("cp_")) prunedIds.add(id);
        for (const id of prunedIds) expect(s.coaches[id], `pruned ${id} stays gone`).toBeUndefined();
        for (const id of everMinted) if (id.startsWith("cp_") && !s.coaches[id]) prunedIds.add(id);
        for (const c of rc) if (c.team) hiredEver.add(c.id);
        // ---- entrants of the market that just ran (stamped with the season it ran in)
        const entrants = rc.filter((c) => c.enteredSeason === seasonBefore);
        for (const c of entrants) {
          const gap = seasonBefore - c.sourceRetiredSeason!;
          expect(gap, `${c.id} entered ${gap} seasons after retiring`).toBeGreaterThanOrEqual(3);
          expect(gap).toBeLessThanOrEqual(5);
          const e = evidenceById.get(c.sourcePlayerId!)!;
          expect(c.age, `${c.id} age = age at retirement + gap`).toBeGreaterThanOrEqual(e.age + gap - 0); // later ageing only adds
          expect(c.sourceRetiredSeason).toBe(e.retiredSeason);
        }
        const unhired = rc.filter((c) => c.team === null && c.status !== "retired");
        const roles: Record<string, number> = {};
        for (const c of entrants) roles[c.role] = (roles[c.role] ?? 0) + 1;
        const taken = new Set([...(s.coachSourcePlayerIds ?? [])]);
        const eligible = [...evidenceById.values()].filter((e) => seasonBefore - e.retiredSeason >= ELIGIBLE_GAP.min && seasonBefore - e.retiredSeason <= ELIGIBLE_GAP.max && !taken.has(e.playerId) || (entrants.some((c) => c.sourcePlayerId === e.playerId)));
        const expectedEntrants = eligible.reduce((a, e) => a + (ENTRY_BASE[seasonBefore - e.retiredSeason] ?? 0) * (0.8 + (0.4 * e.legacy) / 100), 0);
        const retiredNow = Object.values(s.players).filter((p) => p.retired && p.retired_season === seasonBefore).length;
        retiredSeen += retiredNow;
        rows.push({
          season: seasonBefore,
          evidence: (s.retireeEvidence ?? []).length,
          retiredOnFile: retiredNow,
          entrants: entrants.length,
          eligible: eligible.length,
          expectedEntrants: Math.round(expectedEntrants * 100) / 100,
          marketNeed: markets.get(seasonBefore),
          entrantRoles: roles,
          entrantRatings: entrants.map(ratingOf),
          entrantLegacy: entrants.map((c) => evidenceById.get(c.sourcePlayerId!)!.legacy),
          unhiredRetireeCoaches: unhired.length,
          retireeCoachesHired: rc.filter((c) => c.team).length,
          retireeCoachesTotal: rc.length,
          prunedSoFar: prunedIds.size,
          ledger: (s.coachSourcePlayerIds ?? []).length,
          coachesTotal: Object.keys(s.coaches).length,
        });
      }
      COACH_CANDIDATE_SOURCES.shift();
      out[String(seed)] = { evidenceAll: [...evidenceById.values()].map((e) => ({ retiredSeason: e.retiredSeason, legacy: e.legacy, position: e.position, hallOfFame: e.hallOfFame })), rows, retiredSeen, hiredEver: hiredEver.size, pruned: prunedIds.size };
    }
    if (process.env.RETIREE_OUT) writeFileSync(process.env.RETIREE_OUT, JSON.stringify(out, null, 1));
    expect(Object.keys(out).length).toBe(SEEDS.length);
  });

  it("a controlled group retiring in season S first enters at the market of season S+3, not before", { timeout: 1_800_000 }, () => {
    const s = league(7101);
    const S = s.season;
    const heroes = Object.values(s.players)
      .filter((p) => !p.retired && s.teams[p.nfl_team] && ["QB", "RB", "WR", "OT", "EDGE", "ILB", "CB", "S"].includes(p.position))
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, 60);
    expect(heroes.length).toBe(60);
    for (const [i, p] of heroes.entries()) {
      s.allPro = [...(s.allPro ?? []), ...[1, 2, 3].map((n) => ({ season: S - n, playerId: p.id, name: p.name, position: p.position, team: p.nfl_team }))] as never;
      p.retired = true;
      p.retirement_status = "retiring";
      p.retired_season = S;
      p.contract = null;
      p.career = { ...(p.career ?? {}), seasons: 14, peak: 95 } as never;
      if (i % 5 === 0) s.hallOfFame = [...(s.hallOfFame ?? []), { season: S, playerId: p.id, name: p.name, position: p.position } as never];
    }
    const ids = new Set(heroes.map((p) => p.id));
    const marketSeasons: number[] = [];
    const spy = (_s: Readonly<LeagueState>, ctx: { season: number }): Coach[] => {
      marketSeasons.push(ctx.season);
      return [];
    };
    COACH_CANDIDATE_SOURCES.unshift(spy);
    const firstEntry: Record<number, string[]> = {};
    try {
      for (let y = 0; y < 5; y++) {
        const before = s.season;
        rollOver(s);
        const got = retireeCoaches(s).filter((c) => ids.has(c.sourcePlayerId!) && c.enteredSeason === before);
        if (got.length) firstEntry[before] = got.map((c) => `${c.sourcePlayerId}:${s.season - 1 - c.sourceRetiredSeason!}`);
      }
    } finally {
      COACH_CANDIDATE_SOURCES.shift();
    }
    const seasons = Object.keys(firstEntry).map(Number).sort();
    expect(seasons.length, "the group produced entrants").toBeGreaterThan(0);
    expect(seasons[0], "first entry is the first market three seasons on").toBe(S + 3);
    expect(marketSeasons).toContain(S + 3);
    for (const [yr, list] of Object.entries(firstEntry)) for (const e of list) expect(Number(yr) - S, e).toBeGreaterThanOrEqual(3);
    // eslint-disable-next-line no-console
    console.log("controlled entries", JSON.stringify({ S, firstEntry }));
  });
});
