import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { Coach, LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { ratingOf } from "@/state/coachingDraft.ts";
import { ELIGIBLE_GAP, type RetireeEvidence } from "@/state/retireeCoaches.ts";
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
  s.bracket!.champion = "KC";
  g = 0;
  while (s.season === ending) {
    if (g++ > 60) throw new Error(`stuck in ${s.stage}`);
    for (const x of s.gms) s.readiness[x.id] = true;
    if (s.stage === "playoffs") finishPlayedWeek(s);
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
        const retiredNow = Object.values(s.players).filter((p) => p.retired && p.retired_season === seasonBefore).length;
        retiredSeen += retiredNow;
        rows.push({
          season: seasonBefore,
          evidence: (s.retireeEvidence ?? []).length,
          retiredOnFile: retiredNow,
          entrants: entrants.length,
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
      out[String(seed)] = { rows, retiredSeen, hiredEver: hiredEver.size, pruned: prunedIds.size };
    }
    if (process.env.RETIREE_OUT) writeFileSync(process.env.RETIREE_OUT, JSON.stringify(out, null, 1));
    expect(Object.keys(out).length).toBe(SEEDS.length);
  });
});
