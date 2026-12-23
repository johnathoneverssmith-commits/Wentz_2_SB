/**
 * Block lineups: lock-point availability, deterministic substitution, and the default lineup.
 *
 * One lineup per simulation block, applied to every NFL week of that block. Availability is
 * read ONLY from a `LockSnapshot` captured at the block's own checkpoint, from facts that are
 * public before the block's games are played:
 *   - the NFL schedule (byes),
 *   - the injury report at the start of the block (`LeagueState.injuryLedger.start`), and
 *   - the team a player is on.
 * Nothing in a block's own results can reach this module, so a substitution can never be made
 * with hindsight: a starter who is healthy at lock and then scores nothing, or is hurt in week
 * 2 of the block, is NOT replaced; the bye and the lock-time "out" designation are.
 */
import { STARTER_SLOTS, slotAccepts, type Lineup, type StarterSlot } from "./rules.js";

export interface LockSnapshot {
  /** the block's weeks */
  first: number;
  last: number;
  /** team each pool player was on at lock (absent: not on an NFL roster) */
  teamOf: Record<string, string>;
  /** weeks of the block each NFL team has no game */
  byes: Record<string, number[]>;
  /** players officially out at lock, with the longest projected absence in weeks counted from `first` */
  out: Record<string, number>;
  /**
   * Players whose name a teammate shares, so a box score cannot say whose statistics are whose (it is keyed by name).
   * Known at the checkpoint; treated as unavailable for the block rather than risk crediting the wrong man.
   */
  ambiguous?: string[];
}

export type Unavailable = "bye" | "out" | "no-team" | "ambiguous";

export function unavailableReason(snap: LockSnapshot, playerId: string, week: number): Unavailable | null {
  const team = snap.teamOf[playerId];
  if (!team) return "no-team";
  if (snap.ambiguous?.includes(playerId)) return "ambiguous";
  if (snap.byes[team]?.includes(week)) return "bye";
  const weeksOut = snap.out[playerId];
  if (weeksOut !== undefined && week - snap.first + 1 <= weeksOut) return "out";
  return null;
}

export interface SlotOutcome {
  slot: StarterSlot;
  /** who the lineup named */
  named: string;
  /** who actually scores this week (null: nobody) */
  playerId: string | null;
  substituted: boolean;
  /** why the named player did not play, or why the slot is empty */
  note: string | null;
}

const REASON_TEXT: Record<Unavailable, string> = {
  bye: "on a bye",
  out: "officially out at lineup lock",
  "no-team": "not on an NFL roster at lineup lock",
  ambiguous: "shares a name with a teammate, so his statistics cannot be told apart (nothing is guessed)",
};

/**
 * Who scores in each slot for one week.
 * Bench priority is the order of `lineup.bench`: for each unavailable starter, in slot order, the first
 * unused bench player who is available and eligible for THAT slot steps in. Nobody eligible: the slot is
 * empty and scores zero, with the reason recorded.
 */
export function resolveWeek(
  lineup: Lineup,
  positionOf: ReadonlyMap<string, string>,
  snap: LockSnapshot,
  week: number,
): SlotOutcome[] {
  const used = new Set<string>();
  const outcomes: SlotOutcome[] = [];
  for (const slot of STARTER_SLOTS) {
    const named = lineup.starters[slot];
    if (!named) {
      outcomes.push({ slot, named: "", playerId: null, substituted: false, note: "No player was set in this slot." });
      continue;
    }
    const why = unavailableReason(snap, named, week);
    if (!why) {
      used.add(named);
      outcomes.push({ slot, named, playerId: named, substituted: false, note: null });
      continue;
    }
    outcomes.push({ slot, named, playerId: null, substituted: false, note: `Starter ${REASON_TEXT[why]}.` });
  }
  // fill the gaps in slot order from the bench, in the owner's priority order
  for (const o of outcomes) {
    if (o.playerId || !o.named) continue;
    const sub = lineup.bench.find((id) => !used.has(id) && slotAccepts(o.slot, positionOf.get(id) ?? "") && !unavailableReason(snap, id, week));
    if (sub) {
      used.add(sub);
      o.playerId = sub;
      o.substituted = true;
      o.note = `${o.note} Replaced by the first eligible bench player.`;
    } else {
      o.note = `${o.note} No eligible bench player was available, so this slot scores 0.`;
    }
  }
  return outcomes;
}

export interface RosterPlayer {
  id: string;
  position: string;
  /** a public ranking value (higher is better); see ai.ts for what feeds it */
  value: number;
}

/** How many weeks of the block a player is expected to be available, from the lock snapshot only. */
export function availableWeeks(snap: LockSnapshot, playerId: string): number {
  let n = 0;
  for (let w = snap.first; w <= snap.last; w++) if (!unavailableReason(snap, playerId, w)) n++;
  return n;
}

/**
 * The deterministic default lineup: for each slot in order the highest `value x availability` eligible
 * player, then the bench in the same order. Ties break on player id so there is exactly one answer.
 * Used for AI managers, for a human on autopilot with no usable carried-over lineup, and as a suggestion.
 */
export function defaultLineup(players: readonly RosterPlayer[], snap: LockSnapshot): Lineup {
  const weeks = Math.max(1, snap.last - snap.first + 1);
  const score = (p: RosterPlayer) => p.value * (availableWeeks(snap, p.id) / weeks);
  const ranked = [...players].sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id));
  const used = new Set<string>();
  const starters: Partial<Record<StarterSlot, string>> = {};
  for (const slot of STARTER_SLOTS) {
    const pick = ranked.find((p) => !used.has(p.id) && slotAccepts(slot, p.position));
    if (pick) {
      starters[slot] = pick.id;
      used.add(pick.id);
    }
  }
  // bench priority: best expected contributor first, which keeps the most useful cover at the front
  const bench = ranked.filter((p) => !used.has(p.id)).map((p) => p.id);
  return { starters, bench };
}

/** A carried-over lineup is reusable if every player in it is still on the roster. */
export function carriedLineup(prev: Lineup | null, rosterIds: ReadonlySet<string>): Lineup | null {
  if (!prev) return null;
  const all = [...Object.values(prev.starters), ...prev.bench];
  if (all.length !== rosterIds.size) return null;
  return all.every((id) => id && rosterIds.has(id)) ? prev : null;
}
