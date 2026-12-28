/**
 * Server-sent events: how an open tab hears that the league moved.
 *
 * Without this a client has two bad options. Poll every few seconds and most
 * requests hand back a league nobody changed — eight GMs each re-downloading
 * a multi-megabyte document to learn nothing. Or don't poll, and a GM sits
 * on a trade screen for ten minutes after the offer they're looking at was
 * withdrawn.
 *
 * So the server tells them. The frame is deliberately small: a version
 * number and the one-line summaries of what happened. It is *not* the league
 * — pushing a whole `LeagueState` down an idle connection every time
 * somebody signs a punter would be worse than the polling it replaces. The
 * client compares versions and pulls if it cares.
 *
 * Two things deliver a change, and both are here on purpose:
 *
 *   - An in-process hook fires the instant a `withLeague` transaction
 *     commits. This is the path that actually runs, and it is immediate.
 *   - A slow poll of `league_state.version` covers the case the hook can't
 *     see: a second server process, or the migration/admin console, changing
 *     a league this process is watching. It costs one small indexed query
 *     every few seconds *only while somebody is watching*, regardless of how
 *     many watchers there are.
 *
 * `LISTEN`/`NOTIFY` would replace the second one and is the more elegant
 * answer, but it wants a dedicated connection with its own reconnect story.
 * For a league where the interesting events are hours apart, a five-second
 * floor on cross-process news is not a real cost, and this has no moving
 * parts to get wrong.
 */
import type { ServerResponse } from "node:http";

import { userById } from "./auth.js";
import { onLeagueCommit, pool } from "./db.js";
import { feed } from "./inbox.js";
import { onPlaying, playingNow } from "./stepRunner.js";

/**
 * How often to check for changes this process didn't make itself.
 *
 * One process serves the league, and its own commits — actions and the
 * deadline sweep alike — reach watchers at once (`onLeagueCommit`). Every
 * five seconds a query went to the database for as long as any GM had a tab
 * open, which on a hosted free tier keeps the database from ever sleeping and
 * spends its compute allowance on a safety net.
 */
const POLL_MS = Number(process.env.STREAM_POLL_MS ?? 30_000);
/** Comment frames, so proxies and load balancers don't reap an idle stream. */
const HEARTBEAT_MS = 25_000;

interface Watcher {
  res: ServerResponse;
  userId: string;
  /** When the session cookie that opened this stream was issued; a later password change ends the stream. */
  issuedAt?: number | undefined;
  /** The session's token id, so logging that session out ends this stream alone. */
  jti?: string | undefined;
}

interface Watched {
  watchers: Set<Watcher>;
  /** Highest event id already sent, so a change only ships what's new. */
  lastEventId: number;
  /** Last version this process announced, to suppress repeats. */
  lastVersion: string;
}

const watched = new Map<string, Watched>();
let ticker: NodeJS.Timeout | null = null;

