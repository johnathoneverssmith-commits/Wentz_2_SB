import { useSyncExternalStore } from "react";

/**
 * A block of games the league server is playing right now, one week at a time (`online/src/stepRunner.ts`): how far along it
 * is, for everybody waiting. It arrives on the league's stream, and from `/playing` for the person whose press started it.
 * There is nothing about a result in it, and there never may be.
 */
export interface Playing {
  done: number;
  total: number;
  /** what is being played now: "week 7", "preseason week 2", "the playoff round" */
  label: string;
}

/** What a screen says about it. */
export function playingText(p: Playing): string {
  return p.total > 1 ? `Simulating ${p.label} (${Math.min(p.done + 1, p.total)} of ${p.total})…` : `Simulating ${p.label}…`;
}

let current: Playing | null = null;
const listeners = new Set<() => void>();

export function setPlaying(next: Playing | null): void {
  if (current?.done === next?.done && current?.total === next?.total && current?.label === next?.label) return;
  current = next;
  for (const fn of listeners) fn();
}
export function playing(): Playing | null {
  return current;
}
const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export function usePlaying(): Playing | null {
  return useSyncExternalStore(subscribe, playing, playing);
}

export type PlayingAnswer = { playing: Playing | null; failed?: string };

/**
 * After a press answered with "the games are being played": asks how far along they are until they are over. Resolves when
 * the block is committed, throws what `ask` throws once the server has said nothing for `giveUpMs` (a restart in the middle
 * is ordinary: the next server finishes the press), and returns the reason if the league did not move after all.
 */
export async function untilPlayed(
  first: Playing,
  ask: () => Promise<PlayingAnswer>,
  opts: { everyMs?: number; giveUpMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ failed?: string }> {
  const every = opts.everyMs ?? 4_000;
  const giveUp = opts.giveUpMs ?? 5 * 60_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let silent = 0;
  setPlaying(first);
  try {
    for (;;) {
      await sleep(every);
      let answer: PlayingAnswer;
      try {
        answer = await ask();
      } catch (err) {
        silent += every;
        if (silent >= giveUp) throw err;
        continue;
      }
      silent = 0;
      setPlaying(answer.playing);
      if (!answer.playing) return answer.failed ? { failed: answer.failed } : {};
    }
  } finally {
    setPlaying(null);
  }
}
