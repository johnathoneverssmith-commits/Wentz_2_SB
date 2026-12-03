import { describe, expect, it } from "vitest";
import { realPlayerNames } from "@/sim/MockSimulationService";
import { TEAMS } from "@/data/teams";
import { ROSTER_TEMPLATE } from "@/sim/roster-template";
import type { LeagueState } from "@/domain";
import { cleanConfigPatch } from "./rules.ts";
import { createLeague, DEFAULT_CONFIG } from "./seed.ts";
import { upgradeLeagueState } from "./saveMigration.ts";
import { describeUniverse, playerPoolOf, universeOf, universePatch, UNIVERSE_HINT, UNIVERSE_LABEL } from "./universe.ts";

const base = { ...DEFAULT_CONFIG, humanGmCount: 0 };
const real = new Set(realPlayerNames().map((n) => n.toLowerCase()));
const realCount = (s: LeagueState) => Object.values(s.players).filter((p) => real.has(p.name.toLowerCase())).length;

describe("roster source: default and explicit choice", () => {
  it("the default config and a config with no playerPool both make a real-NFL-player league", () => {
    expect(DEFAULT_CONFIG.playerPool).toBe("legacy");
    const { playerPool: _omit, ...noPool } = base;
    for (const cfg of [base, noPool]) {
      const s = createLeague(31, cfg);
      expect(s.dna).toBeUndefined();
      expect(realCount(s)).toBeGreaterThan(1000);
      expect(Object.values(s.players).some((p) => p.name === "Patrick Mahomes")).toBe(true);
      expect(describeUniverse(s)).toBe("Real NFL players");
    }
  });

  it("an explicit fictional choice makes a DNA league with no real names", () => {
    const s = createLeague(31, { ...base, ...universePatch({ kind: "fictional" }) });
    expect(s.config.playerPool).toBe("fictional");
    expect(s.dna).toBeDefined();
    expect(realCount(s)).toBe(0);
    expect(describeUniverse(s)).toBe("Fictional players");
  });

  it("fictional generation stays deterministic per seed, and real generation does too", () => {
    for (const playerPool of ["fictional", "legacy"] as const) {
      const a = createLeague(77, { ...base, playerPool });
      const b = createLeague(77, { ...base, playerPool });
      const rows = (s: LeagueState) => Object.values(s.players).map((p) => [p.name, p.position, p.overall, p.age, p.nfl_team]);
      expect(rows(a), playerPool).toEqual(rows(b));
    }
  });
});

describe("roster generation: real players with generated depth", () => {
  const s = createLeague(5, { ...base, fantasyDraft: false });
  it("keeps the authored ratings of the real players it ships", () => {
    const mahomes = Object.values(s.players).find((p) => p.name === "Patrick Mahomes")!;
    expect(mahomes.overall).toBe(93);
    expect(mahomes.nfl_team).toBe("KC");
  });
  it("tops every team up to the roster template with invented depth that sits behind the real players", () => {
    for (const t of TEAMS) {
      const roster = Object.values(s.players).filter((p) => p.nfl_team === t.code);
      for (const { pos, count } of ROSTER_TEMPLATE) {
        expect(roster.filter((p) => p.position === pos).length, `${t.code} ${pos}`).toBeGreaterThanOrEqual(count);
      }
    }
    const invented = Object.values(s.players).filter((p) => !real.has(p.name.toLowerCase()));
    expect(invented.length).toBeGreaterThan(0);
    expect(Math.max(...invented.map((p) => p.overall))).toBeLessThanOrEqual(74);
  });
});

describe("config round trip and existing saves", () => {
  it("the chosen source survives a JSON save and the upgrade pass, and players are untouched", () => {
    for (const playerPool of ["fictional", "legacy"] as const) {
      const s = createLeague(9, { ...base, playerPool });
      const players = JSON.stringify(s.players);
      const saved = JSON.parse(JSON.stringify(s));
      upgradeLeagueState(saved);
      expect(saved.config.playerPool).toBe(playerPool);
      expect(JSON.stringify(saved.players)).toBe(players);
      expect(playerPoolOf(saved)).toBe(playerPool);
    }
  });

  it("a save with no playerPool is read by what it holds: DNA means fictional, none means real; nothing is rewritten", () => {
    const fict = JSON.parse(JSON.stringify(createLeague(9, { ...base, playerPool: "fictional" })));
    const old = JSON.parse(JSON.stringify(createLeague(9, { ...base, playerPool: "legacy" })));
    delete fict.config.playerPool; // how a league saved before the field was written looks
    delete old.config.playerPool;
    const names = (x: LeagueState) => JSON.stringify(x.players);
    const [fb, ob] = [names(fict), names(old)];
    upgradeLeagueState(fict);
    upgradeLeagueState(old);
    expect(fict.config.playerPool).toBeUndefined();
    expect(old.config.playerPool).toBeUndefined();
    expect(names(fict)).toBe(fb);
    expect(names(old)).toBe(ob);
    expect(playerPoolOf(fict)).toBe("fictional");
    expect(playerPoolOf(old)).toBe("legacy");
    expect(describeUniverse(fict)).toBe("Fictional players");
    expect(describeUniverse(old)).toBe("Real NFL players");
    expect(universeOf(fict.config, true)).toEqual({ kind: "fictional" });
  });
});

describe("validation and wording", () => {
  const setup = { stage: "setup", config: DEFAULT_CONFIG } as LeagueState;
  it("accepts either source at creation and refuses one later", () => {
    expect(cleanConfigPatch(setup, { playerPool: "fictional" }, { creating: true }).ok).toBe(true);
    expect(cleanConfigPatch(setup, { playerPool: "legacy" }, { creating: true }).ok).toBe(true);
    expect(cleanConfigPatch(setup, { playerPool: "fictional" }).ok).toBe(false);
  });
  it("an era needs the fictional source; under the real-player default it is refused", () => {
    expect(cleanConfigPatch(setup, { leagueEra: "2011" }, { creating: true }).ok).toBe(false);
    expect(cleanConfigPatch(setup, { playerPool: "fictional", leagueEra: "2011" }, { creating: true }).ok).toBe(true);
  });
  it("labels the choice plainly and describes the real pool's snapshot and generated depth", () => {
    expect(UNIVERSE_LABEL.legacy).toBe("Real NFL players");
    expect(UNIVERSE_LABEL.fictional).toBe("Fictional players");
    expect(UNIVERSE_HINT.legacy).toMatch(/2025/);
    expect(UNIVERSE_HINT.legacy).toMatch(/invented depth/);
  });
});
