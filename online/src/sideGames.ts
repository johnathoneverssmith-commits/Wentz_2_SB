/**
 * The two side games a league can play beside the NFL season: fantasy football and points betting.
 *
 * WHO DECIDES. Two switches, and both must be on for anything to happen:
 *   1. THE SERVER's (an operator's kill switch): `FANTASY_ENABLED` (on unless "0") and `BETTING_ENABLED=1` plus at least one market in
 *      `BETTING_MARKETS` (off unless set). Nothing in a league can override it.
 *   2. THE LEAGUE's, in `league_side_games`. A league made by `createOnlineLeague` gets a row, both ON unless its creator opted out.
 *      A league WITHOUT a row was made before this existed: its betting is OFF and its fantasy football is whatever its commissioner
 *      already did (`fantasy_leagues`). Nothing is ever switched on, enrolled or credited for it.
 *
 * The switches live beside the league document, never in it: changing one cannot move the league's version or unprepare a block.
 * This module only reads and writes the row; the rules about WHEN it may change are in `sideGamesService.ts`.
 */
import type pg from "pg";

import { bettingEnabled } from "./betting/config.js";

type Db = Pick<pg.Pool, "query">;

export interface SideGames {
  fantasy: boolean;
  betting: boolean;
  /** false: this league has no row (it predates the switches) */
  explicit: boolean;
}

export const NEW_LEAGUE_SIDE_GAMES = { fantasy: true, betting: true } as const;

/** Stages before a season's first regular-season block: the only time either side game may be switched on or off, or fantasy enrollment opened. */
export const BEFORE_SEASON_STAGES: ReadonlySet<string> = new Set([
  "setup", "fantasyDraft", "fantasyDraftSummary", "coachingDraft", "coachingDraftSummary", "freeAgency",
  "freeAgencySummary", "trainingCamp", "trainingCampResults", "hoodedFigureEncounter", "coachingHiring",
  "preseason", "leagueDevelopments",
]);

/** The operator's fantasy switch. `FANTASY_ENABLED=0` stops new enrollment and new drafts; a season already drafted plays to its end. */
export const fantasyEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.FANTASY_ENABLED !== "0";

export async function readSideGames(db: Db, leagueId: string): Promise<SideGames> {
  const r = await db.query<{ fantasy: boolean; betting: boolean }>(`SELECT fantasy, betting FROM league_side_games WHERE league_id = $1`, [leagueId]);
  return r.rows[0] ? { ...r.rows[0], explicit: true } : { fantasy: false, betting: false, explicit: false };
}

/** Sets one or both switches. A league without a row gets one, with the switch that was not named left at what no row means (off). */
export async function writeSideGames(db: Db, leagueId: string, patch: { fantasy?: boolean; betting?: boolean }, by: string): Promise<void> {
  await db.query(
    `INSERT INTO league_side_games (league_id, fantasy, betting, updated_by) VALUES ($1, COALESCE($2, FALSE), COALESCE($3, FALSE), $4)
     ON CONFLICT (league_id) DO UPDATE SET fantasy = COALESCE($2, league_side_games.fantasy), betting = COALESCE($3, league_side_games.betting), updated_by = $4, updated_at = now()`,
    [leagueId, patch.fantasy ?? null, patch.betting ?? null, by],
  );
}

/** Whether THIS league plays the betting game: the server's switch and the league's. No query at all while the server's is off. */
export async function bettingOnFor(db: Db, leagueId: string): Promise<boolean> {
  return bettingEnabled() && (await readSideGames(db, leagueId)).betting;
}
