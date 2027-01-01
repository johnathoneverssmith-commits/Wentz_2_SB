import type { LeagueState } from "@/domain";
import { engineStaffFor, type EngineStaff } from "@/state/coachScale.ts";
import { gamePlanFor } from "@/state/gamePlan.ts";

import type { Staff } from "../../src/engine/staff.js";

/**
 * The two franchises' HC/OC/DC for one game, in the engine's units.
 *
 * Online games never told the engine who was coaching either — the
 * calibrated coaching layer sat idle in every franchise game. Both sides or
 * neither: the engine gives the coaching layer to a game only as a pair.
 */
/**
 * The two teams' game plans for one game, in the engine's options, and as the
 * record kept on the stored result. A replay uses the *stored* plans: a GM
 * who changes their plan after a block was simulated must not change what
 * that block's games were.
 */
export function planPairOf(state: LeagueState, home: string, away: string) {
  const plans = { home: gamePlanFor(state, home), away: gamePlanFor(state, away) };
  return { homePlan: plans.home, awayPlan: plans.away, record: plans };
}

/**
 * The staffs a game is played with, as stored on its result.
 *
 * Staffs turn over every offseason (`state/coachingMarket.ts`) and a GM can
 * change one between blocks, and a replay re-derives the game from its seed
 * and rosters. Without this record the replay of a played game used the staff
 * of *today*, so it was another game — the same reason `plans` is kept.
 * Results from before this existed have none and replay with the live staff,
 * exactly as they always did.
 */
export function staffRecordOf(state: LeagueState, home: string, away: string): { home: EngineStaff; away: EngineStaff } {
  return { home: engineStaffFor(state, home), away: engineStaffFor(state, away) };
}

/** The staffs a replay plays with: the stored ones, or (an older result) today's. */
export function replayStaffPair(state: LeagueState, game: { homeTeam: string; awayTeam: string; staffs?: { home: EngineStaff; away: EngineStaff } }): { homeStaff: Staff; awayStaff: Staff } {
  return game.staffs
    ? { homeStaff: game.staffs.home as Staff, awayStaff: game.staffs.away as Staff }
    : staffPairOf(state, game.homeTeam, game.awayTeam);
}

export function staffPairOf(state: LeagueState, home: string, away: string): { homeStaff: Staff; awayStaff: Staff } {
  return {
    homeStaff: engineStaffFor(state, home) as Staff,
    awayStaff: engineStaffFor(state, away) as Staff,
  };
}
