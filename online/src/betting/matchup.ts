/**
 * What the public rosters do to one offense against one defense, as the ENGINE computes it: the same rating, team-strength and
 * synergy shifts a simulated snap gets, on the default depth charts (by overall). They are centred on the engine's reference pool
 * by the engine itself, so a price follows the reference pool and the talent setting without a constant fitted to either.
 *
 * It reads ratings only: no depth chart, injury, plan, staff, seed or result. It never draws a random number.
 */
import { completionLogitShift, interceptionLogitShift, rushYardsShift, sackLogitShift, fgLogitShift, yacYardsShift } from "../../../src/engine/ratings.js";
import { Roster } from "../../../src/engine/roster.js";
import { softCap } from "../../../src/engine/sim.js";
import { synergyShift, blitzContext, blitzEffect } from "../../../src/engine/synergy.js";
import { strengthIndex, strengthShift } from "../../../src/engine/team-strength.js";

/** The engine's own soft limits on a snap's shift (`SHIFT_LIMIT` in sim.ts, which does not export them). */
const LIMIT = { complete: [0.35, 0.55], sack: [0.45, 0.75], interception: [0.35, 0.55], rushYards: [0.55, 1.0] } as const;
const limited = (k: keyof typeof LIMIT, x: number): number => softCap(x, LIMIT[k][0], LIMIT[k][1]);

const finite = (x: number): number => (Number.isFinite(x) ? x : 0);
export const FEATURES = ["complete", "sack", "interception", "rushYards", "yac", "fg"] as const;
export type Features = Record<(typeof FEATURES)[number], number>;

/**
 * The terms expected points are linear in, in the order of `PRICING.model` (`config.ts`). The book and the fitting script
 * (`analysis/economy/betting-fit/fit.mjs`) both build a row here, so what is fitted is what is priced.
 */
export const TERMS = ["base", "perTalent", "home", ...FEATURES, "edge", "completeSq", "sackSq", "rushSq", "blitzSack", "blitzComplete", "blitzUndefined"] as const;
export type Term = (typeof TERMS)[number];

export function pointsTerms(offense: Roster, defense: Roster, talentScale: number, home: boolean): Record<Term, number> {
  const f = matchupFeatures(offense, defense, talentScale);
  // what a blitz is sent into is read against the reference lineups too: the one part of a coordinator's call the rosters decide
  const blitz = blitzEffect(blitzContext(offense.offense(), defense.defense()));
  return {
    base: 1,
    perTalent: talentScale - 1,
    home: home ? 1 : 0,
    ...f,
    edge: (talentScale * (strengthIndex(offense).offense - strengthIndex(defense).defense)) / 10,
    completeSq: f.complete * f.complete,
    sackSq: f.sack * f.sack,
    rushSq: f.rushYards * f.rushYards,
    blitzSack: finite(blitz.sack),
    blitzComplete: finite(blitz.complete),
    // A reference pool with no linebackers or line (the committed 8-player sample) leaves the engine's blitz math with no
    // average to compare with (`blitzContext` returns NaN), and games with a coaching staff then score very differently.
    blitzUndefined: Number.isFinite(blitz.sack) ? 0 : 1,
  };
}

export function matchupFeatures(offense: Roster, defense: Roster, talentScale: number): Features {
  const o = offense.offense();
  const d = defense.defense();
  const catchers = [o.WR1, o.WR2, o.WR3, o.TE1];
  const dbs = [d.CB1, d.CB2, d.S1, d.S2];
  const line = [o.LT, o.LG, o.C, o.RG, o.RT];
  const rush = [d.EDGE1, d.EDGE2, d.DT1, d.DT2];
  const si = strengthIndex(offense);
  const di = strengthIndex(defense);
  const t = talentScale;
  return {
    complete: t * limited("complete", completionLogitShift(catchers, dbs, o.QB1 ?? null) + strengthShift(si, di, "complete") + synergyShift(o, d, "complete")),
    sack: t * limited("sack", sackLogitShift(line, rush) + strengthShift(si, di, "sack") + synergyShift(o, d, "sack")),
    interception: t * limited("interception", interceptionLogitShift(o.QB1 ?? null) + strengthShift(si, di, "interception") + synergyShift(o, d, "interception")),
    rushYards: t * limited("rushYards", rushYardsShift(line, [...rush, d.ILB1, d.ILB2], o.RB1 ?? null) + strengthShift(si, di, "rushYards") + synergyShift(o, d, "rushYards")),
    yac: t * yacYardsShift(o.WR1 ?? null, [d.CB1, d.CB2, d.S1, d.S2, d.ILB1, d.ILB2]),
    fg: t * fgLogitShift(offense.kicker()),
  };
}
