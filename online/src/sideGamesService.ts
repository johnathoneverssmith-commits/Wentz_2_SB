/**
 * The commissioner's controls for the two side games, and what every GM sees of them (`sideGames.ts` holds the switches themselves).
 *
 * WHEN. Before the season's first regular-season block, and:
 *   - fantasy football until its draft starts (`enableFantasy` enforces it);
 *   - betting until the season's first betting draft opens.
 * After that a switch is fixed until the next preseason, so nobody's team, turn or points can be taken away mid-season.
 */
import type pg from "pg";

import type { LeagueState } from "@/domain";

import { blockBeingPlayed } from "./betting/close.js";
import { bettingEnabled, enabledMarkets } from "./betting/config.js";
import { checkActivation } from "./betting/prerequisites.js";
import { bettingAvailability } from "./betting/service.js";
import { ActionError, pool } from "./db.js";
import { enableFantasy } from "./fantasy/store.js";
import { fortuneEnabled, fortuneSwitch, refundDue } from "./fortune/store.js";
import { get, post, requireUser } from "./http.js";
import { BEFORE_SEASON_STAGES, fantasyEnabled, readSideGames, writeSideGames } from "./sideGames.js";

/** Whether this server can offer betting to a league at all: switched on, at least one market open, and its protections present. */
export async function bettingOnServer(): Promise<boolean> {
  return bettingEnabled() && enabledMarkets().size > 0 && (await checkActivation(null)).ok;
}

/** The two switches as a request may name them. Anything but true or false is refused rather than guessed. */
export function sideGamesPatch(raw: unknown): { fantasy?: boolean; betting?: boolean; fortune?: boolean } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ActionError("Say which side games are on or off.", 400);
  const out: { fantasy?: boolean; betting?: boolean; fortune?: boolean } = {};
  for (const [k, v] of Object.entries(raw)) {
    if ((k !== "fantasy" && k !== "betting" && k !== "fortune") || typeof v !== "boolean") throw new ActionError("Fantasy football, betting and the fortune shop can each be on or off.", 400);
    out[k] = v;
  }
  return out;
}

interface League {
  commissioner: string;
  season: number;
  stage: string;
  paused: boolean;
}

async function leagueFor(db: Pick<pg.Pool, "query">, leagueId: string, userId: string): Promise<League> {
  const r = await db.query<League & { member: boolean }>(
    `SELECT l.commissioner, s.season, s.stage, jsonb_typeof(s.state->'pause') = 'object' AS paused,
            (l.commissioner = $2 OR EXISTS (SELECT 1 FROM franchises f WHERE f.league_id = l.id AND f.user_id = $2 AND f.team_code NOT LIKE 'unclaimed:%')) AS member
       FROM leagues l JOIN league_state s ON s.league_id = l.id WHERE l.id = $1 AND l.archived_at IS NULL`,
    [leagueId, userId],
  );
  const row = r.rows[0];
  if (!row) throw new ActionError("No such league.", 404);
  if (!row.member) throw new ActionError("You are not a member of this league.", 403);
  return { ...row, paused: !!row.paused };
}

const TOO_LATE = "The season has started, so this is fixed until the next preseason.";
const PLAYING = "Games are being played right now. Try again when they are done.";

