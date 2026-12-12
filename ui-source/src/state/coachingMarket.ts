import type { Coach, CoachRole, LeagueState } from "@/domain";
import { COACH_ROLES, DEFENSE_SCHEMES, OFFENSE_SCHEMES } from "@/domain";
import { coachPriorities } from "@/sim/priorities";
import { fullPersonName } from "@/sim/names";
import { Rng } from "@/sim/rng";
import { type CoachingChange, runCoachingCarousel } from "./coachingCarousel.ts";
import { retiredPlayerSource } from "./retireeCoaches.ts";
import { rookieRoundOrders } from "./draftOrder";
import { bestCoachingPick, ratingOf, suggestedCoachingPick, vacantRoles } from "./coachingDraft.ts";

/**
 * The offseason coaching market — the yearly turnover of every staff.
 *
 * Lifecycle (the rules, in the order they happen):
 *
 * 1. **Season ends** (`openCoachingMarket`, from `finalizeSeason`). Every
 *    active coach is a year older. Then, for everyone — a person's staff too:
 *    - RETIRE: from 63 a coach retires with 15% a year more likelihood
 *      (certain at 69); an unemployed coach who has sat out two offseasons
 *      retires too. His job is a vacancy.
 *    - CONTRACTS: every deal loses a year.
 *    - CPU teams only: the carousel's firing/expiry rules (`coachingCarousel`)
 *      send coaches to the market. A person's staff is never fired for them: an
 *      expiring coach stays in the job and is re-signed for two years when the
 *      market closes unless the GM has replaced him.
 * 2. **Candidates arrive** (`seedCoachingMarket`, once, as the `coachingHiring`
 *    stage opens — after the retirement stage has committed, before anyone is
 *    on the clock): registered candidate sources (retired players, Agent 4's),
 *    then generated coaches for each role's shortfall. Never again in later rounds.
 * 3. **The rounds** (`coachingHiring` stage, a turn stage like free agency and
 *    the coaching draft). The order is the reverse of the rookie draft's first
 *    round, snaking; humans and CPU teams share it. A turn is one hire or a
 *    pass, by the team on the clock only; hiring over an incumbent uses the
 *    turn and bars him from returning to that team. The market ends after a
 *    round with no hire, after `COACHING_MARKET_ROUNDS`, or with nobody left.
 *    CPU teams fill vacancies, then upgrade only for a clearly better coach
 *    and only early (`CPU_UPGRADE_*`); a GM whose clock runs out has their
 *    staff fill the most important vacancy, else pass.
 * 4. **It closes** (`closeCoachingMarket`, idempotent, also run as a safety on
 *    leaving the stage): any rounds still unplayed are played out (CPU rule;
 *    GMs by their staff), expiring human coaches are re-signed for two years,
 *    and — last, never instead of the rounds — any job still empty is filled in
 *    round-1 order, head coach first, with the best available coach (generated
 *    if none), recorded in `hiring.fallback`.
 *
 * Ownership is one field (`coach.team`) and one role per coach, so a coach
 * cannot hold two jobs; `auditCoachOwnership` checks the other half, that a team
 * holds one coach per role.
 */

export interface CoachingMarketState {
  /** The season that just ended. */
  season: number;
  status: "open" | "closed";
  /** Candidate sources have run. */
  seeded: boolean;
  /** Coach id -> team that let him go; that team will not re-hire him this market. */
  barred: Record<string, string>;
  /** Everyone who left a job (fired, expired, retired). */
  departures: CoachingChange[];
  /** Jobs filled when the market closed. */
  hires: CoachingChange[];
  /** Coach ids that joined the pool this year. */
  entrants: string[];
  /** The round-and-turn board (absent until the window opens, and in older saves). */
  hiring?: CoachingHiringState;
  /**
   * GM teams whose staff takes their turns for the rest of this market
   * ("Let staff handle the market"). Lives in the league state, so it survives
   * reloads; a GM may take their turns back while the market is open.
   */
  delegated?: string[];
}

/** One entry of the market's log. */
export interface CoachingMove {
  round: number;
  team: string;
  kind: "hire" | "pass";
  coachId?: string;
  role?: CoachRole;
  /** the incumbent this hire let go */
  replaced?: string;
  /** who took the turn when it was not the GM's own click */
  by?: "staff" | "fallback";
}

