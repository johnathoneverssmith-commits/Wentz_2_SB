import { useSyncExternalStore } from "react";

/**
 * Presses the league server has not answered yet. The same press again while one is out joins it instead of being sent
 * twice (the server does the same, `online/src/coalesce.ts`), and the screen says it is working.
 */
type Out = { body: string; answer: Promise<unknown>; shown: boolean };
const latest = new Map<string, Out>();
const listeners = new Set<() => void>();
let count = 0;
const changed = () => {
  for (const fn of listeners) fn();
};
/** Count a request the person is waiting on, until it is answered. */
const show = (entry: Out): void => {
  if (entry.shown) return;
  entry.shown = true;
  count++;
  const done = () => {
    count--;
    changed();
  };
  void entry.answer.then(done, done);
  changed();
};

/** `quiet` is for a request the screen made by itself: it is still sent once, but nobody pressed anything to be told about. */
export function sendOnce<T>(path: string, body: string, send: () => Promise<T>, quiet = false): Promise<T> {
  // a press that means "flip it": two of them are two flips
  const toggle = /\/actions\/draft-target$/.test(path);
  const out = latest.get(path);
  if (!toggle && out?.body === body) {
    if (!quiet) show(out);
    return out.answer as Promise<T>;
  }
  const entry: Out = { body, answer: Promise.resolve(), shown: false };
  const answer = send().finally(() => {
    if (latest.get(path) === entry) latest.delete(path);
  });
  entry.answer = answer;
  latest.set(path, entry);
  if (!quiet) show(entry);
  return answer;
}

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const busy = () => count > 0;
export function usePending(): boolean {
  return useSyncExternalStore(subscribe, busy, busy);
}
