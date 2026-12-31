/**
 * The simulating book's storage and its background work. For each open betting window it replays the window's first week
 * `bookReplays` times (`config.ts`; `bookSim.ts`), one replay at a time in the simulation worker and only while that worker is
 * idle, saving after every one, so a restart carries on. Prices are read from the finished replays (`bookPrice.ts`).
 *
 * The work starts as soon as the rosters are there to replay, before GMs have watched what was played; nothing of it is read
 * (`bookFor`) until every one of them has. A team whose public roster changes before the board is frozen has only its own game
 * replayed again; afterwards that game is suspended. So a price is never offered on a roster that no longer exists.
 */
import { createHash, randomBytes } from "node:crypto";

import type { LeagueState } from "@/domain";
import { seasonShape } from "@/state/leagueFormat.ts";
import { checkpointRevealedFor, checkpointRolled, EVENT_CHECKPOINTS } from "@/state/randomEvents.ts";
import { revealedWeek } from "@/state/reveal.ts";
import { inSegmentAdvance } from "@/state/seasonSegments.ts";

import { pool, readLeague } from "../db.js";
import type { BookState } from "../keepAwake.js";
import { bettingOnFor } from "../sideGames.js";
import { runBookReplay, simIdle } from "../simPool.js";
import type { BookScores } from "./bookPrice.js";
import { talentScaleOf } from "@/state/talentImpact.ts";
import { BOOK_STAGES, bookKey, publicCopy } from "./bookSim.js";
import { bookReplays } from "./config.js";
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
export const replaysNeeded = (s: LeagueState): number => bookReplays(talentScaleOf(s.config));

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

/** How many samples every game has: the book's progress, and what it is done by. */
const samples = (scores: BookScores): number => {
  const all = Object.values(scores);
  return all.length ? Math.min(...all.map((x) => x.length / 2)) : 0;
};

/**
 * Whether the next press from here (after at most a few) plays the window's block. Inside the regular season only a segment
 * advance does: with the trade deadline still ahead, the rosters that will play the block do not exist yet.
 */
export const bookable = (s: LeagueState): boolean => BOOK_STAGES.has(s.stage) && (s.stage !== "regularSeason" || inSegmentAdvance(s, seasonShape(s)));

/**
 * The window's book as it stands, or null before its first replay and while anyone has something left to watch. The ONLY read of
 * a book that serves anything (lines, odds, progress, suspensions, the draft): the replays may exist long before it answers.
 */
export async function bookFor(leagueId: string, s: LeagueState, win: Window): Promise<Book | null> {
  if (waitingOnViewers(s)) return null;
  const row = await rowOf(leagueId, win.lockKey);
  if (!row) return null;
  const now = rosterMarks(s);
  const changed = new Set(Object.keys(now).filter((t) => now[t] !== row.rosters[t]));
  const needed = replaysNeeded(s);
  const have = samples(row.scores);
  return { week: row.week, done: have >= needed, replays: Math.min(have, needed), needed, scores: row.scores, changed };
}

/** One replay of one window's book. Returns whether there is more to do; a replay that finishes the book returns false. */
export async function advanceBook(leagueId: string): Promise<boolean> {
  if (!(await bettingOnFor(pool, leagueId))) return false;
  const loaded = await readLeague(leagueId);
  if (!loaded) return false;
  const s = loaded.state;
  const win = windowOf(s);
  if (!win || s.pause || !bookable(s)) return false;
  const marks = rosterMarks(s);
  let row = await rowOf(leagueId, win.lockKey);
  const drafted = !!(await pool.query(`SELECT 1 FROM betting_drafts WHERE league_id = $1 AND window_key = $2`, [leagueId, win.lockKey])).rowCount;
  const moved = row ? Object.keys(marks).filter((t) => marks[t] !== row!.rosters[t]) : [];
  if (!row) {
    row = { week: win.firstWeek, secret: randomBytes(32), replays: 0, rosters: marks, scores: {} };
    await pool.query(`INSERT INTO betting_books (league_id, window_key, week, secret, rosters) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [leagueId, win.lockKey, row.week, row.secret, JSON.stringify(marks)]);
  } else if (moved.length && !drafted) {
    // a roster moved: that team's game starts again from nothing, the others keep their samples. `replays` goes on counting, so
    // no game is ever given the same dice twice. (Once the board is frozen its lines stay and the changed games are suspended.)
    for (const game of Object.keys(row.scores)) if (game.split(":").slice(1).some((t) => moved.includes(t))) row.scores[game] = [];
    row.rosters = marks;
    await pool.query(`UPDATE betting_books SET rosters = $3, scores = $4, updated_at = now() WHERE league_id = $1 AND window_key = $2 AND replays = $5`, [leagueId, win.lockKey, JSON.stringify(marks), JSON.stringify(row.scores), row.replays]);
  }
  const needed = replaysNeeded(s);
  if (samples(row.scores) >= needed) return false;
  const short = Object.keys(row.scores).filter((g) => row!.scores[g]!.length / 2 < needed);
  const only = short.length && short.length < Object.keys(row.scores).length ? short : undefined;
  const games = await runBookReplay({ text: JSON.stringify(publicCopy(s)), week: row.week, key: bookKey(row.secret, row.replays).toString("hex"), ...(only ? { only } : {}) });
  for (const g of games) (row.scores[g.game] ??= []).push(g.home, g.away);
  await pool.query(`UPDATE betting_books SET replays = $3, scores = $4, updated_at = now() WHERE league_id = $1 AND window_key = $2 AND replays = $5 AND secret = $6`, [
    leagueId,
    win.lockKey,
    row.replays + 1,
    JSON.stringify(row.scores),
    row.replays,
    row.secret,
  ]);
  return samples(row.scores) < needed;
}

/**
 * The server's background loop: one replay at a time, for one league after another, only while the worker is idle. `ready` says
 * whether betting can open here at all (switches, markets). `note` hears how each pass went (`keepAwake.ts`), except a pass the
 * busy worker put off, which says nothing either way. Returns the stop function.
 */
export function startBookRunner(ready: (leagueId: string) => Promise<boolean>, everyMs = 5_000, note: (state: BookState) => void = () => {}): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout;
  const again = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void pass(), ms);
    timer.unref();
  };
  const pass = async () => {
    let more = false;
    let failed = false;
    try {
      if (simulatingBook() && simIdle()) {
        const ids = (await pool.query<{ league_id: string }>(`SELECT g.league_id FROM league_side_games g JOIN leagues l ON l.id = g.league_id WHERE g.betting AND l.archived_at IS NULL ORDER BY g.league_id`)).rows;
        for (const { league_id } of ids) {
          // one league's fault must not keep the next one's book from being worked out
          const worked = await ready(league_id).then((ok) => ok && advanceBook(league_id)).catch((err: unknown) => {
            console.error(`betting book: league ${league_id}: a replay failed; trying again shortly`, err instanceof Error ? err.message : err);
            failed = true;
            return false;
          });
          if (worked) {
            more = true;
            break;
          }
        }
        note(more ? "replayed" : failed ? "stuck" : "none");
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
