/**
 * The betting draft's rules, pure: no database, no clock, no randomness beyond a seeded hash.
 *
 * PROVISIONAL (awaiting owner approval, see docs/POINTS_BETTING.md "The betting draft"): the order, the rounds, the
 * completion rule and the absence policy below. The OFFERING IDENTITY rules are the approved recommendation: a selection
 * claims exactly the one side of the one line it names, never a larger market.
 */
import { createHash } from "node:crypto";

import type { Leg } from "./rules.js";
import { gameKey } from "./rules.js";

/** Picks each human may make per window (a pass ends their participation). PROVISIONAL. */
export const DRAFT_ROUNDS = 3;

/**
 * The exact thing one selection claims: `<kind>|<subject>|<line>|<side>`. Two legs with the same key are the same offering.
 * Moneyline/spread/total: the game, the number it was quoted at, and the side. Futures: the market and the team.
 */
export function offeringKey(leg: Pick<Leg, "kind" | "game" | "team" | "line" | "side">): string {
  if (leg.game) return [leg.kind, gameKey(leg.game.week, leg.game.home, leg.game.away), leg.line ?? "", leg.side ?? ""].join("|");
  return [leg.kind, leg.team ?? "", "", ""].join("|");
}

/**
 * The market an offering belongs to, for the ONE rule that spans offerings: nobody may hold both sides of the same market
 * (any two moneyline sides of a game, any spread lines of a game, over and under of a game). Futures have no opposite side.
 */
export function marketKey(leg: Pick<Leg, "kind" | "game" | "team">): string | null {
  return leg.game ? `${leg.kind}|${gameKey(leg.game.week, leg.game.home, leg.game.away)}` : null;
}

/** Every offering a slip claims (a single bet claims one; a parlay claims each of its legs, all or none). */
export const claimsOf = (legs: readonly Leg[]): string[] => [...new Set(legs.map(offeringKey))];

const hashOf = (s: string): number => createHash("sha256").update(s).digest().readUInt32BE(0);

/**
 * The order of the FIRST round: seeded per league and window for the preseason window (no table yet), and worst record
 * first (catch-up) for every later window. `table` is the league table best-first, `teamOf` maps a user to their team.
 * Later rounds snake: round 2 runs the other way.
 */
export function draftOrder(users: readonly string[], leagueId: string, windowKey: string, table: readonly string[] | null, teamOf: ReadonlyMap<string, string>): string[] {
  const seeded = [...users].sort((a, b) => hashOf(`${leagueId}|${windowKey}|${a}`) - hashOf(`${leagueId}|${windowKey}|${b}`) || a.localeCompare(b));
  if (!table || table.length === 0) return seeded;
  const rank = (u: string): number => {
    const t = teamOf.get(u);
    const i = t ? table.indexOf(t) : -1;
    return i < 0 ? -1 : i;
  };
  // worst record first = highest table index first; ties and unknowns keep their seeded order
  return seeded.map((u, i) => ({ u, i })).sort((a, b) => rank(b.u) - rank(a.u) || a.i - b.i).map((x) => x.u);
}

export interface DraftCursor {
  order: string[];
  /** 0-based position within the current round's pass over the order */
  turn: number;
  round: number;
  /** users who passed (or were passed for) and take no further turns this window */
  done: string[];
  /** picks made so far per user */
  picks: Record<string, number>;
}

/** Who holds the turn: the next user in snake order who has not finished. Null: the draft is over. */
export function onTheClock(cur: DraftCursor): { user: string; round: number; turn: number } | null {
  const n = cur.order.length;
  if (!n) return null;
  let round = cur.round;
  let turn = cur.turn;
  for (let guard = 0; guard < n * (DRAFT_ROUNDS + 1) + 1; guard++) {
    if (round > DRAFT_ROUNDS) return null;
    if (turn >= n) {
      round++;
      turn = 0;
      continue;
    }
    const u = round % 2 === 1 ? cur.order[turn]! : cur.order[n - 1 - turn]!;
    if (!cur.done.includes(u) && (cur.picks[u] ?? 0) < DRAFT_ROUNDS) return { user: u, round, turn };
    turn++;
  }
  return null;
}

/** The cursor after the user on the clock acts (a pick or a pass). */
export function afterTurn(cur: DraftCursor, action: "pick" | "pass"): DraftCursor {
  const at = onTheClock(cur);
  if (!at) return cur;
  const picks = { ...cur.picks };
  const done = [...cur.done];
  if (action === "pick") {
    picks[at.user] = (picks[at.user] ?? 0) + 1;
    if (picks[at.user]! >= DRAFT_ROUNDS) done.push(at.user);
  } else done.push(at.user);
  return { ...cur, round: at.round, turn: at.turn + 1, picks, done };
}

/** The draft is complete when nobody is left on the clock (every human passed or used their picks) or the board is empty. */
export const isComplete = (cur: DraftCursor, boardEmpty = false): boolean => boardEmpty || onTheClock(cur) === null;
