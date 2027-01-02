import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG, createLeague, fillRosterGaps } from "@/state/seed.ts";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { generateFictionalPool } from "@/sim/leagueDna/generate.ts";
import { neutralDna } from "@/sim/leagueDna/dna.ts";
import { rollCheckpointEvents } from "@/state/randomEvents.ts";
import { ensureHoodedFigureEncounters, hoodedFigureEncounterFor, resolveHoodedFigureEncounter, updateHoodedFigureStreaks } from "@/state/hoodedFigure.ts";
import { retirementSeed, upsertRookiePlayer } from "@/state/rules.ts";

import { hiddenKeyFrom, withHiddenDraws } from "../src/hiddenDraws.js";

/**
 * Everything the league keeps hidden (a prospect's true rating, a rookie's ceiling, a DNA league's players' ceilings,
 * which random event lands where) used to be a pure function of numbers a member is sent (the league seed, the DNA seed,
 * a prospect's id), through shared generators the client holds. `seed-exposure.test.ts` shows it over the real pull;
 * these pin the repair at the source, without a database: the draws come off the league's secret, the same secret
 * draws the same dice, and every visible field is exactly what it was.
 */
// fixed salts: the checks compare samples against thresholds, and a fresh random key failed one of them now and then
const keyA = hiddenKeyFrom(Buffer.alloc(32, 1));
const keyB = hiddenKeyFrom(Buffer.alloc(32, 2));
const sim = new MockSimulationService();
const agree = <T>(a: T[], b: T[]) => a.filter((x, i) => x === b[i]).length / a.length;

