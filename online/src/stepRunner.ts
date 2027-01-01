import { randomUUID } from "node:crypto";

import type { LeagueState } from "@/domain";

import type { BlockJob } from "./blockJobs.js";
import { ActionError, pool } from "./db.js";
import { holdPreparation, holdsPrepared, joinRunning, standDown } from "./prepare.js";
import type { PreparedDelta } from "./prepareCore.js";
import { isSimulationLimitError, runStep, SimulationTimeoutError } from "./simPool.js";
import { pieceLabel, piecesOf } from "./stepCore.js";

/**
 * Playing a block of games AHEAD of the transaction that commits it, one week at a time (`stepCore.ts`).
 *
 * THE IDEA. A press that needs a block not already prepared used to simulate all of it inside its own transaction. On a
 * small host that ran past every limit, saved nothing, and did the same again on the next press. Now the transaction finds
 * out what it needs, rolls back, and lets go of the league. The weeks are played here, each saved to `block_runs` as it
 * finishes. Then the same action runs again from the start, under the row lock, finds the block played from exactly the
 * document it holds (the fingerprint `prepare.ts` uses), and commits it whole. There is still one writer, the ordinary
 * transaction, and a block is still committed once or not at all.
 *
 * WHAT IS KEPT. The league as it stands after the last finished week, compressed, one row per league, with the fingerprint
 * it was computed from. A restart, a host that fell asleep or a week that ran out of time costs that week and no more.
 * Background preparation saves to the same row, so weeks it finished before the press are not played again. The row holds
 * results nobody has seen: no route reads its `data`, and nothing about it but a count is ever sent to a client.
 *
 * WHILE IT RUNS the league is SEALED: the press was made with the plans as they stood, so a change to a simulation input is
 * refused (423) until the games are done, as it used to wait behind the lock. Anything else (watching results, reading)
 * carries on. The seal is a time in the row, renewed while the run lives, so one whose server died lapses by itself.
 *
 * THE PRESS IS KEPT TOO (`press`), so that if the server stops half-way, the next one finishes what a GM started
 * (`resumePresses`). It goes through the same checks as a first press, under the lock, including the checkpoint it names.
 */

/** Renewed all the while a run lives, however long a week takes; a seal left by a server that died lapses this soon. */
const SEAL_SECONDS = 90;
const RENEW_MS = 20_000;
/** How long to wait for background preparation that is already playing this very block. */
const JOIN_LIMIT_MS = 10 * 60_000;
/** A whole block may take this long, waiting included. */
const RUN_LIMIT_MS = 30 * 60_000;
/** How often one week may run out of time before the run gives up (keeping the weeks before it). */
const TRIES_PER_PIECE = 3;
const BUSY_WAIT_MS = 2_000;
/** A press older than this is not finished on anybody's behalf. */
const PRESS_MAX_AGE = "1 hour";

export type Press =
  | { kind: "ready"; gmId: string; stage: string; checkpoint?: string | undefined; seat: { leagueId: string; userId: string; teamCode: string; gmId: string } }
  | { kind: "force"; userId: string; stage?: string | undefined; checkpoint?: string | undefined; closeBetting: boolean };

/** What the waiting screens are told: how far along, never what happened. */
export interface Playing {
  done: number;
  total: number;
  /** the piece being played now */
  label: string;
}

/** Thrown by the transaction when it needs a block nobody has played yet; `withLeague` catches it. */
export class BlockNotPlayed extends Error {
  constructor(readonly fingerprint: string, readonly state: LeagueState, readonly jobs: BlockJob[]) {
    super("the block this needs has not been played yet");
  }
}

export interface Run {
  leagueId: string;
  fingerprint: string;
  owner: string;
  pieces: BlockJob[];
  done: number;
  /** callers waiting for it, then committing it: the last to leave closes it */
  users: number;
  delta?: PreparedDelta;
  stop: (why: Error) => void;
  stopped: Promise<never>;
  finished: Promise<void>;
  renew?: NodeJS.Timeout;
}