/**
 * The turn board — the coaching draft's shape (one pick per team per turn,
 * snaking rounds, pre-built order) with free agency's pass and round limit.
 */
export interface CoachingHiringState {
  round: number;
  maxRounds: number;
  /** Round-1 order, fixed for the market. Even rounds run it backwards (snake). */
  order: string[];
  /** Index into this round's order (`roundOrder`). */
  turnIndex: number;
  /** Teams that have acted this round. */
  actedThisRound: string[];
  /** Hires made this round; a round with none ends the market. */
  hiresThisRound: number;
  moves: CoachingMove[];
  complete: boolean;
  endedBy?: "quiet" | "limit" | "empty";
  /** Jobs the final-safety fill had to fill after the rounds ended. */
  fallback: { team: string; role: CoachRole; coachId: string }[];
}

/** Rounds before the market closes whatever happens. */
export const COACHING_MARKET_ROUNDS = 6;
/** A CPU team replaces a filled job only for a coach this many points better. */
export const CPU_UPGRADE_MARGIN = 12;
/** ... and only in the first rounds, so the market winds down. */
export const CPU_UPGRADE_ROUNDS = 2;

export interface CoachSourceContext {
  season: number;
  /** Candidates still needed per role, buffer included. */
  need: Record<CoachRole, number>;
  seed: number;
}
export type CoachCandidateSource = (s: Readonly<LeagueState>, ctx: CoachSourceContext) => Coach[];
/** Registered candidate sources: retired players (`retireeCoaches.ts`). See docs/coaching_turnover_contract.md. */
export const COACH_CANDIDATE_SOURCES: CoachCandidateSource[] = [retiredPlayerSource];

/** Spare candidates per role beyond the vacancies, so a GM has a real choice. */
const BUFFER: Record<CoachRole, number> = Object.fromEntries(
  COACH_ROLES.map((r) => [r, r === "HC" || r === "OC" || r === "DC" ? 3 : 4]),
) as Record<CoachRole, number>;

function hash(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
const unit = (str: string): number => (hash(str) % 1_000_000) / 1_000_000;

export const isCoachAvailable = (c: Coach): boolean => c.status !== "retired" && c.team === null;

export function coachingMarketOpen(s: Pick<LeagueState, "coachingMarket">): boolean {
  return s.coachingMarket?.status === "open";
}

const humanTeams = (s: LeagueState): Set<string> =>
  new Set(s.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode!));

// ---- save compatibility -----------------------------------------------------

/** Backfills lifecycle fields on an older save. Never moves, fires or re-contracts anyone. */
export function ensureCoachLifecycle(s: LeagueState): void {
  for (const c of Object.values(s.coaches ?? {})) {
    if (c.age == null) {
      const lo = c.role === "HC" ? 46 : c.role === "OC" || c.role === "DC" ? 38 : 34;
      const hi = c.role === "HC" ? 66 : c.role === "OC" || c.role === "DC" ? 58 : 58;
      c.age = lo + (hash(`age|${c.id}`) % (hi - lo + 1));
    }
    c.status ??= "active";
    c.origin ??= "league";
    c.enteredSeason ??= s.season;
  }
}

/** Violations of "one coach per team per role". Empty when the league is sound. */
export function auditCoachOwnership(s: LeagueState): string[] {
  const seen = new Map<string, string>();
  const out: string[] = [];
  for (const c of Object.values(s.coaches)) {
    if (!c.team) continue;
    if (c.status === "retired") out.push(`${c.id} is retired but works for ${c.team}`);
    const key = `${c.team}|${c.role}`;
    const other = seen.get(key);
    if (other) out.push(`${c.team} has two ${c.role}: ${other}, ${c.id}`);
    else seen.set(key, c.id);
  }
  return out;
}

// ---- 1. the season ends -----------------------------------------------------

export function retirementChance(age: number): number {
  return Math.max(0, Math.min(1, (age - 62) * 0.15));
}