describe("hidden draws come off the league's secret", () => {
  it("a draft class: visible fields are unchanged, the true ratings are not a function of the seed", () => {
    const legacy = sim.generateDraftClass(6354, 2027);
    const a = withHiddenDraws(keyA, () => sim.generateDraftClass(6354, 2027));
    const a2 = withHiddenDraws(keyA, () => sim.generateDraftClass(6354, 2027));
    const b = withHiddenDraws(keyB, () => sim.generateDraftClass(6354, 2027));
    const visible = (c: typeof legacy) => c.map(({ trueOverall: _t, ...rest }) => rest);
    expect(visible(a)).toEqual(visible(legacy)); // names, schools, measurables, projections: untouched
    expect(a2).toEqual(a); // the same secret draws the same dice (a retry, a restart, a second process)
    expect(agree(a.map((p) => p.trueOverall), legacy.map((p) => p.trueOverall))).toBeLessThan(0.3); // not the seed's class
    expect(agree(a.map((p) => p.trueOverall), b.map((p) => p.trueOverall))).toBeLessThan(0.3); // and not another league's
    // same distribution: a hidden draw is not a different game
    const mean = (c: typeof a) => c.reduce((n, p) => n + p.trueOverall, 0) / c.length;
    expect(Math.abs(mean(a) - mean(legacy))).toBeLessThan(1.5);
  });

  it("a rookie's ceiling is not recomputable from his id", () => {
    const build = (key: Buffer | null) => {
      const s = createLeague(7, { ...DEFAULT_CONFIG, fantasyDraft: false });
      const go = () => {
        const ids = s.draftClass.slice(0, 40).map((p) => p.id);
        for (const id of ids) upsertRookiePlayer(s, id, "KC", 2, false);
        return ids.map((id) => s.players[`p_rookie_${id}`]!);
      };
      return key ? withHiddenDraws(key, go) : go();
    };
    const legacy = build(null);
    const a = build(keyA);
    expect(build(keyA).map((p) => p.potential)).toEqual(a.map((p) => p.potential));
    // everything a client sees of him is unchanged, so only the hidden ceiling moved
    const visible = (ps: typeof a) => ps.map(({ potential: _p, ...rest }) => rest);
    expect(visible(a)).toEqual(visible(legacy));
    expect(agree(a.map((p) => p.potential), legacy.map((p) => p.potential))).toBeLessThan(0.3);
    expect(a.every((p) => p.potential! >= p.overall + 2)).toBe(true); // the rule's own floor still holds
  });

  it("a DNA league's players' ceilings are not a function of the DNA seed", () => {
    const dna = { ...neutralDna(), dnaSeed: 12345 };
    const legacy = generateFictionalPool(dna);
    const a = withHiddenDraws(keyA, () => generateFictionalPool(dna));
    expect(withHiddenDraws(keyA, () => generateFictionalPool(dna)).map((p) => p.potential)).toEqual(a.map((p) => p.potential));
    const visible = (ps: typeof a) => ps.map(({ potential: _p, ...rest }) => rest);
    expect(visible(a)).toEqual(visible(legacy));
    const young = legacy.map((p, i) => [p, a[i]!] as const).filter(([p]) => p.potential! > p.overall);
    expect(young.length).toBeGreaterThan(50); // there are ceilings to compare
    expect(agree(young.map(([, q]) => q.potential), young.map(([p]) => p.potential))).toBeLessThan(0.5);
  });

  it("which random events land where is not a function of the seed", () => {
    const make = (key: Buffer | null) => {
      const s = createLeague(9, { ...DEFAULT_CONFIG, fantasyDraft: false, eventFrequency: "high" });
      fillRosterGaps(s);
      s.simEngine = "engine";
      const go = () => rollCheckpointEvents(s, "preseason");
      return JSON.stringify(key ? withHiddenDraws(key, go) : go());
    };
    const legacy = make(null);
    expect(legacy).toContain('"category"'); // there are events to compare
    expect(make(keyA)).toBe(make(keyA));
    expect(make(keyA)).not.toBe(legacy);
    expect(make(keyA)).not.toBe(make(keyB));
  });

  it("who retires is not a function of the seed", () => {
    const s = createLeague(9, DEFAULT_CONFIG);
    const legacy = retirementSeed(s);
    expect(legacy).toBe(s.season + (s.seed ?? 0) * 7919); // the solo game's own key, unchanged
    const a = withHiddenDraws(keyA, () => retirementSeed(s));
    expect(withHiddenDraws(keyA, () => retirementSeed(s))).toBe(a);
    expect(a).not.toBe(legacy);
    expect(a).not.toBe(withHiddenDraws(keyB, () => retirementSeed(s)));
  });

  it("the Hooded Figure's price points, and what a payment does, are not computable from public strings", () => {
    const make = (key: Buffer | null) => {
      const s = createLeague(9001, { ...DEFAULT_CONFIG, humanGmCount: 2 });
      fillRosterGaps(s);
      s.gms[0]!.teamCode = "KC";
      s.gms[0]!.isHuman = true;
      s.gms[1]!.teamCode = "BUF";
      s.gms[1]!.isHuman = true;
      const season0 = s.season;
      for (const season of [season0, season0 + 1]) {
        s.season = season;
        const base = { season, madePlayoffs: false, seed: 0, furthestRound: "none" as const, wonSuperBowl: false, eliminationMargin: null, pointDifferential: -90, rivalsEliminated: [] };
        s.history.push(
          { ...base, gmId: s.gms[0]!.id, teamCode: "KC", regularSeasonRecord: { wins: 3, losses: 14, ties: 0 } },
          { ...base, gmId: s.gms[1]!.id, teamCode: "BUF", regularSeasonRecord: { wins: 12, losses: 5, ties: 0 } },
        );
        updateHoodedFigureStreaks(s);
      }
      const go = () => {
        ensureHoodedFigureEncounters(s);
        const thresholds = hoodedFigureEncounterFor(s, "KC")!.thresholds;
        const outcomes = [5, 10, 20, 40, 80].map((m) => {
          const t = structuredClone(s);
          const e = resolveHoodedFigureEncounter(t, "KC", m * 1_000_000);
          return [e.swindle, e.branch, e.tier];
        });
        return JSON.stringify({ thresholds, outcomes });
      };
      return key ? withHiddenDraws(key, go) : go();
    };
    const legacy = make(null);
    expect(make(keyA)).toBe(make(keyA));
    expect(make(keyA)).not.toBe(legacy);
    expect(make(keyA)).not.toBe(make(keyB));
  });
});