/** Why betting's switch cannot move now, or null. */
async function bettingFixed(db: Pick<pg.Pool, "query">, leagueId: string, lg: League): Promise<string | null> {
  if (!BEFORE_SEASON_STAGES.has(lg.stage)) return TOO_LATE;
  // a block still being played has not been judged yet: a switch moved now would count as if it had been there when it started
  if (await blockBeingPlayed(db, leagueId)) return "Games are being played right now. Try again when they are done.";
  const begun = await db.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND season = $2 LIMIT 1`, [leagueId, lg.season]);
  return begun.rowCount ? "This season's first betting draft has begun, so betting stays as it is until the next preseason." : null;
}

/** The fortune shop: off unless the server has it and the commissioner switched it on, before the season. */
async function fortuneView(leagueId: string, before: boolean) {
  const on = await fortuneSwitch(pool, leagueId);
  const available = fortuneEnabled();
  return { on, available, page: on && available, fixed: !before ? TOO_LATE : (await blockBeingPlayed(pool, leagueId)) ? PLAYING : null };
}

export async function sideGamesView(leagueId: string, userId: string) {
  const lg = await leagueFor(pool, leagueId, userId);
  const on = await readSideGames(pool, leagueId);
  const row = (await pool.query<{ status: string; season: number }>(`SELECT status, season FROM fantasy_leagues WHERE league_id = $1`, [leagueId])).rows[0];
  // an enrollment row follows the league into its season; any other row of another season is last season's
  const status = row && (row.season === lg.season || row.status === "enrollment") ? row.status : null;
  const before = BEFORE_SEASON_STAGES.has(lg.stage);
  const server = bettingEnabled();
  const avail = server && on.betting ? await bettingAvailability(leagueId) : null;
  const ready = server && on.betting ? avail!.ok : await bettingOnServer();
  const hasAccount = server && !!(await pool.query(`SELECT 1 FROM points_accounts WHERE league_id = $1 AND user_id = $2`, [leagueId, userId])).rowCount;
  const fixedBetting = await bettingFixed(pool, leagueId, lg);
  return {
    isCommissioner: lg.commissioner === userId,
    fantasy: {
      // a league whose commissioner switched it on before the switches existed has a competition and no row
      on: on.fantasy || status !== null,
      available: fantasyEnabled(),
      status,
      /** a competition ran in an earlier season and this one has not been opened: it never opens by itself, the commissioner does it */
      again: !!row && !status,
      fixed: status && status !== "enrollment" ? "The fantasy draft has started, so this is fixed for the season." : before ? null : TOO_LATE,
    },
    betting: {
      on: on.betting,
      available: ready,
      why: ready ? null : avail?.reason || "Points betting isn't available on this server yet. Nothing has been issued, and nothing waits for a betting draft.",
      /** whether this GM has a betting page worth opening: betting is open to the league, or they have points or bets to look at */
      page: (on.betting && ready) || hasAccount,
      fixed: fixedBetting,
    },
    fortune: await fortuneView(leagueId, before),
  };
}

/** Commissioner only. Each switch that is named is applied by itself, betting first; naming what is already so changes nothing. */
/**
 * The fortune shop's switch: before the season, and never while games are being played (the roll reads it). Held against an advance
 * by the league's row, as betting's is.
 */
async function setFortune(leagueId: string, userId: string, want: boolean): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL lock_timeout = '10s'`);
    await c.query(`SELECT 1 FROM league_state WHERE league_id = $1 FOR SHARE`, [leagueId]);
    const now = await leagueFor(c, leagueId, userId);
    if (now.commissioner !== userId) throw new ActionError("Only the commissioner can switch the fortune shop on or off.", 403);
    if ((await fortuneSwitch(c, leagueId)) !== want) {
      if (now.paused) throw new ActionError("The commissioner has paused this league, so nothing was changed. It resumes when they do.", 423);
      if (!BEFORE_SEASON_STAGES.has(now.stage)) throw new ActionError(TOO_LATE, 409);
      if (await blockBeingPlayed(c, leagueId)) throw new ActionError(PLAYING, 409);
      await c.query(
        `INSERT INTO league_side_games (league_id, fantasy, betting, fortune, updated_by) VALUES ($1, FALSE, FALSE, $2, $3)
         ON CONFLICT (league_id) DO UPDATE SET fortune = $2, updated_by = $3, updated_at = now()`,
        [leagueId, want, userId],
      );
      // nothing bought is left waiting on a shop that will not roll
      if (!want) await refundDue(c, leagueId, (await c.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state, true);
    }
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    if ((err as { code?: string } | null)?.code === "55P03") throw new ActionError("The league is busy right now. Nothing was saved; try again in a moment.", 503);
    throw err;
  } finally {
    c.release();
  }
}

export async function setSideGames(leagueId: string, userId: string, patch: { fantasy?: boolean; betting?: boolean; fortune?: boolean }) {
  const lg = await leagueFor(pool, leagueId, userId);
  if (lg.commissioner !== userId) throw new ActionError("Only the commissioner can switch fantasy football or betting on or off.", 403);
  if (patch.betting !== undefined) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL lock_timeout = '10s'`);
      // Against an advance (which holds this row FOR UPDATE), then against a betting draft being created (which holds the switch FOR SHARE).
      await c.query(`SELECT 1 FROM league_state WHERE league_id = $1 FOR SHARE`, [leagueId]);
      await c.query(`SELECT 1 FROM league_side_games WHERE league_id = $1 FOR UPDATE`, [leagueId]);
      const now = await leagueFor(c, leagueId, userId);
      if (now.commissioner !== userId) throw new ActionError("Only the commissioner can switch fantasy football or betting on or off.", 403);
      if ((await readSideGames(c, leagueId)).betting !== patch.betting) {
        if (now.paused) throw new ActionError("The commissioner has paused this league, so nothing was changed. It resumes when they do.", 423);
        const fixed = await bettingFixed(c, leagueId, now);
        if (fixed) throw new ActionError(fixed, 409);
        await writeSideGames(c, leagueId, { betting: patch.betting }, userId);
      }
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => undefined);
      if ((err as { code?: string } | null)?.code === "55P03") throw new ActionError("The league is busy right now. Nothing was saved; try again in a moment.", 503);
      throw err;
    } finally {
      c.release();
    }
  }
  if (patch.fortune !== undefined) await setFortune(leagueId, userId, patch.fortune);
  if (patch.fantasy !== undefined) await enableFantasy(leagueId, userId, patch.fantasy, true);
  return sideGamesView(leagueId, userId);
}

export function registerSideGameRoutes(): void {
  get("/leagues/:id/side-games", async (ctx) => sideGamesView(ctx.params.id!, requireUser(ctx).id));
  post("/leagues/:id/side-games", async (ctx) => {
    const patch = sideGamesPatch(ctx.body);
    if (!patch || Object.keys(patch).length === 0) throw new ActionError("Say which side game to switch on or off.", 400);
    return setSideGames(ctx.params.id!, requireUser(ctx).id, patch);
  });
}
