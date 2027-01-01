import type { Coach, CoachRole, LeagueState, Player } from "@/domain";
import { DEFENSE_SCHEMES, OFFENSE_SCHEMES, coachRoleForPosition } from "@/domain";
import { Rng } from "@/sim/rng";
import { hash32 } from "@/sim/leagueDna/streams";
import type { CoachCandidateSource } from "./coachingMarket.ts";

/**
 * Retired players who come back as coaches — the candidate source the coaching
 * market (`coachingMarket.ts`) calls once per offseason.
 *
 * Two separate jobs, deliberately apart:
 *
 * 1. **Evidence capture** (`recordRetireeEvidence`, mutating). `forgetOldRetirees`
 *    deletes a retiree's record a season after he leaves, so three-to-five seasons
 *    later the league could not say who he was. Just before that compaction
 *    (`compactRetired` / `forgetOldRetirees`, solo and online alike) the few facts
 *    needed are copied into `LeagueState.retireeEvidence`. Only elite retirees are
 *    kept, only what is really on file is recorded — an older save starts empty and
 *    fills as seasons pass; nothing is invented.
 * 2. **Candidate generation** (`retiredPlayerSource`, pure). Reads the evidence, the
 *    coaches and the permanent `coachSourcePlayerIds` ledger and returns `Coach`
 *    objects. It mutates nothing; the market owns insertion, the ledger,
 *    de-duplication and pruning. The ledger is the only "has he coached" memory:
 *    evidence is never flagged "entered".
 *
 * ## Timing (the delay is deliberate)
 * The market runs once per offseason with `ctx.season` = the season that just
 * ended. A player who retired at the end of season R is eligible when
 * `3 <= ctx.season - R <= 5`: three seasons off is the earliest he coaches, five
 * the last chance. (The first draft of the contract said "retired this season";
 * the requirement is the delay, and the contract now says so.) Solo and online
 * run the same market stage, so they agree by construction.
 *
 * ## Eligibility is not entry
 * Elite = Hall of Famer, or a MVP/OPOY/DPOY, or two All-Pro nods, or legacy
 * >= 55 — career evidence, not the diminished rating he retired at. Each eligible
 * retiree rolls once per market on his own stream (`ENTRY_BASE` by gap, nudged up
 * by legacy), then the caps apply: `ctx.need` per role (the market's requested
 * supply), `MAX_ENTRANTS_PER_SEASON`, `MAX_UNHIRED_RETIREES`.
 *
 * ## Quality
 * `ability = 74 + 4.5 * z(legacy) + 13 * noise`, clamped 35..99 — measured on the
 * real generated ratings in the tests. The coach model has one rating per role
 * and no potential, so none is invented.
 */

export const ELIGIBLE_GAP = { min: 3, max: 5 } as const;
/** Chance an eligible retiree starts coaching in a given season, by gap. */
export const ENTRY_BASE: Record<number, number> = { 3: 0.18, 4: 0.14, 5: 0.1 };
export const MAX_ENTRANTS_PER_SEASON = 3;
/** Retiree-origin coaches on the market at once; entry pauses above this. */
export const MAX_UNHIRED_RETIREES = 8;
export const ELITE_LEGACY = 55;
/** How long evidence is kept (one season past the last eligible year). */
export const EVIDENCE_KEEP_SEASONS = ELIGIBLE_GAP.max + 1;

export const QUALITY_MODEL = { mean: 74, legacySlope: 4.5, noiseSd: 13, legacyCentre: 55, legacySd: 12 } as const;

/** What survives of a retiree once his player record is compacted away. */
export interface RetireeEvidence {
  playerId: string;
  name: string;
  position: string;
  /** The season he retired (`Player.retired_season`). */
  retiredSeason: number;
  /** His age when the evidence was captured: the last age on file. */
  age: number;
  /** 0-100 career strength at capture (`legacyScore`). */
  legacy: number;
  hallOfFame: boolean;
}

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/** Career strength, 0-100, from the whole career rather than the final rating. */
export function legacyScore(s: LeagueState, p: Player): { legacy: number; elite: boolean; hallOfFame: boolean } {
  const peak = Math.max(p.career?.peak ?? 0, p.overall);
  const seasons = p.career?.seasons ?? 0;
  const allPro = (s.allPro ?? []).filter((a) => a.playerId === p.id).length;
  const major = (s.awards ?? []).filter(
    (a) => a.playerId === p.id && (a.award === "MVP" || a.award === "OPOY" || a.award === "DPOY"),
  ).length;
  const hallOfFame = (s.hallOfFame ?? []).some((h) => h.playerId === p.id);
  const legacy = clamp(
    clamp((peak - 70) / 29, 0, 1) * 40 +
      (Math.min(seasons, 15) / 15) * 15 +
      (Math.min(allPro, 6) / 6) * 20 +
      (Math.min(major, 3) / 3) * 20 +
      (hallOfFame ? 5 : 0),
    0,
    100,
  );
  const elite = hallOfFame || major >= 1 || allPro >= 2 || legacy >= ELITE_LEGACY;
  return { legacy: Math.round(legacy * 10) / 10, elite, hallOfFame };
}

/**
 * Evidence capture. Copies elite retirees still on file into
 * `state.retireeEvidence` and drops entries past their window. Idempotent: a
 * player already recorded is skipped (first capture wins). Call before
 * `compactRetired` / `forgetOldRetirees`; it reads only real player records, so
 * a save with no retirees on file simply records nothing.
 */
