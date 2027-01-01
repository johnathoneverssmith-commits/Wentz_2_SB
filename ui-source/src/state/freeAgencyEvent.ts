import { clearSkips, isSkipping } from "./skips.ts";
import { type ContractStructure, MIN_STRUCTURE_YEARS, isStructure } from "./contractStructure.ts";
import { chooseStructure } from "./cpuContracts.ts";
import type { LeagueState, Player } from "@/domain";

import { unitGainer } from "./unitValue.ts";
import { MAX_CONTRACT_M } from "@/sim/MockSimulationService";
import { termsProblem } from "./contractTerms.ts";
import { contractTermsFor, humanFaRounds, isAiTeam, offerToContract, readTeamTimeline } from "./rules";
import { capUsedOf } from "./seed.ts";
import { marketScale, minSalaryM } from "./capEconomy.ts";
import { cpuOfferYears } from "./cpuContracts.ts";
import { commitmentsOf } from "./contractValue.ts";
import { marketOfStage, outlookFor, outlookRating, signingBar, signingValue, youthPreference, type FaMarket, type FaOutlook } from "./faValue.ts";
import { ROSTER_SIZE } from "@/sim/roster-template.ts";
import { bestOfferFor, expectedSalary, type Offer, rosterRatings, type RosterRatings } from "./freeAgencyValues";
import { deterministicNoiseUnit, shortlistByBaseScore } from "./aiDifficulty.ts";
import { difficultyFor, strategyOf } from "./aiGms.ts";
import { strategyAgeBonus, strategyEliteBonus, strategyPositionBonus } from "./aiStrategy.ts";

/**
 * Turn-based free agency: five rounds, one offer or pass per team per round.
 *
 * The shape is the fantasy draft's, deliberately, because GMs already know how
 * to read it. What differs is that nothing resolves until a round ends: offers
 * accumulate all round, every team acts knowing what has been bid so far, and
 * the signings all happen at once when the last team has acted.
 *
 * The order is the reverse of a draft's and that is on purpose. The best
 * roster offers first and the worst offers last, so a weak team acts with the
 * most information — it can see every offer already on the table and decide
 * what it takes to beat them. It is a real advantage, and it is the one the
 * spec asks for.
 *
 * Offers are binding and cumulative. A team can come back for the same player
 * in a later round with more money, but it cannot take back what it already
 * offered, and every outstanding offer stays live until he signs. That makes
 * an early bid a genuine commitment rather than an opening position.
 */

export const FREE_AGENCY_ROUNDS = 5;

export interface FreeAgencyEventState {
  /**
   * Which market this is. Recorded when the event opens, because the CPU teams ahead of the first human take
   * their turns while the league is still entering the stage (`s.stage` is not yet the market's). Absent in a
   * save from before it was recorded: the stage is read instead.
   */
  market?: FaMarket;
  /**
   * Each team's competitive window, -1 (rebuilding) to +1 (contending), read once when the market opens and kept
   * for the whole event (the rosters keep changing, the window a team set out with does not). Absent in a save
   * from before it was recorded: those teams read ratings as they are.
   */
  timeline?: Record<string, number>;
  round: number;
  /** Team codes, fixed for the whole event: best roster first. */
  order: string[];
  /** Index into `order` for the team whose turn it is. */
  turnIndex: number;
  /** Every offer ever made, by player id. Nothing is ever removed. */
  offers: Record<string, Offer[]>;
  /** Completed signings, in the order they happened. */
  signed: {
    playerId: string;
    teamCode: string;
    salary: number;
    years: number;
    round: number;
  }[];
  /** Teams that have acted this round, so a turn cannot be taken twice. */
  actedThisRound: string[];
  /** True once the event is over and the summary should open. */
  complete: boolean;
}

/** Order for the whole event: strongest roster first. */
export function freeAgencyOrder(s: LeagueState): string[] {
  return Object.keys(s.teams).sort(
    (a, b) => (s.teams[b]?.ratings.overall ?? 0) - (s.teams[a]?.ratings.overall ?? 0),
  );
}

/** Everyone who can still be signed. */
export function unsignedPool(s: LeagueState): Player[] {
  const signed = new Set((s.freeAgencyEvent?.signed ?? []).map((x) => x.playerId));
  return Object.values(s.players).filter(
    (p) => p.free_agent && !p.retired && !signed.has(p.id),
  );
}

