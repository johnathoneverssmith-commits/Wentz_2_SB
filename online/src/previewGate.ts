/**
 * Backpressure for plan previews.
 *
 * A preview plays ~160 games on the one simulation worker that also plays every
 * league's blocks, and `/plan-preview` accepted as many at once as a client
 * cared to send: one GM double-clicking (or scripting) the button queued dozens
 * ahead of everyone's stage transitions. A GM is allowed one preview at a time
 * and the server a handful; the client's own button already waits for the
 * answer, so ordinary play never meets either limit.
 */
const PER_USER = 1;
const GLOBAL = 4;

const perUser = new Map<string, number>();
let total = 0;

/** Runs `job` if the caller and the server have room; otherwise says to retry. */
export async function withPreviewSlot<T>(userId: string, busy: () => Error, job: () => Promise<T>): Promise<T> {
  if (total >= GLOBAL || (perUser.get(userId) ?? 0) >= PER_USER) throw busy();
  total += 1;
  perUser.set(userId, (perUser.get(userId) ?? 0) + 1);
  try {
    return await job();
  } finally {
    total -= 1;
    const left = (perUser.get(userId) ?? 1) - 1;
    if (left <= 0) perUser.delete(userId);
    else perUser.set(userId, left);
  }
}
