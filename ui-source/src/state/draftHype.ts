/**
 * The talk about a rookie class before it is drafted: one headline over the draft board.
 *
 * It reads public information only (positions, projected rounds, college grades), then adds its own mistake, seeded by
 * the league and the year. So it is the same for every GM and after every reload, and it is sometimes wrong: hype is
 * not a scouting report. It never reads a true rating.
 */
import type { DraftProspect, Position } from "@/domain";

import { gauss } from "./scouting";

type Public = Pick<DraftProspect, "position" | "projectedRound" | "collegeOverall">;

export type HypeKind = "qb" | "ol" | "dl" | "skill" | "db" | "lb" | "meat" | "top" | "balanced";

export const HYPE_HEADLINE: Record<HypeKind, string> = {
  qb: "Projected to be a QB-heavy draft",
  ol: "Projected to be an offensive line-heavy draft",
  dl: "Projected to be a defensive line-heavy draft",
  skill: "Projected to be a skill-position-heavy draft",
  db: "Projected to be a secondary-heavy draft",
  lb: "Projected to be a linebacker-heavy draft",
  meat: "Projected to be a meat-and-potatoes draft",
  top: "Projected to be a top-heavy draft",
  balanced: "Projected to be a balanced draft",
};

/**
 * Each group's share of the first three projected rounds (earlier rounds counting more), and how much it varies:
 * mean and standard deviation over 600 generated classes.
 */
const GROUPS: { kind: HypeKind; positions: Position[]; mean: number; sd: number }[] = [
  { kind: "qb", positions: ["QB"], mean: 0.081, sd: 0.0303 },
  { kind: "ol", positions: ["OT", "OG", "C"], mean: 0.2109, sd: 0.0427 },
  { kind: "dl", positions: ["EDGE", "DT"], mean: 0.2042, sd: 0.042 },
  { kind: "skill", positions: ["WR", "RB", "TE"], mean: 0.2317, sd: 0.0455 },
  { kind: "db", positions: ["CB", "S"], mean: 0.1813, sd: 0.0425 },
  { kind: "lb", positions: ["ILB", "OLB"], mean: 0.0897, sd: 0.0312 },
];
/** How far the best eight college grades stand above those ranked 17th to 64th (same 600 classes). */
const TOP_GAP = { mean: 8.07, sd: 0.707 };

/** The size of the talk's own mistake, in the same standard deviations as the class's real lean. */
const HYPE_ERROR = 1;
/** Nothing stands out below this. */
const STANDS_OUT = 1;

const average = (x: readonly number[]): number => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : 0);

/** What the public board itself leans toward, in standard deviations, before anyone talks it up. */
export function classLean(draftClass: readonly Public[]): Record<Exclude<HypeKind, "balanced">, number> {
  const weight = (p: Public): number => Math.max(0, 4 - p.projectedRound);
  const total = draftClass.reduce((n, p) => n + weight(p), 0) || 1;
  const z = Object.fromEntries(
    GROUPS.map((g) => [g.kind, (draftClass.reduce((n, p) => n + (g.positions.includes(p.position) ? weight(p) : 0), 0) / total - g.mean) / g.sd]),
  ) as Record<Exclude<HypeKind, "balanced">, number>;
  // both lines together: only a lean when neither is thin
  z.meat = z.ol > 0 && z.dl > 0 ? (z.ol + z.dl) / Math.SQRT2 : -1;
  const grades = draftClass.map((p) => p.collegeOverall).sort((a, b) => b - a);
  z.top = grades.length >= 64 ? (average(grades.slice(0, 8)) - average(grades.slice(16, 64)) - TOP_GAP.mean) / TOP_GAP.sd : 0;
  return z;
}

export function draftHype(draftClass: readonly Public[], seed: number, year: number): HypeKind | null {
  if (draftClass.length === 0) return null;
  let best: HypeKind = "balanced";
  let score = STANDS_OUT;
  for (const [kind, z] of Object.entries(classLean(draftClass)) as [Exclude<HypeKind, "balanced">, number][]) {
    const talked = z + HYPE_ERROR * gauss(`${seed}|${year}|hype|${kind}`);
    if (talked > score) [best, score] = [kind, talked];
  }
  return best;
}
