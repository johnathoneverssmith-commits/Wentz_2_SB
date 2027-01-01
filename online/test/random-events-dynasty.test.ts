import { currentBlock } from "@/state/revealBlocks.ts";
import { describe, expect, it } from "vitest";

import type { LeagueState, Stage } from "@/domain";
import { availableCoaches, coachingOnTheClock, vacantRoles } from "@/state/coachingDraft.ts";
import { onTheClock as faOnTheClock } from "@/state/freeAgencyEvent.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { reconciliationIssues } from "@/state/reconciliation.ts";
import { revealedRounds } from "@/state/reveal.ts";
import { bestAvailable } from "@/state/rules.ts";
import { createLeague, DEFAULT_CONFIG } from "@/state/seed.ts";
import { pendingFor } from "@/state/tradeDeadline.ts";
import { bracketRounds } from "@/domain";
import {
  decideCoachingPick,
  decideContractTurn,
  decideDeadlineTurn,
  decideDraftPick,
  decideFreeAgencyTurn,
  decideRelease,
  decideReveal,
  decideRevealRound,
  decideRookieOutcome,
  decideStep,
  decideTrainingCamp,
} from "../src/decide.js";
import { readyUpLocal } from "../src/phases.js";
import { regenerateBroadcast } from "../src/blocks.js";
import { reputationPoints, EVENT_CHECKPOINTS, REPUTATION_LIMIT, eventCapReliefFor, eventCapPendingFor } from "@/state/randomEvents.ts";


/**
 * (driver copied from humans-only-circuit.test.ts)
 * A humans-only league with three real GMs, a whole year, over the server.
 *
 * Three people claim teams; the league forms as those three plus one CPU
 * team when setup closes, and from then on every stage is driven the way the
 * screens drive it — each GM taking *their own* picks and turns through the
 * `decide*` actions, each watching the season at their own pace, and the
 * league moving only when all three have said they're done.
 *
 * This is the multi-human half of the humans-only format: the local game is
 * single-human by design, so more than one person exists only here.
 */
const HUMANS = ["GB", "KC", "PIT"];

function newLeague(): LeagueState {
  const s = createLeague(4242, { ...DEFAULT_CONFIG, leagueFormat: "humansOnly", humanGmCount: 3, eventFrequency: "high" });
  // online creation clears every seat, then people claim them
  for (const g of s.gms) {
    g.teamCode = "";
    g.isHuman = false;
  }
  HUMANS.forEach((code, i) => {
    const g = s.gms[i]!;
    g.teamCode = code;
    g.isHuman = true;
    s.teams[code]!.controlledBy = { kind: "human", gmId: g.id };
  });
  s.stage = "setup";
  return s;
}

const humans = (s: LeagueState) => s.gms.filter((g) => g.isHuman);
const actor = (s: LeagueState, gmId: string) => {
  const g = s.gms.find((x) => x.id === gmId)!;
  return { leagueId: "t", gmId: g.id, teamCode: g.teamCode, userId: `u-${g.id}` };
};
const actorForTeam = (s: LeagueState, team: string | null | undefined) => {
  const g = humans(s).find((x) => x.teamCode === team);
  return g ? actor(s, g.id) : null;
};

