/**
 * The two moves a front office makes on a contract it already owns.
 *
 * Both were buttons on Roster & Cap that said "Not available in this build
 * yet" — which left a GM with exactly one lever for cap trouble (cut the
 * player) and no way at all to keep someone they wanted. Real cap management
 * is mostly these two.
 */
import { eventCapPendingFor } from "./randomEvents.ts";
import { deadBySeason, deadNextYearFor } from "./releaseCost.ts";
import type { LeagueState, Player } from "@/domain";
import { contractValueFor, MAX_CONTRACT_M } from "@/sim/MockSimulationService";
import { playerPriorities } from "@/sim/priorities";
import { practiceSquadTeam } from "./practiceSquad.ts";
import { isContractYears, termsProblem } from "./contractTerms.ts";

import { BASE_MIN_SALARY_M, marketScale, minSalaryM, scaledM } from "./capEconomy.ts";
import { type ContractStructure, dropSchedule, isStructure, planExtension, scheduleOf } from "./contractStructure.ts";

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** The league minimum; a restructure can never take a salary below it. */

/**
 * The most a restructure converts, as a share of this year's hit above the
 * minimum. The real rule is that base salary can be converted to bonus almost
 * without limit; the cap here is a stand-in for the part a player's agent
 * won't sign away, and it keeps a single restructure from being a magic wand.
 *
 * Free Agency + Contracts optimization pass (contracts.restructure).
 */
const CONVERTIBLE_SHARE = 0.75;

export interface ContractMoveResult {
  ok: boolean;
  reason?: string;
  /** cap freed this year, for the confirmation the screen shows */
  freed?: number | undefined;
}

/**
 * What a restructure converts and where it lands, without applying it.
 *
 * Shared by `previewRestructure` (reports `freed`) and `restructureContract`
 * (applies `hits`) so the two can never quietly disagree about how much this
 * year is actually relieved by — which independently re-deriving the same
 * rounding twice already once let happen (see the note on `othersChange`).
 */
function planRestructure(
  c: NonNullable<Player["contract"]>,
  minSalary: number,
): { convertible: number; perYear: number; hits: number[] } {
  const years = c.years_remaining;
  const thisYear = c.cap_hit_by_year[0] ?? 0;
  const convertible = round1(Math.max(0, thisYear - minSalary) * CONVERTIBLE_SHARE);
  const perYear = convertible / years;

  // Round every later year first, then let this year absorb whatever their
  // independent rounding didn't take — otherwise rounding `perYear` onto
  // each year separately (rounding this year's cut by the same `perYear`
  // rounded the same way) can drift the total by a few cents' worth of
  // cap space that's supposed to only move, never appear or vanish.
  const hits = [...c.cap_hit_by_year];
  let othersChange = 0;
  for (let i = 1; i < years; i++) {
    const before = hits[i] ?? 0;
    const after = round1(before + perYear);
    hits[i] = after;
    othersChange += after - before;
  }
  hits[0] = round1((hits[0] ?? 0) - othersChange);
  return { convertible, perYear, hits };
}

/** What a restructure would do, without doing it. */
export function previewRestructure(p: Player, season: number, minSalary = BASE_MIN_SALARY_M): ContractMoveResult {
  const c = p.contract;
  if (!c) return { ok: false, reason: "He isn't under contract." };
  if (c.years_remaining < 2) {
    return {
      ok: false,
      reason: "A restructure pushes money into later years, and this deal has none left. Extend him first.",
    };
  }
  // exploit audit (contracts §3, "repeated restructure loop"): the 75%-of-
  // margin conversion cap is meant to apply once — without this gate, a GM
  // could click Restructure repeatedly in one sitting and, across three or
  // four clicks, convert nearly all of a contract's remaining value instead
  // of 75% of it (e.g. a $20M year-one hit: one restructure frees ~$14.3M;
  // three back-to-back restructures free ~$18.7M of the same contract).
  if (c.restructured_season === season) {
    return { ok: false, reason: "Already restructured this season. One restructure a year, same as real cap rules." };
  }
  const thisYear = c.cap_hit_by_year[0] ?? 0;
  const convertible = round1(Math.max(0, thisYear - minSalary) * CONVERTIBLE_SHARE);
  if (convertible < 0.5) {
    return { ok: false, reason: "He's already close enough to the minimum that there's nothing to convert." };
  }
  const { hits } = planRestructure(c, minSalary);
  const freed = round1(thisYear - hits[0]!);
  return { ok: true, freed };
}

