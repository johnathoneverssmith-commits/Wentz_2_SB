import type { Coach, CoachRole, LeagueState, Player } from "@/domain";
import { DEFENSE_SCHEMES, OFFENSE_SCHEMES, coachRoleForPosition } from "@/domain";
import { Rng } from "@/sim/rng";
import { hash32 } from "@/sim/leagueDna/streams";

/**
 * Retired players who come back as coaches.
 *
 * Each offseason a few elite players who retired three to five seasons ago
 * take a first coaching job. They enter the open coach market
 * (`state.coaches`, `team: null`) and nothing here assigns them to a team:
 * hiring, contracts and the carousel stay where they were.
 *
 * ## The history problem
 * `forgetOldRetirees` deletes a retiree from `state.players` a season after he
 * leaves, so the league cannot look three to five seasons back at players. A
 * small durable `retireeLedger` fixes that: `recordRetirements` copies a
 * retiree's career evidence into it the offseason he is still on file. It
 * never invents history. A save from before this feature has an empty ledger;
 * it records whoever is still on file at the first call and the window fills
 * as seasons pass.
 *
 * ## Eligibility (gap = state.season - retiredSeason, at the call)
 * - the retiree was elite: Hall of Famer, or a MVP/OPOY/DPOY, or two All-Pro
 *   nods, or legacy score >= 55 (see `legacyScore`; not the rating he retired
 *   at, which is the diminished one);
 * - 3 <= gap <= 5. Three years is the gap year(s) a player takes before
 *   coaching; five is the last chance, after which he stays a retiree;
 * - his position maps to a coaching role (`roleForRetiree`);
 * - he has not entered before, and has not been considered this season.
 *
 * Eligible is not entered: each candidate rolls once per season, on his own
 * seeded stream (`ENTRY_BASE`, a little higher for greater legacies), then the
 * league-wide caps apply (`MAX_ENTRANTS_PER_SEASON`, `MAX_UNHIRED_RETIREES`).
 *
 * ## Quality
 * `ability = 74 + 4.5 * z(legacy) + 13 * noise` — about r = 0.33 between a
 * player's legacy and his coaching rating, with the same spread as the
 * generated market (sd ~14). Legacy shifts the mean by about +/-7 points across
 * the elite range; noise decides the rest, so a Hall of Famer can be a 55 and
 * a 55-legacy player an 88. The coach model has one rating (no potential), so
 * none is invented.
 */

export const ELIGIBLE_GAP = { min: 3, max: 5 } as const;
/** Chance an eligible retiree starts coaching in a given season, by gap. */
export const ENTRY_BASE: Record<number, number> = { 3: 0.18, 4: 0.14, 5: 0.1 };
export const MAX_ENTRANTS_PER_SEASON = 3;
/** Retiree-origin coaches on the market at once; entry pauses above this. */
export const MAX_UNHIRED_RETIREES = 8;
export const ELITE_LEGACY = 55;
/** How long a ledger entry is kept (one season past the last eligible year). */
export const LEDGER_KEEP_SEASONS = ELIGIBLE_GAP.max + 1;

export const QUALITY_MODEL = { mean: 74, legacySlope: 4.5, noiseSd: 13, legacyCentre: 75, legacySd: 10 } as const;

/** One retiree's career evidence, kept after his player record is forgotten. */
export interface RetireeRecord {
  playerId: string;
  name: string;
  position: string;
  retiredSeason: number;
  legacy: number;
  elite: boolean;
  hallOfFame: boolean;
  /** The season he was considered last; stops a repeat call re-rolling. */
  consideredSeason?: number;
  /** Set once he becomes a coach; never generated twice. */
  enteredSeason?: number;
}

/** Stored on `Coach.origin`: who he was and when he came back. */
export interface CoachOrigin {
  kind: "retired_player";
  playerId: string;
  playingPosition: string;
  retiredSeason: number;
  enteredSeason: number;
  legacy: number;
}

/**
 * Until the shared schemas gain these fields (proposed in the contract), they
 * ride on the existing objects as optional extras: JSON saves keep them and
 * every existing reader ignores them.
 */
export type RetireeCoach = Coach & { origin?: CoachOrigin };
export type LeagueWithLedger = LeagueState & { retireeLedger?: RetireeRecord[] };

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
 * Copies this offseason's retirees' evidence into the ledger and drops
 * entries past their window. Call before `forgetOldRetirees`. Idempotent.
 * Only elite retirees are kept: nobody else can ever be eligible.
 */
