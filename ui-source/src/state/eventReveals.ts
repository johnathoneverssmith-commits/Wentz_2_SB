import type { RandomEvent } from "@/domain";
import { EVENT_CHECKPOINTS } from "./randomEvents";
import type { LeagueState } from "@/domain";

/**
 * Which random-event cards this GM has clicked open on the home screen. A view preference kept in this browser, never
 * game state: it changes no outcome. The fortune shop reads it so it never tells a GM what a card still hides.
 */
const memory = new Map<string, Set<string>>();

export const revealKey = (leagueId: string | null, team: string): string => `events-revealed:${leagueId ?? "solo"}:${team}`;

export function revealedEvents(key: string): ReadonlySet<string> {
  let set = memory.get(key);
  if (!set) {
    set = new Set();
    try {
      for (const id of JSON.parse(localStorage.getItem(key) ?? "[]") as string[]) set.add(id);
    } catch {
      // no storage, or nothing readable in it: every card is face down again
    }
    memory.set(key, set);
  }
  return set;
}

export function rememberRevealed(key: string, ids: readonly string[]): void {
  const set = new Set([...revealedEvents(key), ...ids]);
  memory.set(key, set);
  try {
    // a few seasons of cards is plenty; the oldest ids are for checkpoints no screen shows any more
    localStorage.setItem(key, JSON.stringify([...set].slice(-1000)));
  } catch {
    // it is still remembered until the page is reloaded
  }
}

/** The checkpoint whose cards are on the home screen now: the latest one rolled this season. */
export function cardsCheckpoint(s: Pick<LeagueState, "season" | "randomEvents">) {
  return [...EVENT_CHECKPOINTS].reverse().find((c) => s.randomEvents?.rolls[`${s.season}|${c}`]);
}

/**
 * Of one team's events at one roll, those a screen other than the cards may name, and whether any are still face down.
 * A roll whose cards are no longer offered anywhere cannot be clicked open, so it is all shown.
 */
export function openedEvents(
  s: Pick<LeagueState, "season" | "randomEvents">,
  roll: string,
  events: readonly RandomEvent[],
  revealed: ReadonlySet<string>,
): { shown: RandomEvent[]; faceDown: boolean } {
  const onCards = roll === `${s.season}|${cardsCheckpoint(s)}`;
  const shown = onCards ? events.filter((e) => revealed.has(e.id)) : [...events];
  return { shown, faceDown: shown.length < events.length };
}