/**
 * Converts base salary into a prorated signing bonus: this year gets cheaper,
 * every later year of the deal gets dearer by the same total.
 *
 * The cost is the one the real rule has: the money doesn't go away, it just
 * arrives later, and it becomes guaranteed on the way — releasing him after
 * accelerates it onto this year's cap as dead money (`releasePenalty`).
 */
export function restructureContract(p: Player, season: number, minSalary = BASE_MIN_SALARY_M): ContractMoveResult {
  const check = previewRestructure(p, season, minSalary);
  if (!check.ok) return check;
  const c = p.contract!;
  const { convertible, perYear, hits } = planRestructure(c, minSalary);
  // a deal with a persisted split keeps it: the converted money is bonus, prorated onto the later years
  const split = scheduleOf(c);
  c.cap_hit_by_year = hits;
  if (split) {
    // every converted dollar is bonus: the later years carry their prorations and this year carries the rest,
    // so the split accounts for the whole conversion (a release accelerates all of it, as the legacy rule does)
    const laterAdded = hits.slice(1).reduce((a, _h, i) => a + (round1(split.bonus[i + 1]! + perYear) - split.bonus[i + 1]!), 0);
    c.guaranteed_by_year = split.bonus.map((b, i) => (i === 0 ? round1(b + (convertible - laterAdded)) : round1(b + perYear)));
    c.salary_by_year = hits.map((h, i) => round1(h - c.guaranteed_by_year![i]!));
  }
  c.signing_bonus = round1(c.signing_bonus + convertible);
  c.guaranteed = round1(c.guaranteed + convertible);
  // the converted money now sits on every year of the deal, and follows him
  // through an extension — otherwise restructuring and then extending would
  // make the bill disappear, which is the one thing proration never does
  c.prorated_per_year = round1((c.prorated_per_year ?? 0) + perYear);
  c.restructured_season = season;
  return { ok: true, freed: check.freed };
}

/** What the player is asking for to sign on for more years. */
export function extensionAsk(p: Player, scale = 1): { baseSalary: number; years: number; guaranteed: number; structure?: ContractStructure } {
  const market = contractValueFor(p.overall, p.position, scale);
  const want = playerPriorities(p);
  // an extension is negotiated a year early, so it is priced off what he is
  // worth now with a nod to what he'll be worth then — older players take a
  // discount, players still climbing want a premium
  // contracts.extension: young/veteran factors from the optimization pass.
  const ageFactor = p.age >= 31 ? 0.88 : p.age <= 25 ? 1.08 : 1;
  const baseSalary = round1(Math.max(scaledM(BASE_MIN_SALARY_M, { capScale: scale }), market * ageFactor));
  const years = Math.max(1, Math.min(5, want.expectation.years + 1));
  return { baseSalary, years, guaranteed: round1(baseSalary * years * 0.45) };
}

/**
 * Adds years to a deal at a newly negotiated rate.
 *
 * The extension replaces everything from next season on: this year's hit
 * stands (it's already been budgeted for), and the new term runs from there.
 * A player takes it if the offer is at least as good as what he'd expect on
 * the open market — `extensionAsk` is that number, and the screen shows it
 * before anyone commits.
 */