let on = false;
let stopping = false;
const runs = new Map<string, Run>();
/** presses being finished after a restart: between two rows there is a moment with nothing else to show for them */
const resuming = new Set<string>();
/** why the last run for a league ended without moving it, for the screen that was told to wait */
const failures = new Map<string, string>();
const listeners = new Set<(leagueId: string, playing: Playing | null) => void>();

const RESTARTING = "The server is restarting. The games played so far are kept, and the league moves on by itself once it is back.";

export function steppingOn(): boolean {
  return on && !stopping;
}
/** The server turns this on at startup, `STEP_BLOCKS=off` leaves it off: every block is then played inside its transaction, as before. */
export function startStepping(env: Record<string, string | undefined> = process.env): boolean {
  on = !["off", "0", "false", "no", "disabled"].includes((env.STEP_BLOCKS ?? "").toLowerCase());
  stopping = false;
  return on;
}

function log(event: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.log(`block-step ${JSON.stringify(event)}`);
}

export function onPlaying(fn: (leagueId: string, playing: Playing | null) => void): void {
  listeners.add(fn);
}
const describe = (r: Run): Playing => ({ done: r.done, total: r.pieces.length, label: pieceLabel(r.pieces[Math.min(r.done, r.pieces.length - 1)]!) });
function tell(leagueId: string): void {
  const run = runs.get(leagueId);
  for (const fn of listeners) fn(leagueId, run ? describe(run) : null);
}
/** The block this process is playing for a league, if any. */
export function playingNow(leagueId: string): Playing | null {
  const run = runs.get(leagueId);
  return run ? describe(run) : null;
}
/** The same, wherever it is being played, or still owed after a restart. `failed` says why the last one did not move the league. */
export async function playingAnywhere(leagueId: string): Promise<{ playing: Playing | null; failed?: string }> {
  const here = playingNow(leagueId);
  if (here) return { playing: here };
  if (resuming.has(leagueId)) return { playing: { done: 0, total: 1, label: "the next games" } };
  const row = (
    await pool.query<{ done: number; total: number }>(
      `SELECT done, total FROM block_runs WHERE league_id = $1 AND (sealed_until > now() OR (press IS NOT NULL AND press_at > now() - interval '${PRESS_MAX_AGE}'))`,
      [leagueId],
    )
  ).rows[0];
  if (row) return { playing: { ...row, label: "the next games" } };
  const failed = failures.get(leagueId);
  return { playing: null, ...(failed ? { failed } : {}) };
}
export function noteFailure(leagueId: string, why: string): void {
  failures.set(leagueId, why);
  if (failures.size > 200) failures.delete(failures.keys().next().value!);
}

/** Weeks finished by background preparation, kept so neither a restart nor the press has to play them again. */
export async function saveProgress(leagueId: string, fingerprint: string, done: number, total: number, data: Uint8Array): Promise<void> {
  const run = runs.get(leagueId);
  if (run?.fingerprint === fingerprint && done > run.done) {
    run.done = done;
    tell(leagueId);
  }
  await pool.query(
    `INSERT INTO block_runs (league_id, fingerprint, done, total, data) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (league_id) DO UPDATE SET fingerprint = $2, done = $3, total = $4, data = $5, updated_at = now()
      WHERE (block_runs.fingerprint = $2 AND block_runs.done < $3)
         OR (block_runs.fingerprint <> $2 AND (block_runs.sealed_until IS NULL OR block_runs.sealed_until < now()))`,
    [leagueId, fingerprint, done, total, Buffer.from(data)],
  );
}
export async function loadProgress(leagueId: string): Promise<{ fingerprint: string; done: number; data: Uint8Array } | null> {
  const row = (
    await pool.query<{ fingerprint: string; done: number; data: Buffer | null }>(`SELECT fingerprint, done, data FROM block_runs WHERE league_id = $1`, [leagueId])
  ).rows[0];
  return row?.data && row.done > 0 ? { fingerprint: row.fingerprint, done: row.done, data: row.data } : null;
}

/** What a finished run did, if it was played from the document this fingerprint names. */
export function takePlayed(leagueId: string, fingerprint: string): PreparedDelta | null {
  const run = runs.get(leagueId);
  return run?.fingerprint === fingerprint ? (run.delta ?? null) : null;
}