export function recordRetirements(state: LeagueState): void {
  const s = state as LeagueWithLedger;
  const ledger = (s.retireeLedger ??= []);
  const known = new Set(ledger.map((r) => r.playerId));
  const fresh = Object.values(s.players)
    .filter((p) => p.retired && p.retired_season != null && !known.has(p.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const p of fresh) {
    const { legacy, elite, hallOfFame } = legacyScore(s, p);
    if (!elite) continue;
    ledger.push({
      playerId: p.id,
      name: p.name,
      position: p.position,
      retiredSeason: p.retired_season!,
      legacy,
      elite,
      hallOfFame,
    });
  }
  s.retireeLedger = ledger.filter((r) => s.season - r.retiredSeason <= LEDGER_KEEP_SEASONS);
}

/**
 * A retiree's first coaching job, by playing position.
 *
 * Every mapping uses roles the game already hires and simulates. He starts as
 * the position coach for his group (`COACH_POSITION_GROUPS`); a QB, RB, WR,
 * TE or lineman can instead start as offensive coordinator, a defender as
 * defensive coordinator, with a chance that grows with legacy. Kickers and
 * punters only ever coach special teams. Nobody starts as head coach or in
 * the medical staff.
 */
export function roleForRetiree(rec: Pick<RetireeRecord, "position" | "legacy" | "hallOfFame">, roll: number): CoachRole | null {
  const group = coachRoleForPosition(rec.position);
  if (!group) return null;
  if (group === "ST") return "ST";
  const coordP = rec.hallOfFame ? 0.3 : rec.legacy >= 70 ? 0.15 : 0.05;
  if (roll < coordP) return ["QB", "RB", "OL", "WR"].includes(group) ? "OC" : "DC";
  return group;
}

/** Retiree-origin coaches nobody has hired. */
export function unhiredRetireeCoaches(s: LeagueState): Coach[] {
  return (Object.values(s.coaches) as RetireeCoach[]).filter((c) => c.origin?.kind === "retired_player" && c.team === null);
}

const pick = <T>(rng: Rng, list: readonly T[]): T => list[rng.int(0, list.length - 1)]!;

function buildCoach(s: LeagueState, rec: RetireeRecord, role: CoachRole): RetireeCoach {
  const rng = new Rng(hash32("retiree-coach-ratings", s.seed ?? 0, rec.playerId, s.season));
  const z = clamp((rec.legacy - QUALITY_MODEL.legacyCentre) / QUALITY_MODEL.legacySd, -2.5, 2.5);
  const ability = clamp(
    Math.round(QUALITY_MODEL.mean + QUALITY_MODEL.legacySlope * z + QUALITY_MODEL.noiseSd * rng.normal(0, 1)),
    35,
    99,
  );
  const coach: RetireeCoach = {
    id: `rc_${rec.playerId}`,
    name: rec.name,
    role,
    team: null,
    contract: null,
    origin: {
      kind: "retired_player",
      playerId: rec.playerId,
      playingPosition: rec.position,
      retiredSeason: rec.retiredSeason,
      enteredSeason: s.season,
      legacy: rec.legacy,
    },
  };
  if (role === "OC") {
    coach.playCallIq = ability;
    coach.scheme = pick(rng, OFFENSE_SCHEMES);
    coach.tendencyPassRate = rng.int(40, 70);
  } else if (role === "DC") {
    coach.playCallIq = ability;
    coach.scheme = pick(rng, DEFENSE_SCHEMES);
    coach.tendencyBlitzRate = rng.int(15, 45);
  } else {
    coach.overall = ability;
  }
  return coach;
}

/**
 * Generates this season's retiree coaches into the open market.
 *
 * Deterministic: a candidate's roll depends only on the league seed, his id
 * and the season, so ordering, repeated calls and save/load change nothing.
 * Idempotent per season. Returns the coaches added.
 */
export function generateRetireeCoaches(state: LeagueState): Coach[] {
  const s = state as LeagueWithLedger;
  const ledger = s.retireeLedger ?? [];
  const room = Math.min(
    MAX_ENTRANTS_PER_SEASON - (Object.values(s.coaches) as RetireeCoach[]).filter((c) => c.origin?.enteredSeason === s.season).length,
    MAX_UNHIRED_RETIREES - unhiredRetireeCoaches(s).length,
  );
  const entrants: { rec: RetireeRecord; score: number; roll: number }[] = [];
  for (const rec of ledger) {
    const gap = s.season - rec.retiredSeason;
    if (gap < ELIGIBLE_GAP.min || gap > ELIGIBLE_GAP.max) continue;
    if (rec.enteredSeason != null || rec.consideredSeason === s.season) continue;
    if (s.coaches[`rc_${rec.playerId}`]) continue;
    const rng = new Rng(hash32("retiree-coach-entry", s.seed ?? 0, rec.playerId, s.season));
    const p = (ENTRY_BASE[gap] ?? 0) * (0.8 + (0.4 * rec.legacy) / 100);
    const u = rng.random();
    const roll = rng.random();
    rec.consideredSeason = s.season;
    if (u < p) entrants.push({ rec, score: u / p, roll });
  }
  entrants.sort((a, b) => a.score - b.score || a.rec.playerId.localeCompare(b.rec.playerId));
  const added: Coach[] = [];
  for (const e of entrants) {
    if (added.length >= Math.max(0, room)) {
      e.rec.consideredSeason = undefined; // capped out, not rejected: he may be drawn again when there is room
      continue;
    }
    const role = roleForRetiree(e.rec, e.roll);
    if (!role) continue;
    const coach = buildCoach(s, e.rec, role);
    s.coaches[coach.id] = coach;
    e.rec.enteredSeason = s.season;
    added.push(coach);
  }
  return added;
}

/**
 * The one call for the rollover: record this season's retirees, then
 * generate. Place it after `commitRetirements` and before `forgetOldRetirees`.
 */
export function runRetireeCoachEntry(s: LeagueState): Coach[] {
  recordRetirements(s);
  return generateRetireeCoaches(s);
}