export function openCoachingMarket(s: LeagueState): void {
  // once a season: finalizeSeason is idempotent but its callers are many
  if (s.coachingMarket?.season === s.season) return;
  ensureCoachLifecycle(s);
  // a coach retired three seasons ago is forgotten, so a save does not carry them forever
  // ...unless a record the game still shows names him by id (the coaching draft's
  // pick list), so history never degrades to a bare id
  const named = new Set((s.coachingDraft?.results ?? []).map((r) => r.coachId));
  for (const [id, c] of Object.entries(s.coaches)) {
    if (named.has(id)) continue;
    if (c.status === "retired" && c.team === null && (c.retiredSeason ?? s.season) <= s.season - 3) delete s.coaches[id];
  }
  const humans = humanTeams(s);
  const departures: CoachingChange[] = [];
  const barred = new Map<string, string>();
  const retiredFrom = new Map<string, string>(); // team|role -> name

  for (const c of Object.values(s.coaches)) {
    if (c.status === "retired") continue;
    c.age = (c.age ?? 50) + 1;
    if (c.team === null) c.idleSeasons = (c.idleSeasons ?? 0) + 1;
    const gone =
      c.team === null
        ? (c.idleSeasons ?? 0) >= 2 && unit(`${s.seed}|${c.id}|${s.season}|idle`) < 0.6
        : unit(`${s.seed}|${c.id}|${s.season}|retire`) < retirementChance(c.age);
    const aged = c.team === null && retirementChance(c.age) >= 1;
    if (gone || aged) {
      if (c.team) retiredFrom.set(`${c.team}|${c.role}`, c.name);
      if (c.team) departures.push({ season: s.season, team: c.team, role: c.role, departed: c.name, hired: null, reason: "retired" });
      c.status = "retired";
      c.retiredSeason = s.season;
      c.team = null;
      c.contract = null;
    }
  }
  // a person's coaches lose a year too; an expired deal stays in the job
  // until the market closes (CPU deals are ticked by the carousel)
  for (const c of Object.values(s.coaches)) {
    if (c.team && humans.has(c.team) && c.contract) c.contract.yearsRemaining -= 1;
  }
  for (const v of runCoachingCarousel(s, { fill: false, barred })) {
    // a CPU job already emptied by retirement shows up with no name; ours wins
    if (retiredFrom.has(`${v.team}|${v.role}`)) continue;
    departures.push(v);
  }
  s.coachingMarket = {
    season: s.season,
    status: "open",
    seeded: false,
    barred: Object.fromEntries(barred),
    departures,
    hires: [],
    entrants: [],
  };
}

// ---- 2. candidates arrive ---------------------------------------------------

function vacanciesByRole(s: LeagueState): Record<CoachRole, number> {
  const out = Object.fromEntries(COACH_ROLES.map((r) => [r, 0])) as Record<CoachRole, number>;
  for (const t of Object.keys(s.teams)) for (const r of vacantRoles(s, t)) out[r] += 1;
  return out;
}
function shortfallByRole(s: LeagueState): Record<CoachRole, number> {
  const vac = vacanciesByRole(s);
  const out = {} as Record<CoachRole, number>;
  for (const r of COACH_ROLES) {
    const have = Object.values(s.coaches).filter((c) => c.role === r && isCoachAvailable(c)).length;
    out[r] = Math.max(0, vac[r] + BUFFER[r] - have);
  }
  return out;
}

/** A deterministic new coach. Ratings follow the same distributions as the opening market. */
export function generateCoach(s: LeagueState, role: CoachRole, rng: Rng, id: string): Coach {
  const used = new Set(Object.values(s.coaches).map((c) => c.name));
  let name = fullPersonName(rng);
  for (let i = 0; i < 50 && used.has(name); i++) name = fullPersonName(rng);
  const c: Coach = {
    id,
    name,
    role,
    team: null,
    contract: null,
    status: "active",
    origin: "generated",
    enteredSeason: s.season,
    age: role === "HC" ? rng.int(44, 60) : role === "OC" || role === "DC" ? rng.int(36, 54) : rng.int(30, 54),
  };
  if (role === "HC") {
    c.discipline = rng.int(55, 95);
    c.gameManagement = rng.int(55, 95);
    c.aggressiveness = rng.int(40, 95);
  } else if (role === "OC" || role === "DC") {
    c.scheme = role === "OC" ? rng.pick(OFFENSE_SCHEMES) : rng.pick(DEFENSE_SCHEMES);
    c.playCallIq = rng.int(55, 95);
    if (role === "OC") c.tendencyPassRate = rng.int(48, 68);
    else c.tendencyBlitzRate = rng.int(18, 42);
  } else {
    let ovr = Math.round(rng.normal(72, 15));
    for (let g = 0; (ovr < 35 || ovr > 99) && g < 50; g++) ovr = Math.round(rng.normal(72, 15));
    c.overall = Math.max(35, Math.min(99, ovr));
  }
  return c;
}

