import type { Coach, CoachRole, LeagueState } from "@/domain";
import { COACH_ROLES, DEFENSE_SCHEMES, OFFENSE_SCHEMES } from "@/domain";
import { coachPriorities } from "@/sim/priorities";
import { fullPersonName } from "@/sim/names";
import { Rng } from "@/sim/rng";
import { type CoachingChange, runCoachingCarousel } from "./coachingCarousel.ts";
import { bestCoachingPick, suggestedCoachingPick, vacantRoles } from "./coachingDraft.ts";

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
 * 2. **Candidates arrive** (`seedCoachingMarket`, as the `coachingHiring` stage
 *    opens — after the retirement stage has committed): registered candidate
 *    sources (retired players, Agent 4's) then generated coaches fill each
 *    role's shortfall, so every vacancy has someone to take.
 * 3. **The window** (`coachingHiring` stage, the normal readiness gate and
 *    deadline). A GM hires any available coach straight away
 *    (`checkCoachHire`/`applyCoachHire`; hiring over an incumbent lets him go).
 * 4. **It closes** (`closeCoachingMarket`, leaving the stage, idempotent and
 *    also run as a safety before the season rolls over): expiring human coaches
 *    are re-signed; then every team with a vacancy — CPU, or a human who did not
 *    fill it before the deadline / was on autopilot — hires one per round in
 *    order of last season's record, head coach first, humans' fallback using the
 *    staff-suggested pick, CPU using its own strategy and difficulty. A role
 *    that still has nobody gets a generated coach, so a staff is always full.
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
}

export interface CoachSourceContext {
  season: number;
  /** Candidates still needed per role, buffer included. */
  need: Record<CoachRole, number>;
  seed: number;
}
export type CoachCandidateSource = (s: Readonly<LeagueState>, ctx: CoachSourceContext) => Coach[];
/** Agent 4 (retired players) appends one source here. See docs/coaching_turnover_contract.md. */
export const COACH_CANDIDATE_SOURCES: CoachCandidateSource[] = [];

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
    if (c.sourcePlayerId && Object.values(s.coaches).some((x) => x.sourcePlayerId === c.sourcePlayerId)) return false;
    if (!COACH_ROLES.includes(c.role) || need[c.role] <= 0) return false;
    s.coaches[c.id] = { ...c, team: null, contract: null, status: "active", enteredSeason: s.season, age: c.age ?? 45 };
    m.entrants.push(c.id);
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

// ---- 4. the window closes ---------------------------------------------------

/** A person's coaches whose deals ran out and who have not been replaced. */
export function expiringCoaches(s: LeagueState, team: string): Coach[] {
  return Object.values(s.coaches).filter(
    (c) => c.team === team && c.status !== "retired" && c.contract != null && c.contract.yearsRemaining <= 0,
  );
}

function signedDeal(c: Coach): NonNullable<Coach["contract"]> {
  const ask = coachPriorities(c).expectation;
  return { yearsRemaining: 3, annualValue: c.contract?.annualValue ?? ask.baseSalary };
}

export function closeCoachingMarket(s: LeagueState): void {
  const m = s.coachingMarket;
  if (!m || m.status !== "open") return;
  seedCoachingMarket(s); // a window that was skipped past still has candidates
  const humans = humanTeams(s);

  // re-sign the humans' expiring coaches: the documented fallback for a GM
  // who did not decide, which keeps a valid staff in place
  for (const t of humans) {
    for (const c of expiringCoaches(s, t)) c.contract = { yearsRemaining: 2, annualValue: c.contract?.annualValue ?? 3 };
  }

  const order = Object.keys(s.teams).sort(
    (a, b) => (s.teams[b]!.wins ?? 0) - (s.teams[a]!.wins ?? 0) || a.localeCompare(b),
  );
  const filled: { team: string; role: CoachRole; coach: Coach }[] = [];
  const sign = (team: string, coach: Coach, role: CoachRole): void => {
    coach.team = team;
    coach.idleSeasons = 0;
    coach.contract = signedDeal(coach);
    filled.push({ team, role, coach });
  };
  for (let progress = true; progress; ) {
    progress = false;
    for (const team of order) {
      const role = COACH_ROLES.find((r) => vacantRoles(s, team).includes(r));
      if (!role) continue;
      let id: string | null;
      if (humans.has(team)) {
        const pick = suggestedCoachingPick(s, team);
        id = pick?.id ?? null;
      } else id = bestCoachingPick(s, team, role);
      if (!id) {
        // nobody left for the job: a generated coach, so the staff is never short
        const rng = new Rng(hash(`${s.seed}|coach-fill|${s.season}|${team}|${role}`));
        let n = 1;
        while (s.coaches[`cg_${s.season}_${role}_x${team}${n}`]) n++;
        const c = generateCoach(s, role, rng, `cg_${s.season}_${role}_x${team}${n}`);
        s.coaches[c.id] = c;
        m.entrants.push(c.id);
        sign(team, c, role);
      } else {
        const c = s.coaches[id]!;
        sign(team, c, c.role);
      }
      progress = true;
    }
  }

  // the news: who left, and who holds the job now
  m.hires = filled.map((f) => ({ season: s.season, team: f.team, role: f.role, departed: null, hired: f.coach.name, reason: "contract" }));
  const news: CoachingChange[] = m.departures.map((d) => ({
    ...d,
    hired: Object.values(s.coaches).find((c) => c.team === d.team && c.role === d.role)?.name ?? null,
  }));
  s.coachingChanges = [...(s.coachingChanges ?? []).filter((c) => c.season > s.season - 3 && c.season !== s.season), ...news];

  // whoever is still unsigned sits out another year
  m.status = "closed";
}
