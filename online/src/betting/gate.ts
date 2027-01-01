/**
 * THE ADVANCEMENT GATE, the one rule for when betting holds a league up (owner-approved: "League should wait").
 *
 * In a league with betting on, a press that plays a block waits until that block's book is worked out AND its betting draft is
 * over. It holds while the odds are still being replayed (or wait for a GM to watch what was played), while a draft is due and
 * unopened, and while somebody is on the clock. The one way past is the commissioner's explicit skip (`closeBetting`): selections
 * already made stand, nothing more is offered for that block, and a block skipped before its draft opened has no draft and no
 * allowance. So an absent GM or a failed or slow book can never stall a season.
 *
 * It never holds: betting off for the server or the league, no market open, a season that started without betting, a missing
 * prerequisite, nobody seated who could bet, or a board that cannot be filled.
 *
 * The caller says whether THIS press plays the window's block; the draft that is due is opened first, before the league row is
 * locked (it needs its own connection), and under the lock a draft that is due and missing is a hold, never a pass. Everything
 * it reads is in the database, so a restart changes nothing.
 */
import type pg from "pg";

import type { LeagueState } from "@/domain";

import { pool, readLeague } from "../db.js";
import { bettingOnFor } from "../sideGames.js";
import { bookFor, unwatchedGms } from "./book.js";
import { BETTING_CONFIG } from "./config.js";
import { bettingDraftBlocks, closeDraftForAdvance } from "./draft.js";
import { onTheClock, type DraftCursor } from "./draftRules.js";
import { bettingAvailability, ensureWindowDraft } from "./service.js";
import { windowOf, type Window } from "./windows.js";

/** What the pre-step found. `window` is the window it looked at; `exempt` says that window has no draft to wait for. */
export interface DueDraft {
  on: boolean;
  window: string | null;
  exempt: boolean;
  /** why there is no draft yet, in words every GM may read (the book is not ready) */
  why?: string;
}

export const NO_DRAFT_DUE: DueDraft = { on: false, window: null, exempt: true };

const unfinished = (who: string): string => `The betting draft for this block isn't finished: ${who} is on the clock.`;

async function bookWait(leagueId: string, s: LeagueState, win: Window): Promise<string> {
  const waiting = unwatchedGms(s);
  if (waiting.length) return `The next block is waiting for betting: ${waiting.map((g) => g.name).join(", ")} still to watch the games already played. The odds are shown once everyone has.`;
  const book = await bookFor(leagueId, s, win);
  return `The next block is waiting for betting: the odds are being worked out (${book?.replays ?? 0} of ${BETTING_CONFIG.book.replays} replays).`;
}

/** BEFORE the league row is locked: opens the draft for the block the next press would play, if betting is on and it is due. */
export async function openDueDraft(leagueId: string, plays: (s: LeagueState) => boolean): Promise<DueDraft> {
  if (!(await bettingOnFor(pool, leagueId))) return NO_DRAFT_DUE;
  const loaded = await readLeague(leagueId);
  if (!loaded || loaded.state.pause || !plays(loaded.state)) return { on: true, window: null, exempt: false };
  const win = windowOf(loaded.state);
  if (!win) return { on: true, window: null, exempt: false };
  if (!(await bettingAvailability(leagueId)).ok) return { on: true, window: win.lockKey, exempt: true };
  const made = await ensureWindowDraft(leagueId, loaded.state, win);
  return {
    on: true,
    window: win.lockKey,
    exempt: made === "none" || made === "short",
    ...(made === "pending" ? { why: await bookWait(leagueId, loaded.state, win) } : {}),
  };
}

/**
 * UNDER the league lock, in the advance's own transaction, only when the press would play the window's block. Holding: returns
 * the sentence saying what is waited for, or null when nothing holds the press. `closing` (the commissioner's skip): ends any
 * open draft and returns what was cut off, for the league's log, or null when nothing was.
 */
export async function draftHold(c: pg.PoolClient, leagueId: string, state: LeagueState, due: DueDraft, closing = false): Promise<string | null> {
  if (!due.on) return null;
  const win = windowOf(state);
  if (!win) return null;
  const onClock = closing ? await closeDraftForAdvance(c, leagueId, win.lockKey) : await bettingDraftBlocks(c, leagueId, win.lockKey);
  if (onClock) return closing ? `closing the betting draft with ${onClock} still on the clock` : unfinished(onClock);
  if (due.exempt && due.window === win.lockKey) return null;
  const there = await c.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win.lockKey]);
  if (there.rowCount) return null;
  if (closing) return "skipping this block's betting before its draft opened";
  return (due.window === win.lockKey && due.why) || "The betting draft for this block hasn't opened yet. Try again in a moment.";
}

/** What any GM is shown: what the next block is waiting for, or null. The same rule as the hold, read without a lock. */
export async function bettingWait(leagueId: string, plays: (s: LeagueState) => boolean): Promise<string | null> {
  const due = await openDueDraft(leagueId, plays);
  if (!due.on || due.exempt || !due.window) return null;
  if (due.why) return due.why;
  const row = (await pool.query<{ status: string; cursor: DraftCursor }>(`SELECT status, cursor FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, due.window])).rows[0];
  const at = row?.status === "open" ? onTheClock(row.cursor) : null;
  if (!at) return null;
  const who = (await pool.query<{ name: string }>(`SELECT name FROM users WHERE id = $1`, [at.user])).rows[0]?.name ?? "a GM";
  return unfinished(who);
}