export function beginFreeAgencyEvent(s: LeagueState, market: FaMarket = marketOfStage(s.stage)): void {
  if (s.freeAgencyEvent) return;
  // "Skip free agency" is a choice about this market, not every market after
  // it: carried into the next one it passed a GM's turns before they had
  // seen the board, and left year two's market over before it began
  clearSkips(s, "freeAgency");
  s.freeAgencyEvent = {
    market,
    timeline: Object.fromEntries(readTeamTimeline(s)),
    round: 1,
    order: freeAgencyOrder(s),
    turnIndex: 0,
    offers: {},
    signed: [],
    actedThisRound: [],
    complete: false,
  };
}

/** Whose turn it is, or undefined when the round is between resolutions. */
export function onTheClock(s: LeagueState): string | undefined {
  const e = s.freeAgencyEvent;
  if (!e || e.complete) return undefined;
  return e.order[e.turnIndex];
}

/**
 * Names the turn a move was made for (stage, season, round, seat in the order). A request that carries it is applied
 * only while that turn is still the one on the clock, so a retry after a lost reply cannot spend the next round's turn.
 */
export function freeAgencyTurnToken(s: LeagueState): string {
  const e = s.freeAgencyEvent;
  return e ? `fa${s.stage}.${s.season}.${e.round}.${e.turnIndex}` : "";
}

/** The leading offer for a player right now, for the board to show. */
export function leadingOffer(s: LeagueState, playerId: string, index?: RosterRatings): Offer | null {
  const e = s.freeAgencyEvent;
  const p = s.players[playerId];
  if (!e || !p) return null;
  return bestOfferFor(s, p, e.offers[playerId] ?? [], index);
}

export interface OfferCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Whether this team may make this offer now.
 *
 * Deliberately permissive about money and roster size — the spec suspends the
 * cap and the roster maximum for the duration of bidding, and puts them back
 * at reconciliation. Bidding against a constraint you will resolve later is
 * the point: a team can win a player it cannot yet afford and then work out
 * how to fit him.
 */
export function checkOffer(
  s: LeagueState,
  teamCode: string,
  playerId: string,
  salary: number,
  years: number,
): OfferCheck {
  const e = s.freeAgencyEvent;
  if (!e || e.complete) return { ok: false, reason: "Free agency isn't running." };
  if (onTheClock(s) !== teamCode) return { ok: false, reason: "It isn't your turn." };
  const p = s.players[playerId];
  if (!p) return { ok: false, reason: "No such player." };
  if (!p.free_agent || p.retired) return { ok: false, reason: "He isn't a free agent." };
  if (e.signed.some((x) => x.playerId === playerId)) {
    return { ok: false, reason: "He's already signed." };
  }
  // the figures may be whatever a client sent: real numbers only, and a salary that is still money once rounded to a tenth
  const maxDeal = Math.round(MAX_CONTRACT_M * marketScale(s) * 10) / 10;
  const problem = termsProblem({ salary, years }, maxDeal);
  if (problem) return { ok: false, reason: problem };
  if (Math.round(salary * 10) / 10 <= 0) return { ok: false, reason: "Enter a salary." };
  return { ok: true };
}

/** Record an offer and end the team's turn. */
export function applyOffer(
  s: LeagueState,
  teamCode: string,
  playerId: string,
  salary: number,
  years: number,
  structure?: ContractStructure,
): void {
  const e = s.freeAgencyEvent;
  if (!e) return;
  const list = (e.offers[playerId] ??= []);
  list.push({
    teamCode,
    salary: Math.round(salary * 10) / 10,
    years,
    round: e.round,
    sequence: list.length,
    // a one-year deal has nothing to shape; an unrecognised value is no structure rather than a bad deal
    ...(structure && isStructure(structure) && years >= MIN_STRUCTURE_YEARS ? { structure } : {}),
  });
  endTurn(s, teamCode);
}

/** Take the turn without offering. */
export function applyPass(s: LeagueState, teamCode: string): void {
  endTurn(s, teamCode);
}

function endTurn(s: LeagueState, teamCode: string): void {
  const e = s.freeAgencyEvent;
  if (!e) return;
  if (!e.actedThisRound.includes(teamCode)) e.actedThisRound.push(teamCode);
  e.turnIndex += 1;
  if (e.turnIndex >= e.order.length) resolveRound(s);
}

