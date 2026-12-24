import { useEffect, useMemo, useState } from "react";

import { TeamBadge } from "@/components/bits";
import { waitingStakes, type Stake } from "@/state/stakes";
import { useStore } from "@/state/store";
import { tipsFor } from "@/state/tips";

/**
 * What each GM in the league has riding on the week, at the top of the hub. It
 * leads with the viewer's own line and shows two; the rest are one press away,
 * or a league of twelve people would push the week's own button off the screen.
 */
const LEAD = 2;

export function WaitingStakes() {
  const state = useStore();
  const viewer = useStore((s) => s.viewerGmId);
  const gms = useStore((s) => s.gms);
  const mine = gms.find((g) => g.id === viewer)?.teamCode;
  const stakes = useMemo(
    () => waitingStakes(state).sort((a, b) => Number(b.teamCode === mine) - Number(a.teamCode === mine)),
    [state, mine],
  );
  if (stakes.length === 0) return null;
  const rest = stakes.slice(LEAD);
  const row = (k: Stake) => (
    <div key={k.teamCode} className="stakes-row">
      {/* alone in the league there is nobody to tell apart: the page is already headed with the team, and the name
          read "You (you)" */}
      {stakes.length > 1 && <TeamBadge code={k.teamCode} size={28} />}
      <div>
        {stakes.length > 1 && (
          <small>
            {k.gmName}
            {k.teamCode === mine ? " (you)" : ""}
          </small>
        )}
        <p>{k.line}</p>
      </div>
    </div>
  );
  return (
    <section className="stakes hub-stakes" aria-label="What each GM has riding on this">
      <h2 className="msection">What&rsquo;s at stake</h2>
      {stakes.slice(0, LEAD).map(row)}
      {rest.length > 0 && (
        <details className="stakes-rest">
          <summary>
            {rest.length} more {rest.length === 1 ? "GM" : "GMs"}
          </summary>
          {rest.map(row)}
        </details>
      )}
    </section>
  );
}

/** A tip that changes while you wait, starting somewhere different for each GM so people waiting together don't all read the same one. */
export function WaitingTip() {
  const stage = useStore((s) => s.stage);
  const viewer = useStore((s) => s.viewerGmId);
  const tips = useMemo(() => tipsFor(stage), [stage]);
  const [at, setAt] = useState(() => [...viewer].reduce((n, c) => n + c.charCodeAt(0), 0) % Math.max(1, tips.length));
  useEffect(() => {
    const t = setInterval(() => setAt((n) => n + 1), 20_000);
    return () => clearInterval(t);
  }, []);
  if (tips.length === 0) return null;
  return (
    <p className="stakes-tip" role="note">
      <strong>Tip</strong> {tips[at % tips.length]}
    </p>
  );
}
