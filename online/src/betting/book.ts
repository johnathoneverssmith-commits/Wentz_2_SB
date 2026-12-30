/**
 * The simulating book's storage and its background work. For each open betting window it replays the window's first week
 * `BETTING_CONFIG.book.replays` times (`bookSim.ts`), one replay at a time in the simulation worker and only while that worker is
 * idle, saving after every one, so a restart carries on. Prices are read from the finished replays (`bookPrice.ts`).
 *
 * A team whose public roster changes after the replays began has its games suspended and the book starts again, so a price is
 * never offered on a roster that no longer exists.
 */
import { createHash, randomBytes } from "node:crypto";

import type { LeagueState } from "@/domain";
import { checkpointRevealedFor, checkpointRolled, EVENT_CHECKPOINTS } from "@/state/randomEvents.ts";
import { revealedWeek } from "@/state/reveal.ts";

import { pool, readLeague } from "../db.js";
import { bettingOnFor } from "../sideGames.js";
import { runBookReplay, simIdle } from "../simPool.js";
import type { BookScores } from "./bookPrice.js";
import { BOOK_STAGES, bookKey, publicCopy } from "./bookSim.js";
import { BETTING_CONFIG } from "./config.js";
import { windowOf, type Window } from "./windows.js";

/** The server prices game markets from replays unless it is set to the old linear model, which fails the pass bar. */
export const simulatingBook = (env: NodeJS.ProcessEnv = process.env): boolean => env.BETTING_BOOK !== "linear";

export interface Book {
  week: number;
  done: boolean;
  replays: number;
  needed: number;
  scores: BookScores;
  /** teams whose roster is no longer the one that was replayed */
  changed: ReadonlySet<string>;
}

/**
 * Whether some human GM has not yet watched a game already played, or cannot yet see a checkpoint's events. A block's injuries
 * (and a preseason's, which carry into the season) are written to the players the moment it is simulated, so until everyone has
 * seen them the book neither replays nor quotes: its lines would tell a GM what happened, and lines worked out without them
 * would hand an edge to whoever has watched.
 */
export const waitingOnViewers = (s: LeagueState): boolean => unwatchedGms(s).length > 0;

export function unwatchedGms(s: LeagueState): LeagueState["gms"] {
  const gms = s.gms.filter((g) => g.isHuman && g.teamCode);
  return gms.filter((g) => {
    const reveal = (phase: "PRE" | "REG") => revealedWeek(s, g.id, phase);
    return (
      s.games.some((x) => x.played && (x.phase === "PRE" || x.phase === "REG") && x.week > reveal(x.phase)) ||
      EVENT_CHECKPOINTS.some((cp) => checkpointRolled(s, s.season, cp) && !checkpointRevealedFor(s, g.id, s.season, cp, reveal))
    );
  });
}

/** What a game's result depends on that can change while a window is open, as one short mark per team. */
export function rosterMarks(s: LeagueState): Record<string, string> {
  const by: Record<string, string[]> = {};
  for (const p of Object.values(s.players)) {
    if (p.retired || p.free_agent || !s.teams[p.nfl_team]) continue;
    (by[p.nfl_team] ??= []).push(`${p.id}:${p.overall}:${p.injury_status?.status ?? ""}:${p.holdout === p.nfl_team ? "h" : ""}`);
  }
  return Object.fromEntries(Object.entries(by).map(([t, ids]) => [t, createHash("sha256").update(ids.sort().join("|")).digest("hex").slice(0, 16)]));
}

interface Row {
  week: number;
  secret: Buffer;
  replays: number;
  rosters: Record<string, string>;
  scores: BookScores;
}

const rowOf = async (leagueId: string, windowKey: string): Promise<Row | undefined> =>
  (await pool.query<Row>(`SELECT week, secret, replays, rosters, scores FROM betting_books WHERE league_id = $1 AND window_key = $2`, [leagueId, windowKey])).rows[0];

/** The window's book as it stands, or null before its first replay and while anyone has something left to watch. */
export async function bookFor(leagueId: string, s: LeagueState, win: Window): Promise<Book | null> {
  if (waitingOnViewers(s)) return null;
  const row = await rowOf(leagueId, win.lockKey);
  if (!row) return null;
  const now = rosterMarks(s);
  const changed = new Set(Object.keys(now).filter((t) => now[t] !== row.rosters[t]));
  const needed = BETTING_CONFIG.book.replays;
  return { week: row.week, done: row.replays >= needed, replays: row.replays, needed, scores: row.scores, changed };
}

/** One replay of one window's book. Returns whether there is more to do. */
export async function advanceBook(leagueId: string): Promise<boolean> {
  if (!(await bettingOnFor(pool, leagueId))) return false;
  const loaded = await readLeague(leagueId);
  if (!loaded) return false;
  const s = loaded.state;
  const win = windowOf(s);
  if (!win || s.pause || !BOOK_STAGES.has(s.stage) || waitingOnViewers(s)) return false;
  const marks = rosterMarks(s);
  let row = await rowOf(leagueId, win.lockKey);
  const drafted = !!(await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win.lockKey])).rowCount;
  const stale = !!row && Object.keys(marks).some((t) => marks[t] !== row!.rosters[t]);
  // a roster moved: replay again from nothing. Once the board is frozen its lines stay, and the changed teams' games are suspended
  if (!row || (stale && !drafted)) {
    row = { week: win.firstWeek, secret: randomBytes(32), replays: 0, rosters: marks, scores: {} };
    await pool.query(
      `INSERT INTO betting_books (league_id, window_key, week, secret, rosters) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (league_id, window_key) DO UPDATE SET week = $3, secret = $4, rosters = $5, replays = 0, scores = '{}'::jsonb, updated_at = now()`,
      [leagueId, win.lockKey, row.week, row.secret, JSON.stringify(marks)],
    );
  }
  if (row.replays >= BETTING_CONFIG.book.replays) return false;
  const games = await runBookReplay({ text: JSON.stringify(publicCopy(s)), week: row.week, key: bookKey(row.secret, row.replays).toString("hex") });
  for (const g of games) (row.scores[g.game] ??= []).push(g.home, g.away);
  await pool.query(`UPDATE betting_books SET replays = $3, scores = $4, updated_at = now() WHERE league_id = $1 AND window_key = $2 AND replays = $5 AND secret = $6`, [
    leagueId,
    win.lockKey,
    row.replays + 1,
    JSON.stringify(row.scores),
    row.replays,
    row.secret,
  ]);
  return row.replays + 1 < BETTING_CONFIG.book.replays;
}

/**
 * The server's background loop: one replay at a time, for one league after another, only while the worker is idle. `ready` says
 * whether betting can open here at all (switches, markets). Returns the stop function.
 */
export function startBookRunner(ready: (leagueId: string) => Promise<boolean>, everyMs = 5_000): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout;
  const again = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void pass(), ms);
    timer.unref();
  };
  const pass = async () => {
    let more = false;
    try {
      if (simulatingBook() && simIdle()) {
        const ids = (await pool.query<{ league_id: string }>(`SELECT g.league_id FROM league_side_games g JOIN leagues l ON l.id = g.league_id WHERE g.betting AND l.archived_at IS NULL ORDER BY g.league_id`)).rows;
        for (const { league_id } of ids) {
          if (!(await ready(league_id))) continue;
          if (await advanceBook(league_id)) {
            more = true;
            break;
          }
        }
      }
    } catch (err) {
      console.error("betting book: a replay failed; trying again shortly", err instanceof Error ? err.message : err);
    }
    // a short breath between replays leaves the event loop and the database to people
    again(more ? 250 : everyMs);
  };
  again(everyMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