/**
 * Settle the round: every player with an eligible offer signs at once.
 *
 * All at once rather than as the offers arrive, because a player who signed
 * the moment somebody cleared his asking price would never hear the better
 * offer coming two turns later. Waiting until the round ends is what makes it
 * worth bidding late.
 *
 * Offers for players who did not sign are kept. They stay live into the next
 * round, so a team that bid early and lost is still in the running without
 * having to bid again.
 */
export function resolveRound(s: LeagueState): void {
  const e = s.freeAgencyEvent;
  if (!e) return;

  // every player chooses against the rosters the round started with — the
  // signings below land all at once, so none of them sways another
  const index = rosterRatings(s);
  const signedIds = new Set(e.signed.map((x) => x.playerId));
  for (const [playerId, offers] of Object.entries(e.offers)) {
    if (signedIds.has(playerId)) continue;
    const p = s.players[playerId];
    if (!p || !p.free_agent || p.retired) continue;
    const win = bestOfferFor(s, p, offers, index);
    if (!win) continue;

    p.free_agent = false;
    p.nfl_team = win.teamCode;
    // the same builder the rest of the app signs with, so a free-agency
    // contract is indistinguishable from any other once it exists
    p.contract = offerToContract({
      teamCode: win.teamCode,
      baseSalary: win.salary,
      years: win.years,
      signingBonus: 0,
      guaranteed: 0,
      ...(win.structure ? { structure: win.structure } : {}),
    }, minSalaryM(s));

    e.signed.push({
      playerId,
      teamCode: win.teamCode,
      salary: win.salary,
      years: win.years,
      round: e.round,
    });
  }

  // the signings are on the books now, not when the market closes: the board shows `cap.used` as the room left to bid
  for (const [code, team] of Object.entries(s.teams)) team.cap.used = capUsedOf(s, code);

  e.actedThisRound = [];
  e.turnIndex = 0;

  // The pool emptying is a real ending, not just the round limit — with
  // nobody left to sign there is nothing for a sixth turn to do.
  if (e.round >= FREE_AGENCY_ROUNDS || unsignedPool(s).length === 0) {
    e.complete = true;
    return;
  }
  e.round += 1;
}

/**
 * What a CPU team does on its turn.
 *
 * Simple and deterministic: find the best player it can plausibly win at a
 * position it is thin at, and offer slightly over the asking price. It does
 * not chase a player another team has already bid far more for, which keeps
 * the AI from burning every round on the same name.
 */
export type FaMove = { kind: "pass" } | { kind: "offer"; playerId: string; salary: number; years: number; structure?: ContractStructure };

/** The least a roster spot costs to fill ($M). */

/**
 * How far a GM's identity (position, age and star preferences, in rating points) moves a CPU team's choice of
 * signing: half the points, as before. Measured on mature markets it changes a few teams in thirty-two
 * (the same as the old rule did) between signings that are close, and never makes a signing worth bidding
 * on that is not (the bar in `chooseFaMove` is applied to the signing's own worth).
 */
const STRATEGY_SCALE = 0.5;

/**
 * Cap room a CPU team leaves unspent when it bids (on top of `offerRoomFor`), $M. After the market the roster fill cuts any team that is over
 * what it can carry (its cap less the minimum deals for empty spots) down to that limit *less* a working-room
 * cushion, so a team that spends to the last dollar and lands $1M over sheds well over $16M of paid depth, with the
 * dead money that costs. Measured on mature leagues, spending to the line cost 50% more dead money than the market
 * before it priced signings by slot; keeping $2M back removes that cliff and costs no lineup (larger cushions only
 * cost signings).
 */
const OFFER_CUSHION_M = 2;

/**
 * What a CPU team can still afford to offer, $M: its cap room on the books (dead money included), less what
 * its live offers would cost if they all won, less the minimum deals the roster spots that would still be empty
 * will be filled with. That reserve leaves out the spot the offer being made would fill and the spots its live
 * offers would fill (their salaries are already counted), so a team one player short can spend all of its room.
 *
 * The market suspends the cap, and a CPU team that ignores it signs itself into a roster it can only fix by
 * cutting, which now costs it the dead money a GM's release costs. A GM's own offers are theirs to make.
 */