export function seedCoachingMarket(s: LeagueState): void {
  const m = s.coachingMarket;
  if (!m || m.status !== "open" || m.seeded) return;
  ensureCoachLifecycle(s);
  m.seeded = true;
  const seed = hash(`${s.seed}|coach-market|${s.season}`);
  // retired-player candidates are always welcome (up to two a role even in a
  // deep market); generated coaches only cover what is still short after them
  const short = shortfallByRole(s);
  const need = Object.fromEntries(COACH_ROLES.map((r) => [r, Math.max(short[r], 2)])) as Record<CoachRole, number>;
  const take = (c: Coach): boolean => {
    if (s.coaches[c.id]) return false;
    // a player becomes a coach once, ever: the ledger outlives the coach record
    // (retired coaches are pruned after three seasons) so a pruned coach cannot be re-minted
    if (c.sourcePlayerId && (s.coachSourcePlayerIds ?? []).includes(c.sourcePlayerId)) return false;
    if (c.sourcePlayerId && Object.values(s.coaches).some((x) => x.sourcePlayerId === c.sourcePlayerId)) return false;
    if (!COACH_ROLES.includes(c.role) || need[c.role] <= 0) return false;
    s.coaches[c.id] = { ...c, team: null, contract: null, status: "active", enteredSeason: s.season, age: c.age ?? 45 };
    m.entrants.push(c.id);
    if (c.sourcePlayerId) s.coachSourcePlayerIds = [...(s.coachSourcePlayerIds ?? []), c.sourcePlayerId];
    need[c.role] -= 1;
    return true;
  };
  for (const source of COACH_CANDIDATE_SOURCES) {
    for (const c of source(s, { season: s.season, need: { ...need }, seed })) take(c);
  }
  const rng = new Rng(seed);
  for (const role of COACH_ROLES) {
    need[role] = Math.max(0, need[role] - Math.max(0, 2 - short[role]));
    for (let n = 1; need[role] > 0; n++) {
      const id = `cg_${s.season}_${role}_${n}`;
      if (s.coaches[id]) continue;
      take(generateCoach(s, role, rng, id));
    }
  }
}

// ---- 3. the turn board ------------------------------------------------------

/**
 * The order, and why. The coaching draft's convention: round 1 is the
 * *reverse* of the rookie draft's first round (the draft runs worst record
 * first, so the best team hires first and the worst last — free agency's order
 * too), and each round after snakes. Nobody's humanity changes their slot.
 * A draft that cannot be read (pick trades can duplicate owners) falls back to
 * the slots the teams earned (the draft's own order before pick ownership is
 * applied), and only without any games played to last season's wins, best first.
 */
export function coachingMarketOrder(s: LeagueState): string[] {
  const teams = Object.keys(s.teams);
  const r1 = s.draft?.pickOrder.slice(0, teams.length) ?? [];
  const distinct = new Set(r1);
  if (r1.length === teams.length && distinct.size === teams.length && teams.every((t) => distinct.has(t))) {
    return [...r1].reverse();
  }
  // a traded first-round pick (one team holding two slots) makes the owner-resolved list unusable; the slots the
  // teams *earned* are still a clean order, and are what the draft itself is built from — so fall back to those
  // (the NFL order: playoff finish and strength of schedule included), not to a plain wins sort
  const played = teams.some((t) => (s.teams[t]!.wins ?? 0) + (s.teams[t]!.losses ?? 0) + (s.teams[t]!.ties ?? 0) > 0);
  if (played) {
    const earned = rookieRoundOrders(s)(1);
    if (earned.length === teams.length && new Set(earned).size === teams.length) return [...earned].reverse();
  }
  return teams.sort((a, b) => (s.teams[b]!.wins ?? 0) - (s.teams[a]!.wins ?? 0) || a.localeCompare(b));
}

/** The team order of one round: round 1 as built, round 2 reversed, and so on. */
export function roundOrder(h: Pick<CoachingHiringState, "order">, round: number): string[] {
  return round % 2 === 1 ? h.order : [...h.order].reverse();
}

export function beginCoachingHiring(s: LeagueState): void {
  const m = s.coachingMarket;
  if (!m || m.status !== "open" || m.hiring) return;
  seedCoachingMarket(s); // candidates enter the shared pool before anyone is on the clock
  m.hiring = {
    round: 1,
    maxRounds: COACHING_MARKET_ROUNDS,
    order: coachingMarketOrder(s),
    turnIndex: 0,
    actedThisRound: [],
    hiresThisRound: 0,
    moves: [],
    complete: false,
    fallback: [],
  };
}

