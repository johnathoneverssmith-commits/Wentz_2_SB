/**
 * A repeat click is one request. While a write is still being worked on, the same user sending the same thing to the same
 * place again is answered with the first one's answer instead of being applied a second time (which would reveal a second
 * playoff round, make a second league, or put a second long job in the league's queue).
 *
 * Only the LATEST request on a path can be joined: "order A, order B, order A" runs all three, so the last one still wins.
 * In memory, so it covers one server process; the turn and checkpoint tokens cover everything after an answer.
 */

/** A press that means "flip it": two of them are two flips. */
const TOGGLES = /\/actions\/draft-target$/;

const latest = new Map<string, { body: string; answer: Promise<unknown> }>();

export function coalesces(method: string | undefined, path: string): boolean {
  // the league routes only: none of them answers with a cookie, which a second response would not carry
  return method === "POST" && (path === "/leagues" || path.startsWith("/leagues/")) && !TOGGLES.test(path);
}

export function once<T>(userId: string, path: string, body: unknown, run: () => Promise<T>): Promise<T> {
  const key = `${userId} ${path}`;
  const sent = JSON.stringify(body ?? null);
  const pending = latest.get(key);
  if (pending?.body === sent) return pending.answer as Promise<T>;
  const entry = { body: sent, answer: Promise.resolve() as Promise<unknown> };
  const answer = run().finally(() => {
    if (latest.get(key) === entry) latest.delete(key);
  });
  entry.answer = answer;
  latest.set(key, entry);
  return answer;
}