export function offerRoomFor(s: LeagueState, teamCode: string): number {
  const e = s.freeAgencyEvent;
  const team = s.teams[teamCode];
  if (!e || !team) return Infinity;
  const signed = new Set(e.signed.map((x) => x.playerId));
  let committed = 0;
  let liveOffers = 0;
  for (const [playerId, offers] of Object.entries(e.offers)) {
    if (signed.has(playerId)) continue;
    const mine = offers.filter((o) => o.teamCode === teamCode);
    if (mine.length > 0) {
      committed += Math.max(...mine.map((o) => o.salary));
      liveOffers++;
    }
  }
  let rostered = 0;
  for (const p of Object.values(s.players)) if (!p.retired && !p.free_agent && p.nfl_team === teamCode) rostered++;
  const stillEmpty = Math.max(0, ROSTER_SIZE - rostered - liveOffers - 1);
  return team.cap.total - capUsedOf(s, teamCode) - committed - stillEmpty * minSalaryM(s);
}

/** The furthest over the cap a person's staff will ever take them with a signing, $M. */
export const STAFF_MAX_OVER_M = 5;

/** Cap room on the books, less what the team's live offers would cost if they all won, $M. */
function capRoomNow(s: LeagueState, teamCode: string): number {
  const team = s.teams[teamCode];
  const e = s.freeAgencyEvent;
  if (!team || !e) return Infinity;
  const signed = new Set(e.signed.map((x) => x.playerId));
  let committed = 0;
  for (const [playerId, offers] of Object.entries(e.offers)) {
    if (signed.has(playerId)) continue;
    const mine = offers.filter((o) => o.teamCode === teamCode);
    if (mine.length > 0) committed += Math.max(...mine.map((o) => o.salary));
  }
  return team.cap.total - capUsedOf(s, teamCode) - committed;
}

export type StaffFaOption = Extract<FaMove, { kind: "offer" }> & {
  /** why him */
  why: string;
  /** what it does to the cap, and by how much it goes over when it does */
  cap: string;
};

/** Up to three offers a person's staff would put to them, best first, none more than $5M over the cap. */
export function staffFaOptions(s: LeagueState, teamCode: string, count = 3): StaffFaOption[] {
  const out: StaffFaOption[] = [];
  const exclude = new Set<string>();
  const money = (n: number): string => `$${n.toFixed(1)}M`;
  for (let i = 0; i < count * 4 && out.length < count; i++) {
    const clear = chooseFaMove(s, teamCode, undefined, { exclude, anyWorth: false });
    const move = clear.kind === "offer" ? clear : chooseFaMove(s, teamCode, undefined, { exclude, anyWorth: true });
    if (move.kind === "pass") break;
    exclude.add(move.playerId);
    const p = s.players[move.playerId]!;
    const here = Object.values(s.players)
      .filter((x) => x.nfl_team === teamCode && !x.retired && !x.free_agent && x.position === p.position)
      .map((x) => x.overall)
      .sort((a, b) => b - a);
    const fit =
      here.length === 0
        ? `You have nobody at ${p.position}.`
        : p.overall > here[0]!
          ? `Better than your best ${p.position} (${here[0]}).`
          : `Depth at ${p.position}: your best is ${here[0]}.`;
    const age = p.age <= 25 ? `Young (${p.age}), room to grow.` : p.age >= 30 ? `Veteran (${p.age}); help now, not later.` : `In his prime (${p.age}).`;
    const ask = expectedSalary(p, marketScale(s));
    const price = move.salary > ask + 0.05 ? `Beats a rival offer, above his ${money(ask)} ask.` : `At his ${money(ask)} asking price.`;
    const left = capRoomNow(s, teamCode) - move.salary;
    const cap = left >= 0 ? `Leaves ${money(left)} of cap room.` : `Exceeds the cap limit by ${money(-left)}.`;
    out.push({ ...move, why: `${fit} ${age} ${price}${clear.kind === "offer" ? "" : " A smaller upgrade."}`, cap });
  }
  return out;
}

/** A CPU team's turn: choose, then do it. */
export function cpuTurn(s: LeagueState, teamCode: string, index?: RoundIndex): void {
  const m = chooseFaMove(s, teamCode, index);
  if (m.kind === "offer") applyOffer(s, teamCode, m.playerId, m.salary, m.years, m.structure);
  else applyPass(s, teamCode);
}

/**
 * What a team's front office would do with its turn, without doing it. The
 * CPU teams play it, and so does a person's staff when they ask it to take
 * their turn (`staffFaMove`): the same evaluator, led by the GM's identity and
 * skill.
 */