/** Whose turn it is, or undefined when there is no live board. */
export function coachingMarketOnTheClock(s: Pick<LeagueState, "coachingMarket">): string | undefined {
  const h = s.coachingMarket?.hiring;
  if (!h || h.complete || s.coachingMarket?.status !== "open") return undefined;
  return roundOrder(h, h.round)[h.turnIndex];
}

/**
 * The turn as one string a client can send back to say which turn it meant to
 * act in. It starts with the market's own season, so a request captured in one
 * offseason can never match a turn of a later market, whatever the round,
 * turn index, team and coach happen to be.
 */
export function coachingTurnToken(s: Pick<LeagueState, "coachingMarket">): string {
  const m = s.coachingMarket;
  const h = m?.hiring;
  return m && h ? `m${m.season}.${h.round}.${h.turnIndex}` : "";
}

export interface CoachingHireCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Whether this team may hire this coach right now. The whole ruling lives here
 * and the server applies it under the league lock: the screen disabling a
 * button is a courtesy, not the rule.
 */
export function checkCoachingMarketHire(
  s: LeagueState,
  team: string,
  coachId: string,
  turn?: string,
): CoachingHireCheck {
  const m = s.coachingMarket;
  const h = m?.hiring;
  if (!m || m.status !== "open" || !h) return { ok: false, reason: "The coaching market isn't open." };
  if (h.complete) return { ok: false, reason: "The coaching market is over." };
  if (coachingMarketOnTheClock(s) !== team) return { ok: false, reason: "It isn't your turn." };
  if (turn !== undefined && turn !== coachingTurnToken(s)) {
    return { ok: false, reason: "That was for an earlier turn — the market has moved on." };
  }
  const c = s.coaches[coachId];
  if (!c) return { ok: false, reason: "No such coach." };
  if (c.status === "retired") return { ok: false, reason: `${c.name} has retired.` };
  if (c.team === team) return { ok: false, reason: "He already works for you." };
  if (c.team) return { ok: false, reason: `${c.name} is under contract at ${c.team}.` };
  if (!COACH_ROLES.includes(c.role)) return { ok: false, reason: "That isn't a staff job." };
  if (m.barred[c.id] === team) return { ok: false, reason: `You let ${c.name} go this offseason; he won't come back.` };
  return { ok: true };
}

/** The coach holding this job on this team, if any. */
function incumbent(s: LeagueState, team: string, role: CoachRole): Coach | undefined {
  return Object.values(s.coaches).find((c) => c.team === team && c.role === role);
}

/** Hire. Hiring over an incumbent lets him go (he joins the pool, barred from this team) and uses the turn. */
export function applyCoachingMarketHire(s: LeagueState, team: string, coachId: string, by?: CoachingMove["by"]): void {
  const m = s.coachingMarket;
  const h = m?.hiring;
  const coach = s.coaches[coachId];
  if (!m || !h || !coach) return;
  const old = incumbent(s, team, coach.role);
  if (old) {
    old.team = null;
    old.contract = null;
    old.idleSeasons = 0;
    m.barred[old.id] = team;
  }
  coach.team = team;
  coach.idleSeasons = 0;
  coach.contract = signedDeal(coach);
  h.hiresThisRound += 1;
  endTurn(s, team, { round: h.round, team, kind: "hire", coachId, role: coach.role, ...(old ? { replaced: old.name } : {}), ...(by ? { by } : {}) });
}

export function applyCoachingMarketPass(s: LeagueState, team: string, by?: CoachingMove["by"]): void {
  const h = s.coachingMarket?.hiring;
  if (!h) return;
  endTurn(s, team, { round: h.round, team, kind: "pass", ...(by ? { by } : {}) });
}

function availableCount(s: LeagueState): number {
  return Object.values(s.coaches).filter(isCoachAvailable).length;
}