export function extendContract(
  state: LeagueState,
  p: Player,
  offer: { baseSalary: number; years: number; guaranteed: number; structure?: ContractStructure },
): ContractMoveResult {
  const c = p.contract;
  if (!c) return { ok: false, reason: "He isn't under contract." };
  // the terms may be whatever a client sent: real numbers, whole years one to five, a salary no bigger than the game's
  // biggest deal (or his own ask, which can sit a little above it for a young star), and a guarantee the deal can hold
  const { baseSalary: sal, years: yrs, guaranteed: gtd } = offer as { baseSalary: unknown; years: unknown; guaranteed: unknown };
  const scale = marketScale(state);
  const ceiling = Math.max(round1(MAX_CONTRACT_M * scale), extensionAsk(p, scale).baseSalary);
  const problem = termsProblem({ salary: sal, years: yrs, guaranteed: gtd }, ceiling);
  if (problem) return { ok: false, reason: yrs !== undefined && !isContractYears(yrs) ? "An extension adds one to five whole years." : problem };
  if (offer.structure !== undefined && !isStructure(offer.structure)) return { ok: false, reason: "Unknown contract structure." };

  const ask = extensionAsk(p, marketScale(state));
  const offered = offer.baseSalary * offer.years + offer.guaranteed;
  const wanted = ask.baseSalary * ask.years + ask.guaranteed;
  // contracts.extension.accept_fraction.
  if (offered < wanted * 0.96) {
    return {
      ok: false,
      reason: `He turned it down. ${p.name} is looking for about $${ask.baseSalary.toFixed(1)}M a year over ${ask.years} year${ask.years === 1 ? "" : "s"}.`,
    };
  }

  // Money already guaranteed is owed whatever the new deal says (`applyExtension` carries it), so the new deal has to be
  // big enough to hold it. Without this a short, cheap extension wiped out a guarantee a release would have charged.
  const owed = unpaidGuarantee(c);
  const holds = round1((c.cap_hit_by_year[0] ?? 0) + offer.baseSalary * offer.years);
  if (owed > holds + 0.05) {
    return { ok: false, reason: `He still has $${owed.toFixed(1)}M guaranteed, more than that deal would pay him. Offer more years or a bigger salary.` };
  }

  // a practice-squad player is held to his own club's cap (his code is "PS:<team>")
  const clubCode = practiceSquadTeam(p) ?? p.nfl_team;
  const team = state.teams[clubCode];
  if (team) {
    // the extension years have to fit under the cap in the first of them:
    // next year's commitments (every deal that runs past this one), with his
    // new salary in place of whatever he was due. This used to start from this
    // year's payroll, which in season sits a few million under the cap, so a
    // person could almost never extend a star while the CPU teams, budgeting
    // against next year as here (`planCoreResign`), always could.
    const structured = offer.structure && offer.years >= 2 ? offer.structure : undefined;
    const plan = planExtension(c, { ...offer, structure: structured }, minSalaryM(state));
    // (a tag already promised to someone else is next year's money too; his own is replaced by this deal)
    const capNextYear =
      nextYearCommitments(state, clubCode) + otherTenders(state, clubCode, p.id) - (c.years_remaining >= 2 ? (c.cap_hit_by_year[1] ?? 0) : 0) + (plan.hits[0] ?? offer.baseSalary);
    if (capNextYear > team.cap.total) {
      const over = round1(capNextYear - team.cap.total);
      return {
        ok: false,
        reason: `That deal puts next year's cap $${over.toFixed(1)}M over. Lower the salary, or clear room first.`,
      };
    }
    // a shape must fit in every season it spans, not just the first: pushing the bill to a year
    // the club cannot pay is not a way to sign him
    const future = commitmentsBySeason(state, clubCode);
    for (let t = 1; t < plan.hits.length; t++) {
      const later = (future[t + 1] ?? 0) - (c.years_remaining > t + 1 ? (c.cap_hit_by_year[t + 1] ?? 0) : 0) + (plan.hits[t] ?? 0);
      if (later > team.cap.total) {
        return { ok: false, reason: `That deal puts the cap $${round1(later - team.cap.total).toFixed(1)}M over in a later year. Lower the salary, or flatten the structure.` };
      }
    }
  }

  applyExtension(p, offer, minSalaryM(state));
  return { ok: true };
}