function frame(res: ServerResponse, event: string, data: unknown): void {
  // one `\n\n` terminates a frame; anything less and the client buffers
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * One league's broadcasts run one after another. Two commits a moment apart
 * (a CPU sweep right behind a GM's move) both read the feed from the same
 * `lastEventId` and sent the same events twice — and the slower one could
 * land second with the *older* version, which every tab took as news and
 * re-downloaded the league for.
 */
const chains = new Map<string, Promise<void>>();

function broadcast(leagueId: string, version: string): Promise<void> {
  const next = (chains.get(leagueId) ?? Promise.resolve()).then(() => broadcastNow(leagueId, version));
  const settled = next.catch(() => {});
  chains.set(leagueId, settled);
  void settled.then(() => {
    if (chains.get(leagueId) === settled) chains.delete(leagueId);
  });
  return next;
}

/** Send one league's news to everyone watching it. */
async function broadcastNow(leagueId: string, version: string): Promise<void> {
  const w = watched.get(leagueId);
  if (!w || w.watchers.size === 0) return;
  // (versions only grow; an older one here is a slow poll behind a commit)
  if (w.lastVersion === version || Number(version) < Number(w.lastVersion)) return;
  w.lastVersion = version;

  // the summaries are the nicety; the version is the news. If the feed read
  // fails we still tell the client something moved rather than nothing.
  const fresh = await feed(leagueId, w.lastEventId)
    .then((rows) => rows.reverse())
    .catch(() => []);
  for (const e of fresh) w.lastEventId = Math.max(w.lastEventId, Number(e.id));

  const payload = {
    version,
    events: fresh.map((e) => ({
      id: e.id,
      kind: e.kind,
      summary: e.summary,
      teamCode: e.teamCode,
      at: e.at,
    })),
  };
  for (const watcher of w.watchers) frame(watcher.res, "change", payload);
}

/** The cross-process safety net; runs only while something is watched. */
async function poll(): Promise<void> {
  const ids = [...watched.keys()];
  if (ids.length === 0) return;
  const rows = await pool.query<{ league_id: string; version: string }>(
    `SELECT league_id, version FROM league_state WHERE league_id = ANY($1)`,
    [ids],
  );
  for (const row of rows.rows) await broadcast(row.league_id, row.version);
}

function startTicker(): void {
  if (ticker) return;
  ticker = setInterval(() => void poll().catch(() => {}), POLL_MS);
  ticker.unref();
}

function stopTicker(): void {
  if (ticker && watched.size === 0) {
    clearInterval(ticker);
    ticker = null;
  }
}

// The fast path. A commit in this process reaches watchers immediately;
// the poll above exists for the commits that happen somewhere else.
onLeagueCommit((leagueId, version) => void broadcast(leagueId, version).catch(() => {}));

// A block being played week by week (stepRunner.ts): how far along, to everybody waiting for it. Never a result.
onPlaying((leagueId, playing) => {
  for (const watcher of watched.get(leagueId)?.watchers ?? []) frame(watcher.res, "playing", { playing });
});

/**
 * Register one already-open response as a watcher.
 *
 * Split out from `openStream` because everything interesting about a stream
 * — who gets a frame, what counts as a repeat, what happens when the last
 * watcher leaves — is decided here and needs no database to decide.
 * `openStream` is only the part that has to ask Postgres where the league
 * currently is.
 *
 * Returns the close function; the caller wires it to whatever means the
 * client went away.
 */
export function attachWatcher(
  res: ServerResponse,
  leagueId: string,
  userId: string,
  seed: { version: string; lastEventId: number },
  session?: { issuedAt: number; jti?: string },
): () => void {
  let entry = watched.get(leagueId);
  if (!entry) {
    entry = { watchers: new Set(), lastEventId: seed.lastEventId, lastVersion: seed.version };
    watched.set(leagueId, entry);
  }
  const watcher: Watcher = { res, userId, issuedAt: session?.issuedAt, jti: session?.jti };
  entry.watchers.add(watcher);
  startTicker();

  // `retry` is the browser's reconnect delay; EventSource handles the rest
  res.write(`retry: 3000\n\n`);
  frame(res, "hello", { version: seed.version });
  const playing = playingNow(leagueId);
  if (playing) frame(res, "playing", { playing });

  const beat = setInterval(() => {
    res.write(`: ping\n\n`);
    // an open stream used to be checked once, at the door: a password change, a seat taken away by another process or a
    // session that had expired kept receiving the league's news. Re-ask the database each beat.
    void stillAllowed(watcher, leagueId).then((ok) => {
      if (!ok) res.end();
    }, () => undefined);
  }, HEARTBEAT_MS);
  beat.unref();

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    const w = watched.get(leagueId);
    if (!w) return;
    w.watchers.delete(watcher);
    if (w.watchers.size === 0) watched.delete(leagueId);
    stopTicker();
  };
  res.on("close", close);
  return close;
}

/**
 * Attach one client to one league's stream.
 *
 * Returns once the stream is open. The response stays open until the client
 * goes away, which is the point — so the caller must not write to it after.
 */
export async function openStream(
  res: ServerResponse,
  leagueId: string,
  userId: string,
  onClose: (fn: () => void) => void,
  session?: { issuedAt: number; jti?: string },
): Promise<void> {
  // both reads happen before the headers go out, so a database failure is
  // still a plain JSON error rather than a half-open stream
  const current = await pool.query<{ version: string }>(
    `SELECT version FROM league_state WHERE league_id = $1`,
    [leagueId],
  );
  const top = await pool.query<{ max: string | null }>(
    `SELECT max(id) AS max FROM events WHERE league_id = $1`,
    [leagueId],
  );

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    // nginx buffers text/* by default, which would hold every frame back
    "x-accel-buffering": "no",
  });

  onClose(
    attachWatcher(res, leagueId, userId, {
      version: current.rows[0]?.version ?? "0",
      lastEventId: Number(top.rows[0]?.max ?? 0),
    }, session),
  );
}

