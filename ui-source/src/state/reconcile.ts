/**
 * After a request whose answer never arrived, find out what the server actually did.
 *
 * A check-in that starts a block plays it inside the request, and the reply can be lost (a proxy cut, a sleeping
 * host, a dropped connection) while the server carries on and commits. Reading the league once straight after is not
 * enough: the block may still be running, and the league has not moved *yet*. This keeps reading, on a bounded
 * schedule, until the league is somewhere other than where the press found it, and says plainly which of the three
 * things happened, rather than guessing:
 *
 *  - "moved"       the stage or checkpoint is no longer the one that was pressed (it landed; nothing to resend)
 *  - "unchanged"   the league is reachable and still where it was after the whole window (it is safe to press
 *                  again: a repeat naming the same checkpoint is refused by the server, never played twice)
 *  - "unreachable" the league could not be read at all, so nothing is known
 *  - "cancelled"   `shouldStop` said so (the GM left the league or the screen): stop reading, claim nothing
 *
 * "moved" says the league is no longer at the checkpoint that was pressed. For the season's checkpoints only the
 * commissioner's press (or the server's own clock) moves it, so that is the outcome that was asked for; it is
 * reported as the league having advanced, not as proof that this particular request is the one that did it.
 *
 * A change in the version alone proves nothing (another GM's action bumps it), so the position is what is compared.
 */
export interface Position {
  stage: string;
  checkpoint: string | null;
}

export type Reconciled = "moved" | "unchanged" | "unreachable" | "cancelled";

export async function reconcileAfterUnanswered(opts: {
  before: Position;
  read: () => Promise<Position | null>;
  sleep?: (ms: number) => Promise<void>;
  everyMs?: number;
  maxMs?: number;
  /** checked before every read; true ends the loop at once (navigation, another league, sign-out) */
  shouldStop?: () => boolean;
  /** called after each read, so a screen can say it is still waiting */
  onWait?: (elapsedMs: number) => void;
}): Promise<Reconciled> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const every = opts.everyMs ?? 4_000;
  const max = opts.maxMs ?? 240_000;
  let elapsed = 0;
  let reachedOnce = false;
  for (;;) {
    if (opts.shouldStop?.()) return "cancelled";
    const now = await opts.read().catch(() => null);
    if (now) {
      reachedOnce = true;
      if (now.stage !== opts.before.stage || now.checkpoint !== opts.before.checkpoint) return "moved";
    }
    if (elapsed >= max) return reachedOnce ? "unchanged" : "unreachable";
    opts.onWait?.(elapsed);
    await sleep(every);
    elapsed += every;
  }
}