export function chooseFaMove(
  s: LeagueState,
  teamCode: string,
  index?: RoundIndex,
  /** for listing alternatives (`staffFaOptions`): players already listed, and whether a small upgrade will do */
  alternatives?: { exclude: ReadonlySet<string>; anyWorth: boolean },
): FaMove {
  const PASS: FaMove = { kind: "pass" };
  const e = s.freeAgencyEvent;
  if (!e) return PASS;

  // `runCpuTurns` hands these down so a sweep costs one pass over the players
  // rather than two per team; a lone call still works on its own.
  const idx = index ?? indexRound(s);
  const pool = idx.pool;
  if (pool.length === 0) return PASS;

  // What this team already holds at each position (a map lookup rather than a roster re-scan, because
  // `shortlistByBaseScore` below asks once per player in the pool: the same mistake `bestAvailable` in
  // rules.ts documents hitting inside the draft's sort comparator), and the players it has bid on and not
  // yet signed, who fill a slot as far as its next bid is concerned.
  const lists = idx.ratingsByTeam.get(teamCode);
  const signedIds = new Set(e.signed.map((x) => x.playerId));
  const bidOn: Player[] = [];
  for (const [playerId, offers] of Object.entries(e.offers)) {
    if (signedIds.has(playerId) || !offers.some((o) => o.teamCode === teamCode)) continue;
    const bidPlayer = s.players[playerId];
    if (bidPlayer) bidOn.push(bidPlayer);
  }
  // How the team reads the market: the window it had when the market opened (fixed for the event) over the
  // GM's reading of its own situation. The roster it compares a free agent with is the live one, with each
  // player's rating moved by his age over the same horizon.
  const difficulty = difficultyFor(s, teamCode);
  const outlook: FaOutlook | null = outlookFor(e.timeline ? (e.timeline[teamCode] ?? 0) : undefined, difficulty.longTermWeight);
  const heldByPos = new Map<string, number[]>();
  if (outlook) {
    for (const r of idx.rosterByTeam.get(teamCode) ?? []) {
      const l = heldByPos.get(r.position);
      const v = outlookRating(r, outlook);
      if (l) l.push(v);
      else heldByPos.set(r.position, [v]);
    }
  }
  /** every rating the team holds at his position, signed or bid on, leaving out the man being priced */
  const carriedFor = (p: Player): number[] => {
    const held = (outlook ? heldByPos.get(p.position) : lists?.get(p.position)) ?? [];
    const others = bidOn.filter((o) => o.id !== p.id && o.position === p.position);
    return others.length > 0 ? [...held, ...others.map((o) => outlookRating(o, outlook))] : held;
  };
  /** what signing him adds to the lineup, priced by what a point at his position is worth (`faValue.ts`) */
  const valueOf = (p: Player): number => signingValue(outlookRating(p, outlook), p.position, carriedFor(p));
  /** the length of deal a front office would offer him: the same call prices his youth preference and makes the offer */
  const yearsFor = (p: Player, salary: number): number =>
    cpuOfferYears(
      s,
      teamCode,
      p,
      salary,
      contractTermsFor(p, salary, [0.5, 0.5, 0.5], deterministicNoiseUnit(teamCode, s.season, "fa_years", p.id)).years,
      difficulty.longTermWeight,
      { commitments: idx.commitments.get(teamCode), horizon: outlook?.horizon },
    );

  // AI Difficulty (§13.1): search only the top `candidateDepth` plausible
  // targets by raw gain — Expert (Infinity) considers every legal target,
  // exactly the prior behavior.
  const strategy = strategyOf(s, teamCode);
  const shortlist = shortlistByBaseScore(pool, valueOf, difficulty.candidateDepth);
  // a CPU team bids only what its cap room covers (a person's staff plays the same evaluator, without this)
  const priceScale = marketScale(s);
  const room = isAiTeam(s, teamCode) ? offerRoomFor(s, teamCode) - OFFER_CUSHION_M * priceScale : capRoomNow(s, teamCode) + STAFF_MAX_OVER_M;

  // Free Agency + Contracts optimization pass (free_agency.five_round_cpu):
  // chase a bid war less far, rebid less aggressively, and require a real
  // upgrade rather than any positive gain at all. §13.2: the 1.4x rational
  // chase ceiling is the same league rule at every difficulty; a lower
  // difficulty may just give up on a bid war earlier within it, by a
  // deterministic amount keyed to the decision itself.
  const RATIONAL_CHASE_CEILING = 1.4;
  // Master only: a signing is worth what it adds to the team's units, not
  // just how much better he is than the best man already there
  const units =
    difficulty.unitAwareness > 0 ? unitGainer((pos) => lists?.get(pos) ?? []) : null;
  // the market the event was opened for; a save that predates the field falls back to the stage
  const bar = signingBar(e.market ?? marketOfStage(s.stage));
  let target: Player | null = null;
  let bestGain = -Infinity;
  for (const p of alternatives ? pool : shortlist) {
    if (alternatives?.exclude.has(p.id)) continue;
    const lead = leadingOffer(s, p.id, idx.ratingsByTeam);
    const ask = expectedSalary(p, priceScale);
    const ceilingUnit = (deterministicNoiseUnit(teamCode, s.season, "fa_chase_ceiling", p.id) + 1) / 2; // [0,1]
    const ceilingMultiplier = difficulty.chaseCeilingFloor + (1 - difficulty.chaseCeilingFloor) * ceilingUnit;
    // somebody else has already blown past this difficulty's effective chase ceiling: leave it
    if (lead && lead.salary > ask * RATIONAL_CHASE_CEILING * ceilingMultiplier) continue;
    // what it would take to hold him, against what the team can pay
    if (Math.min(MAX_CONTRACT_M * priceScale, Math.max(ask, (lead?.salary ?? 0) * 1.04)) > room) continue;
    // §13.1: bounded valuation noise on the target-ranking score, same as draft/coaching.
    const noise =
      difficulty.evaluationNoise === 0 ? 0 : deterministicNoiseUnit(teamCode, s.season, "fa_target", p.id) * difficulty.evaluationNoise;
    // what he is worth to the lineup, with Master's reading of the team's units where it has one
    const worth = valueOf(p) + (units ? difficulty.unitAwareness * units(p.position, p.overall) : 0);
    // not worth bidding on, whatever the GM's taste or the day's noise says (they choose among signings that are)
    if (worth < bar && !alternatives?.anyWorth) continue;
    const gain =
      worth + noise +
      // the GM's identity: a bounded preference among similar signings, never a reason to take a clearly worse one
      STRATEGY_SCALE * (strategyPositionBonus(strategy, p.position as never) + strategyAgeBonus(strategy, p.age) + strategyEliteBonus(strategy, p.overall)) +
      // a rebuilding team leans to the young, except that a veteran on a one-year deal is not a commitment (like the identity, a preference
      // between signings that are worth making, not a reason to make one)
      (outlook && outlook.rebuild > 0 ? youthPreference(p, outlook, yearsFor(p, ask) === 1) : 0);
    if (gain > bestGain) {
      bestGain = gain;
      target = p;
    }
  }

  if (!target) return PASS;

  const lead = leadingOffer(s, target.id, idx.ratingsByTeam);
  // §13.3: a rebid over an existing offer can be deterministically missed
  // even though the target is still rational; a fresh, uncontested offer
  // never is (there is no "rebid" to miss).
  if (lead && difficulty.missedRebidRate > 0) {
    const missUnit = (deterministicNoiseUnit(teamCode, s.season, "fa_rebid", target.id) + 1) / 2; // [0,1)
    if (missUnit < difficulty.missedRebidRate) return PASS;
  }

  const ask = expectedSalary(target, priceScale);
  // a bidding war tops out at the league's max deal (a CPU outbid its way
  // to $86M a year for one player)
  const salary = Math.min(Math.round(MAX_CONTRACT_M * priceScale * 10) / 10, Math.round(Math.max(ask, (lead?.salary ?? 0) * 1.04) * 10) / 10);
  if (lead && salary <= lead.salary) return PASS;
  // how long a deal a front office offers follows who he is, not just his age: a young starter gets years, a young
  // reserve or a veteran past his decline gets few, and each club reads the same player a little differently
  const years = yearsFor(target, salary);
  const structure = chooseStructure(s, teamCode, target, salary, years);
  return { kind: "offer", playerId: target.id, salary, years, ...(structure ? { structure } : {}) };
}