/** Each GM takes whatever this stage asks of them. */
function act(s: LeagueState): void {
  const stage = s.stage;
  switch (stage) {
    case "offseasonContracts":
    case "offseasonResign":
      for (const g of humans(s)) {
        if (s.stage === stage && s.contractEvent && !s.contractEvent.complete && !s.contractEvent.delegated.includes(g.teamCode!)) {
          decideContractTurn(s, actor(s, g.id), { kind: "delegate" });
        }
      }
      break;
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
      // each GM watches the block the league is in (the regular season is four blocks online)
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

/** A human whose roster is illegal cuts his most expensive man until it isn't. */
function reconcile(s: LeagueState): void {
  for (const g of humans(s)) {
    for (let i = 0; i < 20 && reconciliationIssues(s, g.teamCode).length > 0; i++) {
      const dearest = Object.values(s.players)
        .filter((p) => p.nfl_team === g.teamCode && !p.retired && !p.free_agent && p.contract)
        .sort((a, b) => (b.contract!.cap_hit_by_year[0] ?? 0) - (a.contract!.cap_hit_by_year[0] ?? 0))[0];
      if (!dearest) break;
      try {
        decideRelease(s, actor(s, g.id), dearest.id);
      } catch {
        break;
      }
    }
  }
}

function everyoneReady(s: LeagueState): boolean {
  for (const g of humans(s)) s.readiness[g.id] = true;
  return readyUpLocal(s);
}


/**
 * A bounded dynasty through the production lifecycle: three human GMs and a CPU team, the real engine, events on High, several
 * rollovers. DYNASTY_SEASONS sets how many (default 4); DYNASTY_REPORT=1 prints what was measured.
 */
const SEASONS = Number(process.env.DYNASTY_SEASONS ?? 4);
const REPORT = !!process.env.DYNASTY_REPORT;

describe("random events across a dynasty", () => {
  it("keeps its invariants across rollovers, and measures what the events did", () => {
    const s = newLeague();
    const startSeason = s.season;
    let kickoffs = 0;
    const log: string[] = [];
    const seasons = new Map<number, { dropped: number; events: number; good: number; rating: number; avail: number; cap: number; capSum: number; maxRep: number }>();
    let firstGame: { id: string; cast: string } | null = null;
    let lastRep: Record<string, { owner: number; fans: number }> = {};
    const gmOfTeam: Record<string, string | null> = {};
    const gmChanges = new Set<string>();
    const staleOwners = new Set<string>();

    for (let guard = 0; guard < 4000 && kickoffs < SEASONS; guard++) {
      const before = s.stage;
      const beforeSeason = s.season;
      act(s);
      if (s.stage === before) {
        reconcile(s);
        everyoneReady(s);
      }
      // the season turned over: check what the rollover did
      if (s.season > beforeSeason && s.randomEvents) {
        const re = s.randomEvents;
        expect(re.ratingMods.every((m) => m.season >= s.season), "old rating shifts are gone").toBe(true);
        expect(re.absences.every((a) => a.season >= s.season), "old sit-outs are gone").toBe(true);
        expect(re.appeal.every((a) => a.season >= s.season), "old appeal is gone").toBe(true);
        for (const key of Object.keys(re.rolls)) expect(Number(key.split("|")[0]), `history is kept only ${key}`).toBeGreaterThanOrEqual(s.season - 2);
        for (const [team, rep] of Object.entries(re.reputation)) {
          expect(Math.abs(rep.owner)).toBeLessThanOrEqual(REPUTATION_LIMIT);
          expect(Math.abs(rep.fans)).toBeLessThanOrEqual(REPUTATION_LIMIT);
          const was = lastRep[team];
          if (was) {
            // faded a quarter (rounded to a tenth) unless the GM changed
            expect(Math.abs(rep.owner - Math.round(was.owner * 0.75 * 10) / 10)).toBeLessThanOrEqual(0.11);
          }
        }
        // the year's cap news was turned exactly once: nothing is left pending for the year just ended
        expect(re.capTurnSeason, "the cap year of the season just ended was turned, once").toBe(s.season - 1);
        for (const c of re.capEntries) expect(["pending", "active"]).toContain(c.status);
      }
      if (before !== "preseason" && s.stage === "preseason") kickoffs++;

      // a game played with events carries the whole record, and its replay does not move while the season runs on
      const g = s.games.find((x) => x.phase === "REG" && x.played && x.eventRatings);
      if (g && !firstGame) {
        expect(g.staffs && g.plans && g.sidelined, "full replay record").toBeTruthy();
        firstGame = { id: g.id, cast: JSON.stringify(regenerateBroadcast(s, g.id)) };
      }
      if (firstGame && s.games.some((x) => x.id === firstGame!.id)) {
        if (s.stage === "playoffs" || s.stage === "endOfSeasonAnnounce") {
          expect(JSON.stringify(regenerateBroadcast(s, firstGame.id)), "replay identical at season's end").toBe(firstGame.cast);
          firstGame = null;
        }
      }

      for (const t of Object.keys(s.teams)) {
        const gm = s.gms.find((x) => x.isHuman && x.teamCode === t)?.id ?? s.aiGms?.find((x) => x.teamCode === t)?.id ?? null;
        if (gmOfTeam[t] !== undefined && gmOfTeam[t] !== gm) gmChanges.add(t);
        gmOfTeam[t] = gm;
      }
      // meters belong to the GM who earned them: after a firing and a hire, a team's entry is the new GM's or has not moved yet
      if (s.randomEvents) {
        for (const [team, rep] of Object.entries(s.randomEvents.reputation)) {
          const current = s.gms.find((x) => x.isHuman && x.teamCode === team)?.id ?? s.aiGms?.find((x) => x.teamCode === team)?.id ?? null;
          const key = `${team}|${rep.gmId}`;
          if (rep.gmId !== current) staleOwners.add(key);
          else staleOwners.delete(`${team}|${rep.gmId}`);
          if (rep.gmId !== current && !gmChanges.has(team)) throw new Error(`${team}'s meters belong to ${rep.gmId} but ${current} runs it, and no change was seen`);
        }
      }
      // per-season tallies (this season's three checkpoints, once all three are in)
      const re = s.randomEvents;
      if (re) {
        lastRep = JSON.parse(JSON.stringify(re.reputation));
        const season = s.season;
        const rolls = EVENT_CHECKPOINTS.map((cp) => re.rolls[`${season}|${cp}`]).filter(Boolean);
        if (rolls.length === 3 && !seasons.has(season)) {
          const events = rolls.flatMap((r) => Object.values(r!)).flatMap((r) => r.events);
          seasons.set(season, {
            dropped: rolls.flatMap((r) => Object.values(r!)).reduce((n, r) => n + (r.count - r.events.length), 0),
            events: events.length,
            good: events.filter((e) => e.sign > 0).length,
            rating: events.filter((e) => e.category === "ratings").length,
            avail: events.filter((e) => e.category === "availability").length,
            cap: events.filter((e) => e.category === "cap").length,
            capSum: Object.keys(s.teams).reduce((n, t) => n + eventCapReliefFor(s, t) - eventCapPendingFor(s, t), 0),
            maxRep: Math.max(0, ...Object.values(re.reputation).flatMap((r) => [Math.abs(r.owner), Math.abs(r.fans)])),
          });
          // every team rolled each checkpoint, exactly once
          for (const r of rolls) expect(Object.keys(r!).sort()).toEqual(Object.keys(s.teams).sort());
        }
        // an Off-style zero-event record is still a record: the checkpoint count is never short for a played one
        for (const cp of EVENT_CHECKPOINTS) {
          if (re.rolls[`${season}|${cp}`]) expect(Object.keys(re.rolls[`${season}|${cp}`]!)).toHaveLength(Object.keys(s.teams).length);
        }
      }
    }
    expect(kickoffs, "the dynasty did not play the seasons asked").toBeGreaterThanOrEqual(SEASONS);
    expect(s.season).toBeGreaterThan(startSeason);

    // the archive kept what a replay needs, for the seasons it holds
    const archived = (s.gameArchive ?? []).filter((g) => g.eventRatings);
    for (const g of archived) expect(g.staffs && g.plans).toBeTruthy();

    // job security reads the meters, bounded and modest
    for (const g of humans(s)) {
      const pts = reputationPoints(s, g.teamCode);
      if (REPORT) log.push(`${g.teamCode} reputation points ${pts.toFixed(1)}`);
      expect(Math.abs(pts)).toBeLessThan(40);
    }
    if (REPORT) {
      for (const [season, t] of seasons) log.push(`season ${season}: ${JSON.stringify(t)}`);
      log.push(`archived games with event shifts: ${archived.length}; teams whose GM changed: ${[...gmChanges].join(",") || "none"}`);
      console.log(log.join("\n"));
    }
    expect(seasons.size).toBeGreaterThanOrEqual(1);
  }, 3_000_000);
});
