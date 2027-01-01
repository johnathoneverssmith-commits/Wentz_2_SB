import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { emptyReveal } from "@/state/reveal.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { onStageEntered } from "../src/phases.js";
import { simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";

/**
 * Events over real engine seasons, through the production checkpoint entries, with the engine's own
 * injuries and weekly healing in play. EVENT_SEEDS=n sets how many leagues (default 1; a season takes about
 * a minute). EVENT_REPORT=1 prints the numbers.
 */
const SEEDS = Number(process.env.EVENT_SEEDS ?? 1);
const REPORT = !!process.env.EVENT_REPORT;

function season(seed: number): LeagueState {
  const s = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: 1, eventFrequency: "medium" });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
  s.stage = "preseason";
  s.week = 1;
  s.reveal = emptyReveal();
  s.simEngine = "engine";
  const shape = seasonShape(s);
  simulateBlock(s, "PRE", 1, shape.preseasonWeeks);
  s.stage = "regularSeason";
  s.week = 1;
  onStageEntered(s, "preseason");
  s.stage = "tradeDeadline";
  onStageEntered(s, "regularSeason");
  s.stage = "playoffs";
  s.bracket = null;
  onStageEntered(s, "regularSeason");
  void simulatePlayoffBlock;
  return s;
}

describe("events over real engine seasons", () => {
  const leagues: LeagueState[] = [];
  for (let i = 0; i < SEEDS; i++) leagues.push(season(9100 + i));

  it("rolls every checkpoint once for every team, with category and sign mixes near the table", () => {
    let events = 0;
    let good = 0;
    const byCat: Record<string, number> = {};
    for (const s of leagues) {
      expect(Object.keys(s.randomEvents!.rolls)).toHaveLength(3);
      for (const roll of Object.values(s.randomEvents!.rolls)) {
        expect(Object.keys(roll)).toHaveLength(32);
        for (const r of Object.values(roll)) for (const e of r.events) {
          events++;
          if (e.sign > 0) good++;
          byCat[e.category] = (byCat[e.category] ?? 0) + 1;
        }
      }
    }
    const perTeamCheckpoint = events / (leagues.length * 96);
    if (REPORT) console.log(`events ${events}; per team-checkpoint ${perTeamCheckpoint.toFixed(2)}; good ${((good / events) * 100).toFixed(1)}%`, byCat);
    // medium is 1-3 a checkpoint, about two on average
    expect(perTeamCheckpoint).toBeGreaterThan(1.4);
    expect(perTeamCheckpoint).toBeLessThan(2.6);
    // with real injuries around, a few good-availability draws become early returns and the rest of the table
    // keeps its half-and-half: nothing near a lopsided split
    expect(good / events).toBeGreaterThan(0.4);
    expect(good / events).toBeLessThan(0.6);
    expect((byCat["ratings"] ?? 0) / events).toBeLessThan(0.2);
  });

  it("never picks an early return for a player this same checkpoint just hurt", () => {
    for (const s of leagues) {
      for (const [key, roll] of Object.entries(s.randomEvents!.rolls)) {
        const hurt = new Set<string>();
        for (const r of Object.values(roll)) for (const e of r.events) if (e.category === "availability" && e.sign < 0 && e.playerId) hurt.add(`${e.teamCode}|${e.playerId}`);
        for (const r of Object.values(roll)) for (const e of r.events) {
          if (e.category === "availability" && e.sign > 0) expect(hurt.has(`${e.teamCode}|${e.playerId}`), `${key} ${e.id}`).toBe(false);
        }
      }
    }
  });

  it("sits event setbacks out for the games they name, and measures them against the engine's own injuries", () => {
    let eventGames = 0;
    let engineGames = 0;
    let setbacks = 0;
    for (const s of leagues) {
      const abs = s.randomEvents!.absences.filter((a) => a.season === s.season);
      const fromEvents = new Map<string, Set<string>>();
      for (const a of abs) {
        const set = fromEvents.get(a.playerId) ?? new Set<string>();
        for (let w = a.fromWeek; w <= a.toWeek; w++) set.add(String(w));
        fromEvents.set(a.playerId, set);
      }
      setbacks += abs.length;
      for (const g of s.games.filter((x) => x.phase === "REG" && x.played)) {
        for (const id of [...(g.sidelined?.home ?? []), ...(g.sidelined?.away ?? [])]) {
          if (fromEvents.get(id)?.has(String(g.week))) eventGames++;
          else engineGames++;
        }
      }
      // every window an event named is sat out in each game that player's team played in it
      for (const a of abs) {
        const p = s.players[a.playerId];
        if (!p) continue;
        const played = s.games.filter((g) => g.phase === "REG" && g.played && g.week >= a.fromWeek && g.week <= a.toWeek && (g.homeTeam === p.nfl_team || g.awayTeam === p.nfl_team));
        if (process.env.EVENT_DEBUG) console.log("ABS", JSON.stringify(a), p.nfl_team, p.position, played.map((g) => [g.week, JSON.stringify(g.sidelined)?.slice(0, 80)]));
        for (const g of played) expect([...(g.sidelined?.home ?? []), ...(g.sidelined?.away ?? [])], `${a.eventId} week ${g.week}`).toContain(p.id);
      }
    }
    if (REPORT) console.log(`setbacks ${setbacks}; player-games out from events ${eventGames}; from engine injuries ${engineGames}`);
    expect(setbacks).toBeGreaterThan(0);
  });

  it("keeps repeats and cumulative rating shifts bounded", () => {
    for (const s of leagues) {
      const net = new Map<string, number>();
      const hits = new Map<string, number>();
      for (const m of s.randomEvents!.ratingMods) {
        net.set(m.playerId, (net.get(m.playerId) ?? 0) + m.delta);
        hits.set(m.playerId, (hits.get(m.playerId) ?? 0) + 1);
      }
      if (REPORT) console.log(`rating events ${s.randomEvents!.ratingMods.length}; most on one player ${Math.max(0, ...hits.values())}; largest net ${Math.max(0, ...[...net.values()].map(Math.abs)).toFixed(1)}`);
      for (const v of net.values()) expect(Math.abs(v)).toBeLessThanOrEqual(5);
    }
  });
});