/** On this club's books: the active roster, or its practice squad (a squad player can be extended). */
const heldBy = (p: Player, teamCode: string): boolean => p.nfl_team === teamCode || practiceSquadTeam(p) === teamCode;

/** The guarantee still unpaid on a deal: never more than the deal has left to pay. */
function unpaidGuarantee(c: NonNullable<Player["contract"]>): number {
  const left = c.cap_hit_by_year.slice(0, Math.max(1, c.years_remaining)).reduce((a, b) => a + b, 0);
  return round1(Math.min(c.guaranteed ?? 0, left));
}

/** The tenders of this club's other tagged players: one-year deals that exist only once their contracts expire. */
function otherTenders(state: LeagueState, teamCode: string, exceptId: string): number {
  return Object.values(state.players).reduce(
    (n, x) =>
      x.id !== exceptId && x.nfl_team === teamCode && !x.retired && !x.free_agent && x.contract?.franchise_tag_season === state.season && (x.contract.years_remaining ?? 0) === 1
        ? n + (x.contract.franchise_tag_price ?? 0)
        : n,
    0,
  );
}

/** What a team owes in each season from this one: index 0 is this year. */
export function commitmentsBySeason(state: LeagueState, teamCode: string): number[] {
  const out: number[] = [];
  for (const x of Object.values(state.players)) {
    if (!heldBy(x, teamCode) || x.retired || x.free_agent || !x.contract) continue;
    for (let t = 0; t < x.contract.years_remaining; t++) out[t] = (out[t] ?? 0) + (x.contract.cap_hit_by_year[t] ?? 0);
  }
  // the dead money a release left owing lands in its years too (`deadLater`), not only next year's
  deadBySeason(state, teamCode).forEach((d, t) => {
    if (t > 0 && d > 0) out[t] = (out[t] ?? 0) + d;
  });
  return out;
}

/** What a team already owes next season: every contract that runs past this one. */
export function nextYearCommitments(state: LeagueState, teamCode: string): number {
  let n = 0;
  for (const x of Object.values(state.players)) {
    if (!heldBy(x, teamCode) || x.retired || x.free_agent || !x.contract) continue;
    if ((x.contract.years_remaining ?? 0) >= 2) n += x.contract.cap_hit_by_year[1] ?? 0;
  }
  // cap news from random events that lands when the league year turns (costs positive, relief negative)
  n += eventCapPendingFor(state, teamCode) + deadNextYearFor(state, teamCode);
  return Math.round(n * 10) / 10;
}

/** Rewrite a deal as extended — the part of `extendContract` after the checks. */
export function applyExtension(p: Player, offer: { baseSalary: number; years: number; guaranteed: number; structure?: ContractStructure }, minSalary = 0): void {
  const c = p.contract;
  if (!c) return;
  const thisYear = c.cap_hit_by_year[0] ?? 0;
  const old = scheduleOf(c);
  const structure = offer.structure && offer.years >= 2 ? offer.structure : undefined;
  // old restructure money and any unamortized bonus on the years being replaced are still owed
  const plan = planExtension(c, { ...offer, structure }, minSalary);
  // what was guaranteed before is still owed: a new deal can add to it, never lower it
  const stillOwed = unpaidGuarantee(c);
  c.years_remaining = 1 + offer.years;
  c.cap_hit_by_year = [thisYear, ...plan.hits];
  c.total_value = round1(c.cap_hit_by_year.reduce((a, b) => a + b, 0));
  c.guaranteed = round1(Math.max(offer.guaranteed, stillOwed));
  // (a restructured deal with no split gets one here: its carried money is no longer the same amount every year)
  if (plan.schedule || old || plan.carriedPerYear > 0) {
    // this year's split stands; the new years carry the schedule (or a flat base) plus what was rolled in
    // a legacy deal that was restructured already owes this year's share of that conversion: keep it when the split is created
    const yearZeroBonus = old ? old.bonus[0]! : Math.min(thisYear, round1(c.prorated_per_year ?? 0));
    const baseHits = plan.schedule ? plan.schedule.salary_by_year : Array.from({ length: offer.years }, () => round1(offer.baseSalary));
    const bonusHits = plan.hits.map((h, i) => round1(h - baseHits[i]!));
    c.guaranteed_by_year = [yearZeroBonus, ...bonusHits];
    c.salary_by_year = [round1(thisYear - yearZeroBonus), ...baseHits];
    c.structure = structure ?? "even";
    c.signing_bonus = round1(c.guaranteed_by_year.reduce((a, b) => a + b, 0));
    // what is still owed per year, once: the split above is the authority from here on
    c.prorated_per_year = plan.carriedPerYear;
  } else {
    dropSchedule(c);
  }
  // paid: a new deal ends a holdout, and replaces any tag or option
  delete p.holdout;
  delete c.franchise_tag_season;
  delete c.franchise_tag_price;
  c.option_exercised = true;
}

