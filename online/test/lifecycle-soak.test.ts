import { appendFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { referencePoolInfo } from "../../src/engine/roster.js";
import { memoryTable, playLeague, seatedLeague, type LeagueSpec } from "./helpers/lifecycle-driver.js";

/**
 * Leagues played for several seasons through the server's own rules, audited after every step.
 *
 * Every GM's move goes through `online/src/decide.ts`, every check-in through `online/src/phases.ts`, and every game is
 * played by the server's own engine (`online/src/blocks.ts`): nothing is hand-assigned, not even a champion. The GMs
 * act each season (release, extend in each shape, restructure, demote, promote, tag, option, offers, deadline trades,
 * rookies, a new job when fired) or only check in. `helpers/lifecycle-audit.ts` recomputes the books on its own.
 *
 * Off by default. One league a process, so seeds can run side by side:
 *
 *   LIFECYCLE_SOAK=nfl3-casual LIFECYCLE_SEASONS=6 LIFECYCLE_OUT=/tmp/soak.jsonl \
 *     npx vitest run --root online test/lifecycle-soak.test.ts
 *
 * The engine centres its ratings on a reference pool: `NFL_POOL_PATH`, else `data/players.local.json`, else the committed
 * eight-player sample, on which it drops some rating shifts. The output names the pool. Books and rosters are valid on any
 * of them; read nothing about win rates or balance from a run on the sample.
 *
 * `LIFECYCLE_SOAK` is a name from the table below, or `all`. About 1-3 minutes a season for a 32-team league.
 * The always-on case at the bottom plays the first offseason and one full season of a four-team league, about ten seconds.
 */
const LEAGUES: LeagueSpec[] = [
  { name: "nfl3-casual", seed: 7101, seasons: 7, humans: ["KC", "GB", "PIT"], config: { difficulty: "casual", playerPool: "fictional" } },
  { name: "nfl3-expert", seed: 7202, seasons: 6, humans: ["CHI", "DAL", "SEA"], passive: [2], config: { difficulty: "expert", playerPool: "legacy" } },
  { name: "nfl2-standard", seed: 7303, seasons: 6, humans: ["NYJ", "SF"], config: { difficulty: "standard", playerPool: "fictional" } },
  { name: "nfl1-master", seed: 7404, seasons: 6, humans: ["CLE"], config: { difficulty: "master", playerPool: "legacy" } },
  { name: "nfl3-passive", seed: 7505, seasons: 6, humans: ["CAR", "LV", "NE"], passive: [0, 1, 2], config: { difficulty: "master", playerPool: "fictional" } },
  { name: "humans3-expert", seed: 7606, seasons: 9, humans: ["GB", "KC", "PIT"], config: { leagueFormat: "humansOnly", difficulty: "expert", playerPool: "legacy" } },
  { name: "humans3-standard", seed: 7707, seasons: 7, humans: ["BUF", "MIA", "DEN"], passive: [1], config: { leagueFormat: "humansOnly", difficulty: "standard", playerPool: "fictional" } },
];

const wanted = process.env.LIFECYCLE_SOAK;
const out = process.env.LIFECYCLE_OUT;

describe.runIf(!!wanted)("several seasons, audited at every step", () => {
  for (const spec of LEAGUES.filter((l) => wanted === "all" || wanted === l.name)) {
    it(
      spec.name,
      async () => {
        const seasons = Number(process.env.LIFECYCLE_SEASONS ?? spec.seasons);
        const run = { ...spec, seasons, ...(out ? { log: out } : {}) };
        const report = await playLeague(run, memoryTable(seatedLeague(run)));
        if (out) appendFileSync(out, JSON.stringify({ league: spec.name, pool: referencePoolInfo(), report: { ...report, violations: report.violations.length, stages: report.stages.length } }) + "\n");
        const kinds: Record<string, number> = {};
        for (const v of report.violations) kinds[v.code] = (kinds[v.code] ?? 0) + 1;
        expect(report.seasons).toHaveLength(seasons);
        expect(kinds, JSON.stringify(report.violations.slice(0, 12), null, 1)).toEqual({});
      },
      7_200_000,
    );
  }
});

describe("one season of a small league, audited at every step", () => {
  it(
    "keeps the books, the rosters and the calendar straight",
    async () => {
      const spec: LeagueSpec = { name: "small", seed: 7804, seasons: 2, humans: ["GB", "KC", "PIT"], config: { leagueFormat: "humansOnly", difficulty: "standard", playerPool: "fictional" } };
      const report = await playLeague(spec, memoryTable(seatedLeague(spec)));
      expect(report.violations).toEqual([]);
      expect(report.seasons).toHaveLength(2);
      expect(report.seasons[1]!.champion).toBeTruthy();
      // the audit had something to audit
      const flow = report.seasons.map((r) => r.flow);
      const total = (k: "released" | "demoted" | "retired" | "expired"): number => flow.reduce((n, f) => n + f[k], 0);
      expect(total("released")).toBeGreaterThan(0);
      expect(total("demoted")).toBeGreaterThan(0);
      expect(total("retired")).toBeGreaterThan(0);
      expect(total("expired")).toBeGreaterThan(0);
    },
    120_000,
  );
});
