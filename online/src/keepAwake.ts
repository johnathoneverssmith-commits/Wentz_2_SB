/**
 * A free server sleeps when nothing has come in for a while, which stops a betting book part-way (`betting/book.ts`). While, and
 * only while, a book has replays left, the server asks for its own public address (`RENDER_EXTERNAL_URL`, set by Render) on a
 * route that touches no database. One timer for every league.
 *
 * Bounded: after `GIVE_UP_MS` with no replay made, or with every ask failing, it stops asking until a replay is made again, so a
 * stuck book or a wrong address cannot hold the server up. NOT CONFIRMED against Render's documentation: that a request a service
 * makes to itself counts as inbound traffic (docs/POINTS_BETTING.md).
 */

/** Well inside the fifteen idle minutes after which a free service is spun down. */
export const PING_EVERY_MS = 10 * 60_000;
export const GIVE_UP_MS = 3 * 60 * 60_000;
const TICK_MS = 60_000;

/** What the book runner found: it made a replay, a book has replays left that it could not make, or no book has any left. */
export type BookState = "replayed" | "stuck" | "none";

export interface KeepAwake {
  note: (state: BookState) => void;
  /** asks for the address if it is due; the timer's own step */
  tick: () => Promise<void>;
  stop: () => void;
}

export function keepAwake(options: { url: string; ping?: (url: string) => Promise<boolean>; now?: () => number }): KeepAwake {
  const now = options.now ?? Date.now;
  const target = new URL("/ping", options.url).toString();
  const ping = options.ping ?? (async (url: string) => (await fetch(url, { signal: AbortSignal.timeout(20_000) })).ok);
  let pending = false;
  let progressAt = 0;
  /** when the asks began failing without one answer since, or null */
  let failingSince: number | null = null;
  let askedAt = -Infinity;
  const tick = async (): Promise<void> => {
    if (!pending || now() - askedAt < PING_EVERY_MS) return;
    // no replay for hours, or hours of asks nobody answered: stop (a replay ends the first; only the next book the second)
    if (now() - progressAt >= GIVE_UP_MS || (failingSince !== null && now() - failingSince >= GIVE_UP_MS)) return;
    askedAt = now();
    if (await ping(target).catch(() => false)) failingSince = null;
    else failingSince ??= askedAt;
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
  return {
    note(state) {
      if (state === "none") {
        pending = false;
        failingSince = null;
        return;
      }
      // a fresh spell of work starts the clock, and every replay restarts it
      if (!pending || state === "replayed") progressAt = now();
      pending = true;
    },
    tick,
    stop: () => clearInterval(timer),
  };
}
