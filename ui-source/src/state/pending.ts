import { useSyncExternalStore } from "react";

/**
 * Presses the league server has not answered yet. The same press again while one is out joins it instead of being sent
 * twice (the server does the same, `online/src/coalesce.ts`), and the screen says it is working.
 */
const latest = new Map<string, { body: string; answer: Promise<unknown> }>();
const listeners = new Set<() => void>();
let count = 0;
const changed = () => {
  for (const fn of listeners) fn();
};

export function sendOnce<T>(path: string, body: string, send: () => Promise<T>): Promise<T> {
  // a press that means "flip it": two of them are two flips
  const toggle = /\/actions\/draft-target$/.test(path);
  const out = latest.get(path);
  if (!toggle && out?.body === body) return out.answer as Promise<T>;
  const entry = { body, answer: Promise.resolve() as Promise<unknown> };
  count++;
  const answer = send().finally(() => {
    count--;
    if (latest.get(path) === entry) latest.delete(path);
    changed();
  });
  entry.answer = answer;
  latest.set(path, entry);
  changed();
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