// ---- the franchise tag and the fifth-year option ---------------------------

const capHit = (p: Player): number => p.contract?.cap_hit_by_year[0] ?? 0;

/**
 * What a tag costs: the average of the five biggest cap hits at his position
 * — the real tender's formula — and never less than 120% of what he makes
 * now, which is what makes a second and third tag expensive.
 */
export function franchiseTagPrice(state: LeagueState, p: Player): number {
  const top = Object.values(state.players)
    .filter((x) => x.position === p.position && x.contract && !x.retired && !x.free_agent)
    .map(capHit)
    .sort((a, b) => b - a)
    .slice(0, 5);
  const avg = top.length ? top.reduce((a, b) => a + b, 0) / top.length : contractValueFor(p.overall, p.position, marketScale(state));
  return round1(Math.max(avg, capHit(p) * 1.2, minSalaryM(state)));
}

/**
 * The fifth-year option's price, tiered as the real one is: a star (the
 * multiple-Pro-Bowl tier) costs the tag; a very good player the average of
 * the 3rd-20th biggest cap hits at his position; anyone else the 3rd-25th.
 * A flat fraction of the tag priced a backup quarterback's option at $48M.
 */
export function fifthYearPrice(state: LeagueState, p: Player): number {
  if (p.overall >= 90) return franchiseTagPrice(state, p);
  const hits = Object.values(state.players)
    .filter((x) => x.position === p.position && x.contract && !x.retired && !x.free_agent)
    .map(capHit)
    .sort((a, b) => b - a);
  // the real ranks are out of 32 teams; a smaller league scales them down
  const scale = Math.min(1, Object.keys(state.teams).length / 32);
  const lo = Math.max(0, Math.round(2 * scale));
  const hi = Math.max(lo + 1, Math.round((p.overall >= 84 ? 20 : 25) * scale));
  const band = hits.slice(lo, hi);
  const avg = band.length ? band.reduce((a, b) => a + b, 0) / band.length : contractValueFor(p.overall, p.position, marketScale(state));
  return round1(Math.max(avg, capHit(p) * 1.1, minSalaryM(state)));
}

/**
 * Next year's cap with this player's deal replaced by `price`: the same baseline `extendContract` uses.
 *
 * Next year's commitments are every deal that runs past this one (`nextYearCommitments`: it adds the dead money a
 * release already deferred into next year and the event cap news that lands then), plus the tender of any other
 * player already tagged this season (a tag is a one-year deal that exists only once the contract expires), plus
 * `price`. A tag or an option applies in the player's LAST year, so he has no next-year hit in the commitments to
 * take out; if he somehow did, it is replaced. This used to start from THIS year's payroll (`cap.used`), which holds
 * the contracts that are about to expire (including his own, so his old deal and his tender were both counted) and
 * this year's non-recurring dead money, and misses the deferred dead money that does land next year.
 */
