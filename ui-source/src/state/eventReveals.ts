import type { RandomEvent } from "@/domain";
import { EVENT_CHECKPOINTS } from "./randomEvents";
import type { LeagueState } from "@/domain";

/**
 * Which random-event cards this GM has clicked open on the events screen. A view preference kept in this browser, never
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

/** The checkpoint whose cards are on the events screen now: the latest one rolled this season. */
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

/**
 * Whether the latest cards still belong to the part of the season the league is in. After that they are old news: the
 * events screen does not open on its own for them (it is still in the menu until the season turns over).
 */
export function cardsAreCurrent(s: Pick<LeagueState, "season" | "randomEvents" | "stage" | "tradeDeadline">): boolean {
  switch (cardsCheckpoint(s)) {
    case "preseason":
      return (s.stage === "regularSeason" && !s.tradeDeadline) || s.stage === "leagueDevelopments";
    case "deadline":
      return s.stage.startsWith("tradeDeadline") || s.stage.startsWith("midseason") || (s.stage === "regularSeason" && !!s.tradeDeadline);
    case "season":
      return s.stage === "playoffs" || s.stage.startsWith("endOfSeason");
    default:
      return false;
  }
}

/** The name a checkpoint's one automatic showing is remembered by: this league, team, season and checkpoint. */
export function eventsShownKey(s: Pick<LeagueState, "season" | "randomEvents" | "seed">, leagueId: string | null, team: string): string {
  return `events-shown:${leagueId ?? `solo-${s.seed ?? 0}`}:${team}:${s.season}|${cardsCheckpoint(s)}`;
}

const shownHere = new Set<string>();

export function eventsShown(key: string): boolean {
  if (shownHere.has(key)) return true;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function rememberEventsShown(key: string): void {
  shownHere.add(key);
  try {
    localStorage.setItem(key, "1");
  } catch {
    // remembered until the page is reloaded
  }
}