/**
 * Plays (or joins) the block `needed` describes. Resolves when the action can be run again and find it. `place` is this
 * caller's place in the run: whatever happens, it is given back with `leaveRun` (which does nothing for one never taken).
 */
export async function playAhead(leagueId: string, needed: BlockNotPlayed, place: { run?: Run }, press?: Press): Promise<void> {
  if (stopping) throw new ActionError(RESTARTING, 503);
  let run = runs.get(leagueId);
  if (run && run.fingerprint !== needed.fingerprint) throw new ActionError(SEALED, 423);
  if (!run) {
    let stop!: (why: Error) => void;
    const stopped = new Promise<never>((_, reject) => (stop = reject));
    stopped.catch(() => undefined);
    run = { leagueId, fingerprint: needed.fingerprint, owner: randomUUID(), pieces: piecesOf(needed.jobs), done: 0, users: 0, stop, stopped, finished: Promise.resolve() };
    runs.set(leagueId, run);
    failures.delete(leagueId);
    run.finished = Promise.race([play(run, needed, press), stopped]);
    run.finished.catch(() => undefined);
    tell(leagueId);
  }
  run.users++;
  place.run = run;
  await run.finished;
}

/** A caller of `playAhead` is through, whether it committed or not. */
export async function leaveRun(place: { run?: Run }): Promise<void> {
  const run = place.run;
  if (!run || --run.users > 0) return;
  const { leagueId } = run;
  runs.delete(leagueId);
  clearInterval(run.renew);
  // The commit removes the row itself. Still here, the league did not move: open it again, and keep the weeks. The press is
  // over too (its GM has been told), unless it was this server stopping that ended it: then the next one finishes it.
  await pool
    .query(`UPDATE block_runs SET sealed_until = NULL, owner = NULL${stopping ? "" : ", press = NULL"} WHERE league_id = $1 AND owner = $2`, [leagueId, run.owner])
    .catch((err: unknown) => console.error(`league ${leagueId}: could not reopen the league (its seal lapses in ${SEAL_SECONDS} s)`, err));
  tell(leagueId);
}

export const SEALED = "The games are being played right now with the rosters and plans as they stood, so that change was not saved. Try again when they finish.";

