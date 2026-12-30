import { useCallback, useEffect, useState } from "react";

import { onlineSession } from "@/state/online";
import { useStore } from "@/state/store";

/** How often the wait is asked for again. Each ask reads the league on the server, which is also working out the odds. */
const EVERY_MS = 30_000;

/**
 * What the next block is waiting for when betting holds it (online only), shown to every GM beside the advance button, with the
 * commissioner's way past it. The server's sentence, so the screen and the refusal never disagree.
 */
export function BettingWait() {
  const session = onlineSession();
  const stage = useStore((s) => s.stage);
  const [wait, setWait] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!session || document.visibilityState === "hidden") return;
    try {
      setWait((await session.client.bettingWait(session.leagueId)).wait);
    } catch {
      setWait(null);
    }
  }, [session?.leagueId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), EVERY_MS);
    return () => clearInterval(t);
  }, [load, stage]);

  if (!session || !wait) return null;

  const skip = async () => {
    if (!confirm("Skip betting for this block and advance the league?\n\nSelections already made stand. Nobody can bet on this block afterwards, and a block skipped before its betting draft opened pays no betting allowance. This cannot be undone.")) return;
    setBusy(true);
    setError(null);
    try {
      await session.client.forceAdvance(session.leagueId, useStore.getState().stage, session.checkpoint ?? undefined, { closeBetting: true });
      setWait(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The league did not advance.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="notice" role="status" data-testid="betting-wait" style={{ margin: "8px 0" }}>
      <p style={{ margin: 0 }}>{wait}</p>
      {session.isCommissioner && (
        <button type="button" className="btnlink" disabled={busy} onClick={() => void skip()}>
          Commissioner: skip betting for this block and advance
        </button>
      )}
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
