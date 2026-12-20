import { createHash } from "node:crypto";

import type { GameResult, LeagueState, ReplayBook, ReplayPlayer, Player as UiPlayer } from "@/domain";
import { engineStamp } from "./engineStamp.js";
import { talentScaleOf } from "@/state/talentImpact.ts";

/**
 * Immutable simulation inputs, kept per league so a played game can always be replayed as it was played.
 *
 * A replay used to read today's rosters and depth chart and compare a fingerprint; once anything moved it was
 * refused. Now each game records `replayInputs` (season, talent scale, offense adjust, and a reference per side into
 * `LeagueState.replayBook`). The book is content-addressed: a player's rating line is stored once however many games
 * he dressed for, and a team's squad (roster order + depth chart) once per distinct state, so it grows with what
 * changes, not with the number of games. Staffs, plans, `sidelined`, `eventRatings` and the seed key are stored on
 * the game already and are not repeated here.
 *
 * Server-only. `privacyView.stripReplayInputs` removes the book and the per-game references from everything a client
 * receives; nothing here mutates anything but the league being simulated.
 */

const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 20);

function project(p: UiPlayer): ReplayPlayer {
  const out: ReplayPlayer = {
    id: p.id,
    name: p.name,
    position: p.position,
    age: p.age,
    years_pro: p.years_pro,
    overall: p.overall,
    attributes: { ...p.attributes },
    scheme_tags: [...p.scheme_tags],
  };
  if (p.potential !== undefined) out.potential = p.potential;
  return out;
}

/**
 * Record a team's rostered players and depth order as they stand, returning the reference to put on the game.
 * `all` is the exact list the simulation filters its squad from, in the order it was given.
 */
export function recordSquad(state: LeagueState, code: string, all: readonly UiPlayer[]): string {
  const book: ReplayBook = (state.replayBook ??= { players: {}, squads: {} });
  const refs: string[] = [];
  for (const p of all) {
    const proj = project(p);
    const key = digest(JSON.stringify(proj));
    if (!book.players[key]) book.players[key] = proj;
    refs.push(key);
  }
  const chart = state.depthChart[code] as Record<string, readonly string[]> | undefined;
  const d = chart ? Object.fromEntries(Object.entries(chart).map(([k, v]) => [k, [...v]])) : undefined;
  const squadKey = digest(JSON.stringify({ p: refs, d: d ?? null }));
  if (!book.squads[squadKey]) book.squads[squadKey] = d ? { p: refs, d } : { p: refs };
  return squadKey;
}

/** The inputs line a game stores. */
export function replayInputsOf(state: LeagueState, home: string, away: string): NonNullable<GameResult["replayInputs"]> {
  return { season: state.season, talentScale: talentScaleOf(state.config), offenseAdjust: state.offenseAdjust ?? 0, home, away, engine: engineStamp() };
}

/** A stored squad, or null when the book no longer holds it. */
export function squadOf(state: LeagueState, ref: string): { players: UiPlayer[]; depth: Record<string, readonly string[]> | undefined } | null {
  const sq = state.replayBook?.squads[ref];
  if (!sq) return null;
  const players: UiPlayer[] = [];
  for (const k of sq.p) {
    const p = state.replayBook!.players[k];
    if (!p) return null;
    players.push(p as unknown as UiPlayer);
  }
  return { players, depth: sq.d };
}

/**
 * Forget every input no game still held refers to: the games of this season (`state.games`) and the games kept in the
 * archive (`state.gameArchive`), which keep their inputs for exactly as long as the archive keeps them. Run after the
 * archive has been trimmed (a season's end, the preseason wipe), so an archived game that has been dropped takes its
 * squads with it and a squad only archived games use stays.
 */
export function pruneReplayBook(state: LeagueState): void {
  const book = state.replayBook;
  if (!book) return;
  const squads = new Set<string>();
  for (const g of [...state.games, ...(state.gameArchive ?? [])]) if (g.replayInputs) { squads.add(g.replayInputs.home); squads.add(g.replayInputs.away); }
  if (squads.size === 0) { delete state.replayBook; return; }
  const players = new Set<string>();
  for (const k of Object.keys(book.squads)) {
    if (!squads.has(k)) delete book.squads[k];
    else for (const p of book.squads[k]!.p) players.add(p);
  }
  for (const k of Object.keys(book.players)) if (!players.has(k)) delete book.players[k];
}