async function play(run: Run, needed: BlockNotPlayed, press?: Press): Promise<void> {
  const { leagueId, fingerprint, owner, pieces } = run;
  const started = Date.now();
  const total = pieces.length;
  const claimed = await pool.query(
    `INSERT INTO block_runs (league_id, fingerprint, total, owner, sealed_until, press, press_at)
     VALUES ($1, $2, $3, $4, now() + interval '${SEAL_SECONDS} seconds', $5, now())
     ON CONFLICT (league_id) DO UPDATE
       SET fingerprint = $2, total = $3, owner = $4, sealed_until = now() + interval '${SEAL_SECONDS} seconds', press = $5, press_at = now(), updated_at = now(),
           done = CASE WHEN block_runs.fingerprint = $2 THEN block_runs.done ELSE 0 END,
           data = CASE WHEN block_runs.fingerprint = $2 THEN block_runs.data END
     WHERE block_runs.sealed_until IS NULL OR block_runs.sealed_until < now()`,
    [leagueId, fingerprint, total, owner, press ? JSON.stringify(press) : null],
  );
  if (!claimed.rowCount) throw new ActionError(SEALED, 423); // another server process is playing it

  run.renew = setInterval(() => {
    pool.query(`UPDATE block_runs SET sealed_until = now() + interval '${SEAL_SECONDS} seconds' WHERE league_id = $1 AND owner = $2`, [leagueId, owner]).catch(() => undefined);
  }, RENEW_MS);
  run.renew.unref();

  // Being prepared from this very document already: that run is ahead of a new one, and saves its weeks as it goes.
  await Promise.race([joinRunning(leagueId, needed.jobs, JOIN_LIMIT_MS), run.stopped]);
  if (holdsPrepared(leagueId, fingerprint)) return;
  standDown(leagueId);
  holdPreparation(true);
  try {
    const kept = await loadProgress(leagueId);
    let saved = kept?.fingerprint === fingerprint ? kept.data : undefined;
    run.done = saved ? kept!.done : 0;
    const resumed = run.done;
    let failed = 0;
    while (!run.delta) {
      tell(leagueId);
      const label = run.done < total ? pieceLabel(pieces[run.done]!) : "outcome";
      try {
        const reply = await runStep(label, { pieces, done: run.done, run: owner, ...(saved ? { saved } : { base: needed.state }) }, { key: leagueId });
        if (stopping) return;
        saved = reply.saved;
        run.done = reply.done;
        failed = 0;
        const kept = await pool.query(
          `UPDATE block_runs SET done = $3, data = $4, sealed_until = now() + interval '${SEAL_SECONDS} seconds', updated_at = now() WHERE league_id = $1 AND owner = $2`,
          [leagueId, owner, reply.done, Buffer.from(reply.saved)],
        );
        if (!kept.rowCount) throw new ActionError("The league changed hands while the games were being played, so nothing was saved. Press again.", 503);
        if (reply.delta) run.delta = reply.delta;
      } catch (err) {
        if (!isSimulationLimitError(err) || stopping || Date.now() - started > RUN_LIMIT_MS) throw err;
        // Out of time: the week is tried again, the weeks before it are safe. Busy: somebody else's week is being played.
        if (err instanceof SimulationTimeoutError && ++failed >= TRIES_PER_PIECE) throw err;
        log({ event: "retry", league: leagueId, piece: label, why: err.message.slice(0, 120) });
        await new Promise((r) => setTimeout(r, BUSY_WAIT_MS));
      }
    }
    log({ event: "played", league: leagueId, pieces: total, resumed, ms: Date.now() - started });
  } catch (err) {
    log({ event: "stopped-short", league: leagueId, done: run.done, total, ms: Date.now() - started, error: String(err instanceof Error ? err.message : err).slice(0, 160) });
    if (isSimulationLimitError(err)) {
      throw new ActionError(`The server ran out of time with ${run.done} of ${total} weeks played. Those are kept, and the league has not moved. Press again to carry on from there.`, 503);
    }
    throw err;
  } finally {
    holdPreparation(false);
  }
}

/** The server is stopping: every run ends now. Its weeks and its press stay in the database for the next server. */
export async function stopStepping(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const mine = [...runs.values()];
  for (const run of mine) clearInterval(run.renew);
  for (const run of mine) run.stop(new ActionError(RESTARTING, 503));
  await Promise.all(
    mine.map((run) => pool.query(`UPDATE block_runs SET sealed_until = NULL, owner = NULL WHERE league_id = $1 AND owner = $2`, [run.leagueId, run.owner]).catch(() => undefined)),
  );
}

/** Finishes presses whose server stopped before the block was committed. Each is taken by one process, and checked as if it were new. */
export async function resumePresses(again: (leagueId: string, press: Press) => Promise<unknown>): Promise<number> {
  if (!steppingOn()) return 0;
  const owed = await pool.query<{ league_id: string; press: Press; fresh: boolean }>(
    `UPDATE block_runs b SET press = NULL
       FROM (SELECT league_id, press, press_at FROM block_runs
              WHERE press IS NOT NULL AND (sealed_until IS NULL OR sealed_until < now()) FOR UPDATE SKIP LOCKED) o
      WHERE b.league_id = o.league_id
      RETURNING b.league_id, o.press, o.press_at > now() - interval '${PRESS_MAX_AGE}' AS fresh`,
  );
  for (const { league_id: leagueId, press, fresh } of owed.rows) {
    log({ event: fresh ? "press-resumed" : "press-lapsed", league: leagueId, kind: press.kind });
    if (!fresh) continue;
    resuming.add(leagueId);
    void again(leagueId, press).catch((err: unknown) => {
      noteFailure(leagueId, err instanceof ActionError ? err.message : "The games could not be finished after a restart. Press again.");
      log({ event: "press-resume-failed", league: leagueId, error: String(err instanceof Error ? err.message : err).slice(0, 160) });
    }).finally(() => resuming.delete(leagueId));
  }
  return owed.rows.length;
}
