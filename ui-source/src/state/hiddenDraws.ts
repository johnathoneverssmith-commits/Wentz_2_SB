/**
 * Hidden draws: the dice behind a fact the league keeps from its GMs (a prospect's true rating, a rookie's ceiling,
 * which random event lands where).
 *
 * The league seed travels in every pull, and the generators are shared code a client holds, so a number drawn from
 * the seed can be redrawn by anyone: a member regenerated the whole hidden draft class, every `trueOverall`, from the
 * pull alone. A hidden fact therefore takes its dice from here, a per-league secret the server keeps and the client
 * never receives, not from the seed.
 *
 * The provider is installed by the online server for the length of a league transaction (`online/src/hiddenDraws.ts`).
 * With none installed (the solo game, tests of the rules) `hiddenSeed` is undefined and every caller keeps the draw it
 * always made, so nothing about a solo save or the shared rules' own tests changes.
 *
 * A caller still *consumes* the stream it used to draw from, and only replaces the value used. That keeps every
 * visible field of a generated prospect (name, school, measurables, projection) exactly what it was.
 */
import { Rng } from "@/sim/rng.ts";

let provider: ((label: string) => number | undefined) | null = null;

/** Called by the host. `null` clears it. */
export function setHiddenDrawProvider(fn: ((label: string) => number | undefined) | null): void {
  provider = fn;
}

/** 32 secret-keyed bits for this label, or undefined where the league keeps no secret (solo). */
export function hiddenSeed(label: string): number | undefined {
  const v = provider?.(label);
  return v === undefined ? undefined : v >>> 0;
}

/** A stream drawn from the league secret, or undefined where there is none. */
export function hiddenRng(label: string): Rng | undefined {
  const s = hiddenSeed(label);
  return s === undefined ? undefined : new Rng(s);
}