/**
 * Everything a CPU turn needs that does not change while a round is running.
 *
 * Nothing signs mid-round — `resolveRound` is the only thing that moves a
 * player onto a roster — so the unsigned pool and every team's best-by-
 * position are fixed for the whole round. Computing them per turn meant two
 * full passes over ~2,000 players for each of ~30 CPU teams between one
 * human turn and the next, and single-player runs all of that inside an
 * immer producer where every read is a proxy trap. One click cost well over
 * a second of frozen tab.
 */
interface RoundIndex {
  round: number;
  pool: Player[];
  /** every rostered player's position, rating and age by team, for the age-adjusted outlook */
  rosterByTeam: Map<string, { position: Player["position"]; overall: number; age: number }[]>;
  bestByTeam: Map<string, Map<string, number>>;
  /** every rostered rating by team and position, for the Master AI's unit model */
  ratingsByTeam: Map<string, Map<string, number[]>>;
  /** what each team owes by season from this one, for the contract evaluator (`contractValue.ts`) */
  commitments: Map<string, number[]>;
}

/**
 * How many times the round index has been rebuilt this process.
 *
 * Rebuilding is the expensive thing here — it walks every player in the
 * league — and the bug this guards against was rebuilding it once per *team*
 * rather than once per *round*, which took a single free-agency turn from
 * 189ms to 1325ms and froze the tab. That used to be pinned with a wall-clock
 * budget, which is not a safe assertion inside a parallel test runner: the
 * same turn measured 525ms, 725ms and 795ms across runs on a busy machine and
 * failed a suite that had nothing wrong with it. Counting the rebuilds
 * measures the actual invariant and does not care how loaded the box is.
 */