function endTurn(s: LeagueState, team: string, move: CoachingMove): void {
  const m = s.coachingMarket!;
  const h = m.hiring!;
  h.moves.push(move);
  if (!h.actedThisRound.includes(team)) h.actedThisRound.push(team);
  h.turnIndex += 1;
  if (h.turnIndex < h.order.length) {
    // nobody left to hire ends it now rather than a round of empty passes
    if (availableCount(s) === 0) finishBoard(s, "empty");
    return;
  }
  // the whole round has acted: a round with no hire at all ends the market;
  // so does the round limit. Otherwise the next round begins, snaking.
  if (h.hiresThisRound === 0) return finishBoard(s, "quiet");
  if (h.round >= h.maxRounds) return finishBoard(s, "limit");
  if (availableCount(s) === 0) return finishBoard(s, "empty");
  h.round += 1;
  h.turnIndex = 0;
  h.actedThisRound = [];
  h.hiresThisRound = 0;
}

function signedDeal(c: Coach): NonNullable<Coach["contract"]> {
  const ask = coachPriorities(c).expectation;
  return { yearsRemaining: 3, annualValue: c.contract?.annualValue ?? ask.baseSalary };
}

/**
 * A CPU team's turn, or the staff's turn for a GM whose clock ran out:
 *  1. a vacancy is filled — head coach first — with the pick the CPU makes in
 *     the coaching draft (strategy, difficulty, deterministic noise);
 *  2. otherwise, in the first rounds only, a filled job is upgraded when an
 *     available coach beats the incumbent by `CPU_UPGRADE_MARGIN`, never over a
 *     coach hired in this market and never back to a team's own releases;
 *  3. otherwise it passes.
 * Rule 2's margin and round limit, plus the bar on returning to a team that
 * let someone go, are what keep CPU teams from trading the same coaches back
 * and forth.
 */
export function chooseCoachingMove(s: LeagueState, team: string): { kind: "hire"; coachId: string } | { kind: "pass" } {
  const m = s.coachingMarket!;
  const h = m.hiring!;
  const vacant = COACH_ROLES.filter((r) => !incumbent(s, team, r));
  for (const role of vacant) {
    const id = bestCoachingPick(s, team, role);
    if (id) return { kind: "hire", coachId: id };
  }
  if (h.round > CPU_UPGRADE_ROUNDS) return { kind: "pass" };
  const hiredHere = new Set(h.moves.filter((x) => x.kind === "hire" && x.team === team).map((x) => x.coachId));
  let best: { id: string; gain: number } | null = null;
  for (const role of COACH_ROLES) {
    const inc = incumbent(s, team, role);
    if (!inc || hiredHere.has(inc.id)) continue;
    const id = bestCoachingPick(s, team, role, true);
    const c = id ? s.coaches[id] : undefined;
    if (!c) continue;
    const gain = ratingOf(c) - ratingOf(inc);
    if (gain >= CPU_UPGRADE_MARGIN && (!best || gain > best.gain)) best = { id: c.id, gain };
  }
  return best ? { kind: "hire", coachId: best.id } : { kind: "pass" };
}

/** What a GM's staff does on a turn the GM did not take: fill the most important vacancy with the suggested coach, else pass. */
export function staffCoachingMove(s: LeagueState, team: string): { kind: "hire"; coachId: string } | { kind: "pass" } {
  const vacant = new Set(vacantRoles(s, team));
  if (vacant.size === 0) return { kind: "pass" };
  const barred = s.coachingMarket?.barred ?? {};
  const pool = Object.values(s.coaches).filter((c) => isCoachAvailable(c) && vacant.has(c.role) && barred[c.id] !== team);
  const role = COACH_ROLES.find((r) => vacant.has(r) && pool.some((c) => c.role === r));
  if (!role) return { kind: "pass" };
  const pick = suggestedCoachingPick(s, team);
  const c = pick && vacant.has(pick.role) && barred[pick.id] !== team ? pick : pool.filter((x) => x.role === role).sort((a, b) => ratingOf(b) - ratingOf(a) || a.id.localeCompare(b.id))[0];
  return c ? { kind: "hire", coachId: c.id } : { kind: "pass" };
}

/** Whether this GM team's staff is taking its market turns. */
export function isMarketDelegated(s: Pick<LeagueState, "coachingMarket">, team: string): boolean {
  return !!s.coachingMarket?.delegated?.includes(team);
}

/** May this team hand its market turns to staff (or take them back) right now? */
export function checkMarketDelegation(s: LeagueState, team: string): { ok: boolean; reason?: string } {
  const m = s.coachingMarket;
  const h = m?.hiring;
  if (s.stage !== "coachingHiring" || !m || m.status !== "open" || !h || h.complete) {
    return { ok: false, reason: "The coaching market isn't running." };
  }
  if (!h.order.includes(team)) return { ok: false, reason: "Your team isn't in this market." };
  return { ok: true };
}