function fitsNextYear(state: LeagueState, p: Player, price: number): ContractMoveResult {
  const team = state.teams[p.nfl_team];
  const c = p.contract;
  if (!team || !c) return { ok: true };
  const otherTags = otherTenders(state, p.nfl_team, p.id);
  const capNextYear = nextYearCommitments(state, p.nfl_team) - (c.years_remaining >= 2 ? (c.cap_hit_by_year[1] ?? 0) : 0) + otherTags + price;
  if (capNextYear > team.cap.total + 1e-6) {
    return {
      ok: false,
      reason: `That puts next year's cap $${round1(capNextYear - team.cap.total).toFixed(1)}M over. Clear room first.`,
    };
  }
  return { ok: true };
}

/**
 * Can this player be tagged, and for how much.
 *
 * In his final contract year, one player a team a season. The tag keeps him
 * off the market for one more year at the tender; it is how a team keeps a
 * star it can't agree terms with, and why it is dear.
 */
export function previewFranchiseTag(state: LeagueState, p: Player): ContractMoveResult & { price?: number } {
  const c = p.contract;
  if (!c || p.free_agent || p.retired) return { ok: false, reason: "He isn't under contract." };
  if (c.years_remaining !== 1) return { ok: false, reason: "Only a player in the last year of his deal can be tagged." };
  if (c.franchise_tag_season === state.season) return { ok: false, reason: "He's already tagged for next season." };
  const taken = Object.values(state.players).find(
    (x) => x.nfl_team === p.nfl_team && x.id !== p.id && x.contract?.franchise_tag_season === state.season,
  );
  if (taken) return { ok: false, reason: `One tag a season, and ${taken.name} already has it.` };
  const price = franchiseTagPrice(state, p);
  const fits = fitsNextYear(state, p, price);
  return fits.ok ? { ok: true, price } : { ...fits, price };
}

export function franchiseTag(state: LeagueState, p: Player): ContractMoveResult {
  const check = previewFranchiseTag(state, p);
  if (!check.ok) return check;
  const c = p.contract!;
  c.franchise_tag_season = state.season;
  c.franchise_tag_price = check.price!;
  return { ok: true };
}

/**
 * Turns a tag into next year's deal as the contract runs out. Called from
 * `expireContracts` for a deal that just reached zero years.
 */
export function applyTagIfAny(p: Player, season: number): boolean {
  const c = p.contract;
  if (!c || c.franchise_tag_season !== season || !c.franchise_tag_price) return false;
  const price = c.franchise_tag_price;
  p.contract = {
    team_id: c.team_id,
    years_remaining: 1,
    total_value: price,
    guaranteed: price,
    cap_hit_by_year: [price],
    signing_bonus: 0,
    tag_count: (c.tag_count ?? 0) + 1,
  };
  return true;
}

/** A first-rounder in the last year of his rookie deal, option not yet used. */
export function fifthYearEligible(p: Player): boolean {
  const c = p.contract;
  if (!c || p.free_agent || p.retired || c.option_exercised) return false;
  if (p.draft_info?.round !== 1) return false;
  return c.years_remaining === 1 && (c.rookie_deal === true || p.years_pro <= 3);
}

export function previewFifthYearOption(state: LeagueState, p: Player): ContractMoveResult & { price?: number } {
  if (!fifthYearEligible(p)) {
    return { ok: false, reason: "Only a first-round pick in the last year of his rookie deal has a fifth-year option." };
  }
  const price = fifthYearPrice(state, p);
  const fits = fitsNextYear(state, p, price);
  return fits.ok ? { ok: true, price } : { ...fits, price };
}

/** Pick up the option: one more year, fully guaranteed, at the tender. */
export function exerciseFifthYearOption(state: LeagueState, p: Player): ContractMoveResult {
  const check = previewFifthYearOption(state, p);
  if (!check.ok) return check;
  const c = p.contract!;
  const price = check.price!;
  c.years_remaining += 1;
  dropSchedule(c); // the option rewrites the hits wholesale
  c.cap_hit_by_year = [...c.cap_hit_by_year.slice(0, 1), price];
  c.total_value = round1(c.total_value + price);
  c.guaranteed = round1(c.guaranteed + price);
  c.option_exercised = true;
  return { ok: true };
}

