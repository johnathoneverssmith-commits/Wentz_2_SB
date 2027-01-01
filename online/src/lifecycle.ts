import type { Server } from "node:http";

import { activeWriters, pool, refuseNewWrites, writersIdle } from "./db.js";
import { shutdownPreparation } from "./prepare.js";
import { closeSimPool } from "./simPool.js";
import { stopStepping } from "./stepRunner.js";
import { closeAllWatchers } from "./stream.js";

/**
 * Stopping without cutting anybody off mid-answer.
 *
 * A deploy sends SIGTERM. Node's default is to end at once: a press that was being played lost its connection with no
 * answer, and a GM could not tell whether it had gone through. Now, in order:
 *
 *  1. No league transaction starts any more: a new request, or one still waiting its turn, is told the server is
 *     restarting and that nothing was saved (503). Background preparation stops, streams close (clients reconnect).
 *  2. The transactions already running get `SHUTDOWN_GRACE_MS` to finish and answer.
 *  3. A simulation still running after that is stopped, which rolls its transaction back: "nothing was saved" is exact.
 *     A transaction that has already sent COMMIT is never interrupted here; it has the last few seconds to hear back, and
 *     if it does not the answer stays the commit-unknown one (`db.ts`), never "not saved".
 *  4. Connections and the database pool close, and the process ends.
 *
 * Render kills the process 30 s after SIGTERM by default, so the whole of this has to fit inside that.
 */
export const SHUTDOWN_GRACE_DEFAULT_MS = 20_000;
const UNWIND_MS = 4_000;
const CLOSE_MS = 2_000;

export function shutdownGraceMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SHUTDOWN_GRACE_MS;
  if (raw === undefined || raw === "") return SHUTDOWN_GRACE_DEFAULT_MS;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0 && n <= 280_000) return n;
  console.warn(`SHUTDOWN_GRACE_MS=${JSON.stringify(raw.slice(0, 20))} ignored: expected whole milliseconds from 0 to 280000; using ${SHUTDOWN_GRACE_DEFAULT_MS}`);
  return SHUTDOWN_GRACE_DEFAULT_MS;
}

const within = <T>(ms: number, work: Promise<T>): Promise<T | undefined> =>
  Promise.race([work, new Promise<undefined>((r) => setTimeout(r, ms, undefined))]);

/** Resolves with the process's exit code: 0 when every transaction ended, 1 when one had to be abandoned. */
export async function stopGracefully(server: Server, why: string, graceMs = shutdownGraceMs()): Promise<number> {
  const started = Date.now();
  const log = (event: Record<string, unknown>) => console.log(`lifecycle ${JSON.stringify({ ...event, ms: Date.now() - started })}`);
  log({ event: "stopping", why, writers: activeWriters(), graceMs });
  // a block being played ahead of its press stops here; its weeks and the press are in the database for the next server
  await within(CLOSE_MS, stopStepping());
  refuseNewWrites();
  shutdownPreparation();
  const closed = new Promise<void>((r) => server.close(() => r()));
  closeAllWatchers();
  server.closeIdleConnections();

  let idle = await writersIdle(graceMs);
  if (!idle) {
    log({ event: "simulations-stopped", writers: activeWriters() });
    closeSimPool();
    idle = await writersIdle(UNWIND_MS);
  }
  // the last answers are being written now
  server.closeIdleConnections();
  await within(CLOSE_MS, closed);
  server.closeAllConnections();
  closeSimPool();
  await within(CLOSE_MS, pool.end().catch(() => undefined));
  log({ event: "stopped", clean: idle, ...(idle ? {} : { abandoned: activeWriters() }) });
  return idle ? 0 : 1;
}