export let roundIndexBuilds = 0;
export function resetRoundIndexBuilds(): void {
  roundIndexBuilds = 0;
}

function indexRound(s: LeagueState): RoundIndex {
  roundIndexBuilds++;
  const signed = new Set((s.freeAgencyEvent?.signed ?? []).map((x) => x.playerId));
  const pool: Player[] = [];
  const bestByTeam = new Map<string, Map<string, number>>();
  const ratingsByTeam = new Map<string, Map<string, number[]>>();
  const rosterByTeam = new Map<string, { position: Player["position"]; overall: number; age: number }[]>();
  // one pass for all three: who is still available, and what every roster already has
  for (const p of Object.values(s.players)) {
    if (p.retired) continue;
    if (p.free_agent) {
      if (!signed.has(p.id)) pool.push(p);
      continue;
    }
    let byPos = bestByTeam.get(p.nfl_team);
    if (!byPos) bestByTeam.set(p.nfl_team, (byPos = new Map()));
    if (p.overall > (byPos.get(p.position) ?? 0)) byPos.set(p.position, p.overall);
    let lists = ratingsByTeam.get(p.nfl_team);
    if (!lists) ratingsByTeam.set(p.nfl_team, (lists = new Map()));
    const l = lists.get(p.position);
    if (l) l.push(p.overall);
    else lists.set(p.position, [p.overall]);
    const r = rosterByTeam.get(p.nfl_team);
    if (r) r.push({ position: p.position, overall: p.overall, age: p.age });
    else rosterByTeam.set(p.nfl_team, [{ position: p.position, overall: p.overall, age: p.age }]);
  }
  return { round: s.freeAgencyEvent?.round ?? 0, pool, rosterByTeam, bestByTeam, ratingsByTeam, commitments: commitmentsOf(Object.values(s.players)) };
}

/** Run CPU turns until a human is on the clock or the event ends. */
export function runCpuTurns(s: LeagueState, humanTeams: Set<string>): number {
  let acted = 0;
  let guard = 0;
  let index = indexRound(s);
  while (guard++ < 400) {
    const e = s.freeAgencyEvent;
    if (!e || e.complete) break;
    // a resolved round signs players, which is the one thing that invalidates
    // the index — rebuild it then, and only then
    if (e.round !== index.round) index = indexRound(s);
    const team = onTheClock(s);
    if (!team) break;
    if (humanTeams.has(team)) {
      // a GM who chose to skip free agency passes every turn of it
      if (isSkipping(s, team, "freeAgency")) {
        applyPass(s, team);
        acted++;
        continue;
      }
      // past the rounds the league plays by hand, their staff takes the turn
      const byHand = humanFaRounds(s.config);
      if (byHand !== null && e.round > byHand) {
        cpuTurn(s, team, index);
        acted++;
        continue;
      }
      break;
    }
    cpuTurn(s, team, index);
    acted++;
  }
  return acted;
}