/** Whether this stream's session and membership still hold: password not changed since the cookie was issued, still in the league, league not archived. */
async function stillAllowed(watcher: Watcher, leagueId: string): Promise<boolean> {
  if (watcher.issuedAt !== undefined && !(await userById(watcher.userId, watcher.issuedAt, watcher.jti))) return false;
  const rows = await pool.query(
    `SELECT 1 FROM leagues l
      WHERE l.id = $1 AND l.archived_at IS NULL
        AND (l.commissioner = $2 OR EXISTS (SELECT 1 FROM franchises f WHERE f.league_id = l.id AND f.user_id = $2))`,
    [leagueId, watcher.userId],
  );
  return rows.rows.length > 0;
}

/** Close every open stream whose session or membership no longer holds (all leagues this process serves, or one). */
export async function revalidateWatchers(leagueId?: string): Promise<number> {
  let closed = 0;
  for (const [id, w] of [...watched]) {
    if (leagueId && id !== leagueId) continue;
    for (const watcher of [...w.watchers]) {
      if (await stillAllowed(watcher, id)) continue;
      watcher.res.end();
      closed += 1;
    }
  }
  return closed;
}

/** The server is stopping (`lifecycle.ts`): every stream ends, and each client reconnects to whatever answers next. */
export function closeAllWatchers(): void {
  for (const w of watched.values()) for (const watcher of [...w.watchers]) watcher.res.end();
}

/** One session logged out: its streams end now (other processes catch it at their next heartbeat, via the revocation table). */
export function closeWatchersOfSession(jti: string): number {
  let closed = 0;
  for (const w of watched.values()) {
    for (const watcher of [...w.watchers]) {
      if (watcher.jti !== jti) continue;
      watcher.res.end();
      closed += 1;
    }
  }
  return closed;
}

/** A password changed: the streams that user holds open in this process end now (other processes catch it at their next heartbeat). */
export function closeWatchersOf(userId: string): number {
  let closed = 0;
  for (const w of watched.values()) {
    for (const watcher of [...w.watchers]) {
      if (watcher.userId !== userId) continue;
      watcher.res.end();
      closed += 1;
    }
  }
  return closed;
}

/**
 * Close the streams of anyone no longer in the league — a seat reopened, a
 * GM who left, a league archived. The stream checks membership when it
 * opens and never again, so they went on receiving the league's news.
 */
export async function pruneWatchers(leagueId: string): Promise<number> {
  const w = watched.get(leagueId);
  if (!w || w.watchers.size === 0) return 0;
  const rows = await pool.query<{ user_id: string }>(
    `SELECT f.user_id FROM franchises f JOIN leagues l ON l.id = f.league_id
      WHERE f.league_id = $1 AND f.user_id IS NOT NULL AND l.archived_at IS NULL
     UNION
     SELECT commissioner FROM leagues WHERE id = $1 AND archived_at IS NULL`,
    [leagueId],
  );
  const members = new Set(rows.rows.map((r) => r.user_id));
  let closed = 0;
  for (const watcher of [...w.watchers]) {
    if (members.has(watcher.userId)) continue;
    watcher.res.end();
    closed += 1;
  }
  return closed;
}

/** How many clients this process is holding open, for tests and diagnostics. */
export function watcherCount(leagueId?: string): number {
  if (leagueId) return watched.get(leagueId)?.watchers.size ?? 0;
  let n = 0;
  for (const w of watched.values()) n += w.watchers.size;
  return n;
}

/** Deliver a change to watchers directly, as a commit in this process does. */
export async function announce(leagueId: string, version: string): Promise<void> {
  await broadcast(leagueId, version);
}