/** Mark the team; the staff plays its turns as they come up. Idempotent. Returns whether it changed. */
export function delegateMarketTurns(s: LeagueState, team: string): boolean {
  const m = s.coachingMarket;
  if (!m) return false;
  const list = (m.delegated ??= []);
  if (list.includes(team)) return false;
  list.push(team);
  return true;
}

/** Take the team's turns back. Idempotent. Returns whether it changed. */
export function resumeMarketTurns(s: LeagueState, team: string): boolean {
  const m = s.coachingMarket;
  if (!m?.delegated?.includes(team)) return false;
  m.delegated = m.delegated.filter((t) => t !== team);
  return true;
}

/**
 * Run turns until a GM who is playing their own turns is on the clock, or the
 * board ends. CPU teams use the CPU rule; a GM whose staff has been delegated
 * the market gets the staff's move (the same one a timed-out turn gets: fill
 * the most important open job, else pass), recorded `by: "staff"`. Returns
 * turns taken.
 */
export function runCoachingCpuTurns(s: LeagueState, humans: Set<string>): number {
  let n = 0;
  for (let guard = 0; guard < 2000; guard++) {
    const team = coachingMarketOnTheClock(s);
    if (!team) break;
    if (humans.has(team)) {
      if (!isMarketDelegated(s, team)) break;
      takeStaffTurn(s, team);
    } else {
      const mv = chooseCoachingMove(s, team);
      if (mv.kind === "hire") applyCoachingMarketHire(s, team, mv.coachId);
      else applyCoachingMarketPass(s, team);
    }
    n++;
  }
  return n;
}

/** Take the team's turn for it: the staff's move (timed-out GM). */
export function takeStaffTurn(s: LeagueState, team: string): void {
  const mv = staffCoachingMove(s, team);
  if (mv.kind === "hire") applyCoachingMarketHire(s, team, mv.coachId, "staff");
  else applyCoachingMarketPass(s, team, "staff");
}

function finishBoard(s: LeagueState, endedBy: "quiet" | "limit" | "empty"): void {
  const h = s.coachingMarket!.hiring!;
  h.complete = true;
  h.endedBy = endedBy;
}

export const coachingBoardComplete = (s: Pick<LeagueState, "coachingMarket">): boolean => !!s.coachingMarket?.hiring?.complete;

// ---- 4. the window closes ---------------------------------------------------

/** A person's coaches whose deals ran out and who have not been replaced. */
export function expiringCoaches(s: LeagueState, team: string): Coach[] {
  return Object.values(s.coaches).filter(
    (c) => c.team === team && c.status !== "retired" && c.contract != null && c.contract.yearsRemaining <= 0,
  );
}

/**
 * End the market. Idempotent. If the board is still running (the commissioner
 * moved the league on, or the stage was skipped past) the remaining turns are
 * played out first — CPU teams by their rule, GMs' turns passed — so a forced
 * exit never skips anyone's chance to be on the clock for the CPU teams' sake.
 *
 * Then, and only then, the final safety: any job still empty is filled, one
 * job per team per pass in round-1 order, head coach first, with the best
 * available coach (the staff's suggestion for a GM, the CPU's own pick for a
 * CPU team), never one the team released this market; a role with nobody gets
 * a generated coach. It runs after the rounds, not instead of them: in normal
 * play every vacancy has already been filled on the clock. Expiring coaches of
 * a GM's who were not replaced are re-signed for two years.
 */
