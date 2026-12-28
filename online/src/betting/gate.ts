/**
 * THE ADVANCEMENT GATE, both halves of it.
 *
 * Ordinary advancement waits for the betting draft of the block the press would simulate (owner-approved, see `draft.ts`). Two things
 * used to let a block be played with its draft skipped, without a word:
 *   - the draft row was made only when somebody opened the betting page, and a press found "no draft" and carried on;
 *   - the presses that leave `midseasonDepthChart` and `leagueDevelopments` play a block too, and were not gated at all, while the press
 *     that ENTERS the trade deadline, which plays nothing, was (that window is meant to stay open through the deadline).
 * So the caller says whether THIS press plays the window's block, the draft that is due is opened first, before the league row is
 * locked (it needs its own connection), and under the lock a draft that is due and missing is a refusal, never a pass.
 *
 * What does NOT hold a league up: betting off for the server or the league, no market open, a missing prerequisite, or a board that
 * cannot be filled. In each of those there is no draft and no allowance, and the betting page says why.
 */
import type pg from "pg";

import type { LeagueState } from "@/domain";

import { ActionError, pool, readLeague } from "../db.js";
import { bettingOnFor } from "../sideGames.js";
import { bettingDraftBlocks, closeDraftForAdvance } from "./draft.js";
import { bettingAvailability, ensureWindowDraft } from "./service.js";
import { windowOf } from "./windows.js";

/** What the pre-step found. `window` is the window it looked at; `exempt` says why that window has no draft to wait for. */
export interface DueDraft {
  on: boolean;
  window: string | null;
  exempt: boolean;
}

export const NO_DRAFT_DUE: DueDraft = { on: false, window: null, exempt: true };

/** BEFORE the league row is locked: opens the draft for the block the next press would play, if betting is on and it is not open yet. */
export async function openDueDraft(leagueId: string, plays: (s: LeagueState) => boolean): Promise<DueDraft> {
  if (!(await bettingOnFor(pool, leagueId))) return NO_DRAFT_DUE;
  const loaded = await readLeague(leagueId);
  if (!loaded || loaded.state.pause || !plays(loaded.state)) return { on: true, window: null, exempt: false };
  const win = windowOf(loaded.state);
  if (!win) return { on: true, window: null, exempt: false };
  if (!(await bettingAvailability(leagueId)).ok) return { on: true, window: win.lockKey, exempt: true };
  return { on: true, window: win.lockKey, exempt: (await ensureWindowDraft(leagueId, loaded.state, win)) !== "open" };
}

/**
 * UNDER the league lock, in the advance's own transaction, only when the press would play the window's block. Returns the name of the GM
 * on the clock when the draft holds the press (or, with `closing`, who was cut off), null when nothing holds it. Throws when a draft
 * is due and does not exist: the league moved between the two halves, so the press is simply sent again.
 */
export async function draftHold(c: pg.PoolClient, leagueId: string, state: LeagueState, due: DueDraft, closing = false): Promise<string | null> {
  if (!due.on) return null;
  const win = windowOf(state);
  if (!win) return null;
  if (closing) return closeDraftForAdvance(c, leagueId, win.lockKey);
  const onClock = await bettingDraftBlocks(c, leagueId, win.lockKey);
  if (onClock) return onClock;
  if (due.exempt && due.window === win.lockKey) return null;
  const there = await c.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win.lockKey]);
  if (!there.rowCount) throw new ActionError("The betting draft for this block hasn't opened yet, so nothing was advanced. Try again in a moment.", 409);
  return null;
}
