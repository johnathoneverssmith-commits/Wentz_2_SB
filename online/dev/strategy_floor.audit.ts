/**
 * Does the high_floor GM strategy lower the bad tail of a team's results?
 *
 *   cd online && LEAGUES=24 GAMES_PER_TEAM=17 npx vitest run --config dev/vitest.audit.config.ts dev/strategy_floor.audit.ts
 *
 * Each league is fantasy-drafted by 32 CPU GMs (Expert), strategies assigned by
 * rotating (slot + league) mod 8, so over 8 leagues each strategy holds each slot
 * equally often (draft position is not a confound). Rosters then play the engine:
 * each team 17 games vs random opponents (home/away alternating). Two conditions:
 *   roster-only: every team on the default game plan (isolates roster building);
 *   roster+plan: every team on its strategy's CPU plan (what the game plays).
 * Uncertainty: bootstrap over team-seasons (cluster), 2000 resamples.
 * Raw rows go to $AUDIT_OUT (default scratchpad), not the repo.
 */
import { writeFileSync } from "node:fs";
import { it } from "vitest";

import type { LeagueState, Player } from "@/domain";
import { openStandingMarketFromUndrafted } from "@/state/rules.ts";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { AI_SEASON_STRATEGIES, type AiSeasonStrategy } from "@/state/aiStrategy.ts";
import { onStageEntered } from "../src/phases.js";

import { cleanPlan, DEFAULT_PLAN, STRATEGY_PLANS } from "../../src/engine/gameplan.js";
import { Roster } from "../../src/engine/roster.js";
import { simulateGame } from "../../src/engine/sim.js";
import type { Player as EnginePlayer } from "../../src/schema/player.js";

const LEAGUES = Number(process.env.LEAGUES ?? 24);
const GAMES = Number(process.env.GAMES_PER_TEAM ?? 17);
const TALENT = Number(process.env.TALENT ?? 1.5);
const OUT = process.env.AUDIT_OUT ?? "/tmp/claude-0/s/352760515235/scratchpad/strategy_floor.json";

function drafted(seed: number, shift: number): { s: LeagueState; strat: Record<string, AiSeasonStrategy> } {
  const s = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: 1, difficulty: "expert" });
  for (const g of s.gms) g.isHuman = false;
  const codes = Object.keys(s.teams).sort();
  const strat: Record<string, AiSeasonStrategy> = {};
  codes.forEach((c, i) => {
    const st = AI_SEASON_STRATEGIES[(i + shift) % AI_SEASON_STRATEGIES.length]!;
    strat[c] = st;
    const gm = s.aiGms?.find((g) => g.teamCode === c);
    if (gm) gm.strategy = st;
  });
  s.stage = "fantasyDraft";
  onStageEntered(s, "setup");
  openStandingMarketFromUndrafted(s);
  fillRosterGaps(s);
  return { s, strat };
}

const rosterOf = (s: LeagueState, code: string): Roster =>
  new Roster(code, Object.values(s.players).filter((p: Player) => p.nfl_team === code && !p.retired && !p.free_agent) as unknown as EnginePlayer[]);

interface Row { league: number; team: string; strategy: string; cond: string; margins: number[]; ageMean: number; ovr: number }

it("high_floor measurement", () => {
  const rows: Row[] = [];
  let rngState = 12345;
  const rnd = () => ((rngState = (rngState * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  for (let L = 0; L < LEAGUES; L++) {
    const { s, strat } = drafted(5000 + L, L);
    const codes = Object.keys(s.teams).sort();
    const rosters = Object.fromEntries(codes.map((c) => [c, rosterOf(s, c)]));
    const info = Object.fromEntries(codes.map((c) => {
      const ps = Object.values(s.players).filter((p) => p.nfl_team === c && !p.retired && !p.free_agent);
      const starters = [...ps].sort((a, b) => (b.overall ?? 0) - (a.overall ?? 0)).slice(0, 30);
      return [c, { age: ps.reduce((a, p) => a + (p.age ?? 0), 0) / ps.length, ovr: starters.reduce((a, p) => a + (p.overall ?? 0), 0) / starters.length }];
    }));
    for (const cond of ["roster", "plan"]) {
      const plan = (c: string) => (cond === "plan" ? cleanPlan({ ...DEFAULT_PLAN, ...STRATEGY_PLANS[strat[c]!] }) : undefined);
      const m: Record<string, number[]> = Object.fromEntries(codes.map((c) => [c, []]));
      // schedule: each team hosts/visits random opponents until it has GAMES games
      for (let k = 0; k < GAMES; k++) {
        const order = [...codes].sort(() => rnd() - 0.5);
        for (let i = 0; i < order.length; i += 2) {
          const h = k % 2 === 0 ? order[i]! : order[i + 1]!;
          const a = k % 2 === 0 ? order[i + 1]! : order[i]!;
          const g = simulateGame(777 * L + 31 * k + i * 7 + (cond === "plan" ? 99991 : 0), h, a, {
            homeRoster: rosters[h]!, awayRoster: rosters[a]!, talentScale: TALENT, overtime: "nfl",
            ...(plan(h) ? { homePlan: plan(h), awayPlan: plan(a) } : {}),
          });
          m[h]!.push(g.score[0] - g.score[1]);
          m[a]!.push(g.score[1] - g.score[0]);
        }
      }
      for (const c of codes) rows.push({ league: L, team: c, strategy: strat[c]!, cond, margins: m[c]!, ageMean: info[c]!.age, ovr: info[c]!.ovr });
    }
    // eslint-disable-next-line no-console
    console.log(`league ${L + 1}/${LEAGUES} done`);
  }
  writeFileSync(OUT, JSON.stringify({ LEAGUES, GAMES, TALENT, rows }));
});
