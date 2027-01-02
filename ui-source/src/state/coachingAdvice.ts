import type { Coach, CoachRole, DevelopmentRole, LeagueState } from "@/domain";
import { COACH_POSITION_GROUPS, COACH_ROLES, COACH_ROLE_LABEL, SCHEME_LABEL } from "@/domain";

import { ratingOf } from "./coachingDraft.ts";
import { expiringCoaches, isCoachAvailable, staffCoachingMove } from "./coachingMarket.ts";
import { UNITS } from "./unitValue";

/**
 * What a GM reads while shopping for coaches: which of their units a job
 * touches, what a candidate changes against the man in the job, and the
 * staff's recommendation. Advice only: nothing here hires anybody, and the
 * market's rules live in `coachingMarket.ts`.
 */

const OFFENSE = ["quarterback", "runningBack", "receivers", "tightEnd", "offensiveLine"];
const DEFENSE = ["passRush", "interior", "linebackers", "outsideLinebackers", "corners", "safeties"];

/** The unit keys (`UNITS`) a job coaches. Special teams and medical have none. */
export function unitsForRole(role: CoachRole): string[] {
  if (role === "HC") return [...OFFENSE, ...DEFENSE];
  if (role === "OC") return OFFENSE;
  if (role === "DC") return DEFENSE;
  const positions = COACH_POSITION_GROUPS[role as DevelopmentRole] ?? [];
  return Object.keys(UNITS).filter((key) => Object.keys(UNITS[key]!.slots).some((p) => positions.includes(p as never)));
}

export interface CoachFit {
  /** overall points over the man in the job; for an empty job, the candidate's whole rating */
  gain: number;
  label: string;
  tone: "good" | "neutral" | "faint";
}

/** The candidate against whoever holds his job now. */
export function coachFit(incumbent: Coach | undefined, candidate: Coach): CoachFit {
  if (!incumbent) return { gain: ratingOf(candidate), label: "Fills an empty job", tone: "good" };
  const gain = ratingOf(candidate) - ratingOf(incumbent);
  if (gain > 0) return { gain, label: `Upgrade +${gain}`, tone: "good" };
  if (gain < 0) return { gain, label: `Step down ${gain}`, tone: "faint" };
  return { gain, label: "Same rating", tone: "neutral" };
}

/** A filled job is only worth a turn for a coach at least this many points better. */
export const ADVICE_UPGRADE_MIN = 5;

export interface StaffCoachOption {
  coachId: string;
  /** one sentence: why this hire */
  why: string;
  /** the incumbent the hire would let go */
  replaces?: string | undefined;
}

/**
 * Up to three hires the staff would make this turn, best first; empty means no
 * hire is recommended. The first, when a job is open, is the move the staff
 * itself makes on a delegated or timed-out turn (`staffCoachingMove`). Then
 * the other open jobs, then filled jobs where a free coach is clearly better,
 * coaches whose contract is up first.
 */
export function staffCoachingOptions(s: LeagueState, team: string): StaffCoachOption[] {
  const held = new Map<CoachRole, Coach>();
  for (const c of Object.values(s.coaches)) if (c.team === team) held.set(c.role, c);
  const barred = s.coachingMarket?.barred ?? {};
  const pool = Object.values(s.coaches)
    .filter((c) => isCoachAvailable(c) && barred[c.id] !== team)
    .sort((a, b) => ratingOf(b) - ratingOf(a) || a.id.localeCompare(b.id));
  const best = (role: CoachRole): Coach | undefined => pool.find((c) => c.role === role);
  const scheme = (c: Coach): string => (c.scheme ? ` Runs ${SCHEME_LABEL[c.scheme]}.` : "");
  const job = (role: CoachRole): string => COACH_ROLE_LABEL[role].toLowerCase();

  const out: StaffCoachOption[] = [];
  const first = staffCoachingMove(s, team);
  const open = COACH_ROLES.filter((r) => !held.has(r));
  const filling: Coach[] = [];
  if (first.kind === "hire" && s.coaches[first.coachId]) filling.push(s.coaches[first.coachId]!);
  for (const role of open) {
    if (filling.some((c) => c.role === role)) continue;
    const c = best(role);
    if (c) filling.push(c);
  }
  for (const c of filling) {
    out.push({ coachId: c.id, why: `Your ${job(c.role)} job is empty, and he is rated ${ratingOf(c)}.${scheme(c)}` });
  }

  const expiring = new Set(expiringCoaches(s, team).map((c) => c.id));
  const upgrades = COACH_ROLES.flatMap((role) => {
    const now = held.get(role);
    const c = best(role);
    if (!now || !c) return [];
    const gain = ratingOf(c) - ratingOf(now);
    return gain >= ADVICE_UPGRADE_MIN ? [{ now, c, gain }] : [];
  }).sort((a, b) => Number(expiring.has(b.now.id)) - Number(expiring.has(a.now.id)) || b.gain - a.gain);
  for (const { now, c, gain } of upgrades) {
    out.push({
      coachId: c.id,
      replaces: now.name,
      why: `${gain} points better than ${now.name} at ${job(c.role)}${expiring.has(now.id) ? ", whose contract is up" : ""}.${scheme(c)}`,
    });
  }
  return out.slice(0, 3);
}
