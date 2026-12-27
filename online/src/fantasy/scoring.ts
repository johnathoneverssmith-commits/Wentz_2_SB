/**
 * Half-PPR scoring from committed per-game statistics.
 *
 * Points are integers in HUNDREDTHS of a point, so a score such as 1 point per 25
 * passing yards (0.04 a yard) is exact, sums never drift, and a retry recomputes
 * byte-identical numbers. Display divides by 100.
 *
 * SUPPORTED categories are exactly the ones the committed box score persists
 * (`PlayerGameLine`, written by `playerLinesFrom` in src/sim-service/boxscore-map.ts and
 * accrued per week into `LeagueState.statLedger`):
 *   passYds, passTd, passInt, rushYds, rushTd, rec, recYds, recTd.
 *
 * UNSUPPORTED, and therefore scored as nothing and never estimated:
 *   - fumbles lost: the engine counts them on its play trace, but the stored player line
 *     has no fumble field (only the *forcing defender's* `ffum`), so a fantasy "-2" cannot
 *     be attributed to the ball carrier from committed data.
 *   - individual two-point conversions: no field for them exists in the stored line, and
 *     the engine's conversion plays are not attributed to a player in it.
 * `UNSUPPORTED_CATEGORIES` is shown in the UI beside the scoring rules.
 */

export interface FantasyStatLine {
  passYds?: number;
  passTd?: number;
  passInt?: number;
  rushYds?: number;
  rushTd?: number;
  rec?: number;
  recYds?: number;
  recTd?: number;
}

export const SUPPORTED_STAT_KEYS = ["passYds", "passTd", "passInt", "rushYds", "rushTd", "rec", "recYds", "recTd"] as const;
export type StatKey = (typeof SUPPORTED_STAT_KEYS)[number];

export interface ScoringCategory {
  key: StatKey;
  label: string;
  /** hundredths of a point per unit */
  hundredthsPerUnit: number;
}

export const SCORING: readonly ScoringCategory[] = [
  { key: "passYds", label: "Passing yards (1 per 25)", hundredthsPerUnit: 4 },
  { key: "passTd", label: "Passing touchdowns (4)", hundredthsPerUnit: 400 },
  { key: "passInt", label: "Interceptions thrown (−2)", hundredthsPerUnit: -200 },
  { key: "rushYds", label: "Rushing yards (1 per 10)", hundredthsPerUnit: 10 },
  { key: "rushTd", label: "Rushing touchdowns (6)", hundredthsPerUnit: 600 },
  { key: "rec", label: "Receptions (0.5)", hundredthsPerUnit: 50 },
  { key: "recYds", label: "Receiving yards (1 per 10)", hundredthsPerUnit: 10 },
  { key: "recTd", label: "Receiving touchdowns (6)", hundredthsPerUnit: 600 },
];

export const UNSUPPORTED_CATEGORIES: readonly { label: string; why: string }[] = [
  {
    label: "Fumbles lost (−2)",
    why: "The stored player line has no fumble field for the ball carrier, so it cannot be attributed. Not estimated.",
  },
  {
    label: "Individual two-point conversions (2)",
    why: "Conversion plays are not attributed to a player in the stored line. Not estimated.",
  },
];

export interface ScoreBreakdownRow {
  key: StatKey;
  label: string;
  units: number;
  hundredths: number;
}

export interface PlayerScore {
  hundredths: number;
  rows: ScoreBreakdownRow[];
}

const finite = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/**
 * Score one player-game. Each statistic belongs to exactly one category, so nothing is counted twice:
 * a passing touchdown is `passTd` for the passer and `recTd` for the receiver (two players, one each),
 * never also a rushing touchdown; an interception is the passer's `passInt` only.
 */
export function scoreLine(line: FantasyStatLine | undefined | null): PlayerScore {
  const rows: ScoreBreakdownRow[] = [];
  let total = 0;
  for (const cat of SCORING) {
    const units = finite(line?.[cat.key]);
    if (units === 0) continue;
    const hundredths = Math.round(units * cat.hundredthsPerUnit);
    rows.push({ key: cat.key, label: cat.label, units, hundredths });
    total += hundredths;
  }
  return { hundredths: total, rows };
}

/** Keep only supported keys, as non-negative integers: what is stored, bounded. */
export function pickSupported(line: Record<string, unknown> | undefined | null): FantasyStatLine {
  const out: FantasyStatLine = {};
  if (!line) return out;
  for (const k of SUPPORTED_STAT_KEYS) {
    const v = finite(line[k]);
    // yards may be negative (a loss on a run); counts may not
    if (v !== 0) out[k] = Math.round(v);
  }
  return out;
}

export const toPoints = (hundredths: number): number => hundredths / 100;
export const formatPoints = (hundredths: number): string => (hundredths / 100).toFixed(2);
