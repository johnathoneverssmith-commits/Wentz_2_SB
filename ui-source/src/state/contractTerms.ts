/**
 * The numbers a client puts on a contract, checked once and the same way everywhere.
 *
 * Every financial request arrives as JSON, so each figure is whatever the sender typed: a string, `true`, `NaN` (as `null`),
 * `-0`, `1e308`. These helpers answer "is this a real figure" before any of it is stored or multiplied, so a bad value
 * cannot reach the arithmetic (`salary * years + guarantee` is `Infinity` for two finite numbers). They validate; they do
 * not decide what a fair price is — that stays with the player's ask and the cap.
 */

/** The most years any contract runs. */
export const MAX_CONTRACT_YEARS = 5;

/** A real, finite number (not a string, boolean, array, `null`, `NaN` or an infinity). */
export const isFiniteNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Whole years, one to five. */
export const isContractYears = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= MAX_CONTRACT_YEARS;

/** A salary in $M that is a sum of money: finite and above zero (`-0` is not above zero). */
export const isSalary = (x: unknown): x is number => isFiniteNumber(x) && x > 0;

/** A one-off sum in $M (a bonus, a guarantee): finite and not below zero. `-0` is zero. */
export const isSum = (x: unknown): x is number => isFiniteNumber(x) && x >= 0;

/**
 * Checks a whole offer's figures. Returns the reason it is not a real offer, or null.
 *
 * `maxSalary` is the biggest per-year figure the game allows for this deal; the guarantee cannot exceed what the deal
 * pays in total (a "guarantee" of more than the contract is worth is not a larger promise, it is a larger number).
 */
export function termsProblem(t: { salary: unknown; years: unknown; guaranteed?: unknown; bonus?: unknown }, maxSalary: number): string | null {
  if (!isContractYears(t.years)) return "Contracts run one to five whole years.";
  if (!isSalary(t.salary)) return "Enter a salary.";
  if (t.salary > maxSalary) return `No deal can pay more than $${Math.round(maxSalary * 10) / 10}M a year.`;
  if (t.bonus !== undefined) {
    if (!isSum(t.bonus)) return "The signing bonus has to be a sum of money, not less than nothing.";
    if (t.bonus > t.salary * t.years) return "A signing bonus can't be more than the deal pays in total.";
  }
  if (t.guaranteed !== undefined) {
    if (!isSum(t.guaranteed)) return "The guarantee has to be a sum of money, not less than nothing.";
    if (t.guaranteed > t.salary * t.years + (isFiniteNumber(t.bonus) ? t.bonus : 0)) return "A guarantee can't be more than the deal pays in total.";
  }
  return null;
}