// ---- holdouts ----------------------------------------------------------------

function hashStr(s: string): number {
  let h = 0x811c9dc5;
  for (let k = 0; k < s.length; k++) {
    h ^= s.charCodeAt(k);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Is he badly enough underpaid to stay away from camp?
 *
 * A star (good enough, young enough, with his market worth nearly double
 * what he makes), and not every one of them: about two in five actually do
 * it, the rest grumble and report. Seeded on player and season, so it is the
 * same answer on every client and every reload.
 */
export function wouldHoldOut(p: Player, season: number, scale = 1): boolean {
  const c = p.contract;
  if (!c || p.free_agent || p.retired || c.years_remaining < 1) return false;
  if (p.overall < 86 || p.age > 30) return false;
  if (c.tag_count) return false; // a tagged player has been paid the tender
  const market = contractValueFor(p.overall, p.position, scale);
  if (market < 2.2 * Math.max(1, capHit(p))) return false;
  return hashStr(`${p.id}|holdout|${season}`) % 100 < 25;
}

/**
 * Camp opens: the underpaid stars decide whether to show up.
 *
 * A CPU front office pays him (the extension he asks for, if it fits); a
 * human GM has a decision to make, and until they make it he sits, every
 * preseason and regular-season game, until he is extended or traded, or
 * reports at the trade deadline, as real holdouts do so the season still
 * counts toward free agency. Returns the holdouts, for the news feed.
 */
export function startHoldouts(state: LeagueState, humanTeams: Set<string>): Player[] {
  const out: Player[] = [];
  const teamsWithOne = new Set<string>();
  // what each CPU team has already promised for next year, so two
  // extensions can't each fit the cap alone and break it together
  const committed = new Map<string, number>();
  const nextYear = (team: string): number => {
    let v = committed.get(team);
    if (v === undefined) {
      v = Object.values(state.players)
        .filter((x) => x.nfl_team === team && !x.retired && (x.contract?.years_remaining ?? 0) >= 2)
        .reduce((n, x) => n + (x.contract!.cap_hit_by_year[1] ?? 0), eventCapPendingFor(state, team) + deadNextYearFor(state, team));
      committed.set(team, v);
    }
    return v;
  };
  const candidates = Object.values(state.players)
    .filter((p) => !p.holdout && wouldHoldOut(p, state.season, marketScale(state)))
    .sort((a, b) => b.overall - a.overall);
  for (const p of candidates) {
    // one a team: a locker room with two stars staying away is a story, not a rule
    if (teamsWithOne.has(p.nfl_team)) continue;
    if (!humanTeams.has(p.nfl_team)) {
      // a CPU front office pays him if the budget allows; if it doesn't, he
      // reports unhappy rather than costing a CPU team its star for half a season
      const ask = extensionAsk(p, marketScale(state));
      const team = state.teams[p.nfl_team];
      const budget = (team?.cap.total ?? 0) - 12 * marketScale(state);
      if (team && nextYear(p.nfl_team) - (p.contract?.cap_hit_by_year[1] ?? 0) + ask.baseSalary <= budget) {
        if (extendContract(state, p, ask).ok) {
          committed.set(p.nfl_team, nextYear(p.nfl_team) + ask.baseSalary);
          teamsWithOne.add(p.nfl_team);
        }
      }
      continue;
    }
    p.holdout = p.nfl_team;
    teamsWithOne.add(p.nfl_team);
    out.push(p);
  }
  return out;
}

/** The trade deadline, or the season's end: every holdout reports. */
export function endHoldouts(state: LeagueState): Player[] {
  const back = Object.values(state.players).filter((p) => p.holdout);
  for (const p of back) delete p.holdout;
  return back;
}