export function closeCoachingMarket(s: LeagueState): void {
  const m = s.coachingMarket;
  if (!m || m.status !== "open") return;
  beginCoachingHiring(s);
  const h = m.hiring!;
  const humans = humanTeams(s);
  for (let guard = 0; !h.complete && guard < 5000; guard++) {
    const team = coachingMarketOnTheClock(s)!;
    if (humans.has(team)) takeStaffTurn(s, team);
    else runCoachingCpuTurns(s, humans);
  }

  for (const t of humans) {
    for (const c of expiringCoaches(s, t)) c.contract = { yearsRemaining: 2, annualValue: c.contract?.annualValue ?? 3 };
  }

  const barred = m.barred;
  for (let progress = true; progress; ) {
    progress = false;
    for (const team of h.order) {
      const role = COACH_ROLES.find((r) => !incumbent(s, team, r));
      if (!role) continue;
      const pool = Object.values(s.coaches).filter((c) => isCoachAvailable(c) && c.role === role && barred[c.id] !== team);
      let coach: Coach | undefined;
      if (humans.has(team)) {
        const pick = suggestedCoachingPick(s, team);
        coach = pick && pick.role === role && barred[pick.id] !== team ? pick : undefined;
      } else {
        const id = bestCoachingPick(s, team, role);
        coach = id ? s.coaches[id] : undefined;
      }
      coach ??= pool.sort((a, b) => ratingOf(b) - ratingOf(a) || a.id.localeCompare(b.id))[0];
      if (!coach) {
        const rng = new Rng(hash(`${s.seed}|coach-fill|${s.season}|${team}|${role}`));
        let n = 1;
        while (s.coaches[`cg_${s.season}_${role}_x${team}${n}`]) n++;
        coach = generateCoach(s, role, rng, `cg_${s.season}_${role}_x${team}${n}`);
        s.coaches[coach.id] = coach;
        m.entrants.push(coach.id);
      }
      coach.team = team;
      coach.idleSeasons = 0;
      coach.contract = signedDeal(coach);
      h.fallback.push({ team, role, coachId: coach.id });
      progress = true;
    }
  }

  m.hires = h.moves
    .filter((x) => x.kind === "hire")
    .map((x) => ({ season: s.season, team: x.team, role: x.role!, departed: x.replaced ?? null, hired: s.coaches[x.coachId!]?.name ?? null, reason: "contract" as const }));
  const news: CoachingChange[] = m.departures.map((d) => ({
    ...d,
    hired: Object.values(s.coaches).find((c) => c.team === d.team && c.role === d.role)?.name ?? null,
  }));
  s.coachingChanges = [...(s.coachingChanges ?? []).filter((c) => c.season > s.season - 3 && c.season !== s.season), ...news];
  m.status = "closed";
}

// ---- 5. the closing summary ---------------------------------------------------

export interface MarketSummaryLine {
  role: CoachRole;
  coach: string;
  /** who took the turn when it was not the GM's own click */
  by?: "staff" | "fallback";
  replaced?: string | null;
}

export interface MarketSummary {
  season: number;
  rounds: number;
  endedBy: CoachingHiringState["endedBy"];
  leagueHires: number;
  /** the viewer's hires, in the order they were made */
  hires: MarketSummaryLine[];
  /** jobs the final safety filled for the viewer after the rounds */
  fallback: MarketSummaryLine[];
  /** who left the viewer's staff this market */
  departed: { role: CoachRole; name: string | null; reason: string }[];
  passes: number;
  staffTurns: number;
  /** each current job and who holds it */
  staff: { role: CoachRole; name: string | null }[];
}

/** What the closed market did for one team. Undefined until the market has closed. */
export function marketSummaryFor(s: LeagueState, team: string): MarketSummary | undefined {
  const m = s.coachingMarket;
  const h = m?.hiring;
  if (!m || m.status !== "closed" || !h?.complete) return undefined;
  const mine = h.moves.filter((x) => x.team === team);
  const line = (role: CoachRole, coachId: string, by?: "staff" | "fallback", replaced?: string | null): MarketSummaryLine => ({
    role,
    coach: s.coaches[coachId]?.name ?? "a coach",
    ...(by ? { by } : {}),
    ...(replaced !== undefined ? { replaced } : {}),
  });
  return {
    season: m.season,
    rounds: h.round,
    endedBy: h.endedBy,
    leagueHires: h.moves.filter((x) => x.kind === "hire").length + h.fallback.length,
    hires: mine.filter((x) => x.kind === "hire").map((x) => line(x.role!, x.coachId!, x.by, x.replaced ?? null)),
    fallback: h.fallback.filter((f) => f.team === team).map((f) => line(f.role, f.coachId, "fallback")),
    departed: m.departures
      .filter((d) => d.team === team)
      .map((d) => ({ role: d.role, name: d.departed, reason: String(d.reason) })),
    passes: mine.filter((x) => x.kind === "pass").length,
    staffTurns: mine.filter((x) => x.by === "staff").length,
    staff: COACH_ROLES.map((role) => ({ role, name: incumbent(s, team, role)?.name ?? null })),
  };
}