export function recordRetireeEvidence(s: LeagueState): void {
  const have = s.retireeEvidence ?? [];
  const known = new Set(have.map((r) => r.playerId));
  const fresh = Object.values(s.players)
    .filter((p) => p.retired && p.retired_season != null && !known.has(p.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const out = [...have];
  for (const p of fresh) {
    const { legacy, elite, hallOfFame } = legacyScore(s, p);
    if (!elite) continue;
    out.push({ playerId: p.id, name: p.name, position: p.position, retiredSeason: p.retired_season!, age: p.age, legacy, hallOfFame });
  }
  const kept = out.filter((r) => s.season - r.retiredSeason <= EVIDENCE_KEEP_SEASONS);
  if (kept.length || s.retireeEvidence) s.retireeEvidence = kept;
}

/**
 * A retiree's first coaching job, by playing position, best first.
 *
 * Every role is one the game already hires and simulates. He starts as the
 * position coach for his group (`COACH_POSITION_GROUPS`); a QB, RB, WR, TE or
 * lineman may instead start as offensive coordinator, a defender as defensive
 * coordinator, with a chance that grows with legacy. Kickers and punters only
 * ever coach special teams. Nobody starts as head coach or in the medical
 * staff. A coordinator pick falls back to the position role when the market
 * wants no more coordinators.
 */
export function rolesForRetiree(rec: Pick<RetireeEvidence, "position" | "legacy" | "hallOfFame">, roll: number): CoachRole[] {
  const group = coachRoleForPosition(rec.position);
  if (!group) return [];
  if (group === "ST") return ["ST"];
  const coordP = rec.hallOfFame ? 0.3 : rec.legacy >= 70 ? 0.15 : 0.05;
  if (roll < coordP) return [["QB", "RB", "OL", "WR"].includes(group) ? "OC" : "DC", group];
  return [group];
}

const pick = <T>(rng: Rng, list: readonly T[]): T => list[rng.int(0, list.length - 1)]!;
const unhired = (c: Coach): boolean => c.origin === "retiredPlayer" && c.team === null && c.status !== "retired";

/** `ratingOf`-compatible ability for a retiree: legacy-shaped mean, large independent spread. */
export function retireeAbility(legacy: number, noise: number): number {
  const z = clamp((legacy - QUALITY_MODEL.legacyCentre) / QUALITY_MODEL.legacySd, -2.5, 2.5);
  return clamp(Math.round(QUALITY_MODEL.mean + QUALITY_MODEL.legacySlope * z + QUALITY_MODEL.noiseSd * noise), 35, 99);
}

export const retiredCoachId = (playerId: string): string => `cp_${playerId}`;

function buildCoach(ctx: { season: number; seed: number }, rec: RetireeEvidence, role: CoachRole): Coach {
  const rng = new Rng(hash32("retiree-coach-ratings", ctx.seed, rec.playerId, ctx.season));
  const ability = retireeAbility(rec.legacy, rng.normal(0, 1));
  const coach: Coach = {
    id: retiredCoachId(rec.playerId),
    name: rec.name,
    role,
    team: null,
    contract: null,
    status: "active",
    origin: "retiredPlayer",
    sourcePlayerId: rec.playerId,
    sourcePosition: rec.position,
    sourceRetiredSeason: rec.retiredSeason,
    enteredSeason: ctx.season,
    age: clamp(rec.age + (ctx.season - rec.retiredSeason), 33, 62),
  };
  if (role === "OC") {
    coach.playCallIq = ability;
    coach.scheme = pick(rng, OFFENSE_SCHEMES);
    coach.tendencyPassRate = rng.int(48, 68);
  } else if (role === "DC") {
    coach.playCallIq = ability;
    coach.scheme = pick(rng, DEFENSE_SCHEMES);
    coach.tendencyBlitzRate = rng.int(18, 42);
  } else {
    coach.overall = ability;
  }
  return coach;
}

/**
 * The market's candidate source. Pure and deterministic from `(s, ctx)`: no
 * mutation, no clock, no dependence on iteration order (every draw is keyed by
 * seed, player id and season; ties break on id).
 */
export const retiredPlayerSource: CoachCandidateSource = (s, ctx) => {
  const evidence = s.retireeEvidence ?? [];
  if (!evidence.length) return [];
  const coaches = Object.values(s.coaches);
  const taken = new Set(s.coachSourcePlayerIds ?? []);
  for (const c of coaches) if (c.sourcePlayerId) taken.add(c.sourcePlayerId);
  const need = { ...ctx.need };
  let room = Math.min(
    MAX_ENTRANTS_PER_SEASON - coaches.filter((c) => c.origin === "retiredPlayer" && c.enteredSeason === ctx.season).length,
    MAX_UNHIRED_RETIREES - coaches.filter(unhired).length,
  );
  const drawn: { rec: RetireeEvidence; score: number; roll: number }[] = [];
  for (const rec of evidence) {
    const gap = ctx.season - rec.retiredSeason;
    if (gap < ELIGIBLE_GAP.min || gap > ELIGIBLE_GAP.max) continue;
    if (taken.has(rec.playerId) || s.coaches[retiredCoachId(rec.playerId)]) continue;
    const rng = new Rng(hash32("retiree-coach-entry", ctx.seed, rec.playerId, ctx.season));
    const p = (ENTRY_BASE[gap] ?? 0) * (0.8 + (0.4 * rec.legacy) / 100);
    const u = rng.random();
    const roll = rng.random();
    if (u < p) drawn.push({ rec, score: u / p, roll });
  }
  drawn.sort((a, b) => a.score - b.score || a.rec.playerId.localeCompare(b.rec.playerId));
  const out: Coach[] = [];
  for (const d of drawn) {
    if (room <= 0) break;
    const role = rolesForRetiree(d.rec, d.roll).find((r) => (need[r] ?? 0) > 0);
    if (!role) continue; // the market wants no coach of his kind this year; he may roll again next season
    need[role] -= 1;
    room -= 1;
    out.push(buildCoach(ctx, d.rec, role));
  }
  return out;
};
