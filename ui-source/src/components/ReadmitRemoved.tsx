import { useCallback, useEffect, useState } from "react";

import type { OnlineLeagueClient } from "../sim/OnlineLeagueClient";

export interface RemovedMember {
  userId: string;
  name: string;
  teamCode: string | null;
  removedAt: string;
  readmitted: boolean;
}

/**
 * The commissioner's list of people they removed, each with "allow back". Re-admission is permission only, and the
 * text says so: the person still needs the invite code and an open seat. The server decides who may re-admit; this is
 * mounted only inside the commissioner's controls and shows nothing when there is nobody to re-admit.
 */
export function RemovedMembersView({
  removed,
  busy,
  note,
  onReadmit,
}: {
  removed: RemovedMember[];
  busy: boolean;
  note: string | null;
  onReadmit: (m: RemovedMember) => void;
}) {
  if (removed.length === 0 && !note) return null;
  return (
    <div className="readmit-removed" data-testid="readmit-removed">
      {removed.length > 0 && (
        <>
          <p className="lobby-sub">
            Removed from this league. Allowing someone back only lifts the bar: they still need the invite code and an open seat.
          </p>
          {removed.map((m) => (
            <div key={m.userId} className="neg-row">
              <span>
                {m.name}
                {m.teamCode ? ` · was ${m.teamCode}` : ""}
                {m.readmitted ? " · allowed back" : ""}
              </span>
              <span className="online-btnrow">
                <button
                  type="button"
                  className="btnlink sm"
                  disabled={busy || m.readmitted}
                  aria-label={`Allow ${m.name} back into the league`}
                  onClick={() => onReadmit(m)}
                >
                  {m.readmitted ? "allowed" : "allow back"}
                </button>
              </span>
            </div>
          ))}
        </>
      )}
      {note && (
        <p className="lobby-sub" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

export function ReadmitRemoved({
  leagueId,
  client,
  reloadKey = 0,
}: {
  leagueId: string;
  client: OnlineLeagueClient;
  /** Bump to re-read the list: opening a seat (the removal itself) happens beside this block, not inside it. */
  reloadKey?: number;
}) {
  const [removed, setRemoved] = useState<RemovedMember[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    void client
      .leagueGms(leagueId)
      .then((r) => setRemoved(r.removed ?? []))
      .catch(() => {});
  }, [client, leagueId]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [load, reloadKey]);
  const readmit = (m: RemovedMember): void => {
    setBusy(true);
    setNote(null);
    void client
      .readmitMember(leagueId, m.userId)
      .then(() => setNote(`${m.name} may rejoin with the invite code once a seat is open.`))
      .catch((err: unknown) => setNote(err instanceof Error ? err.message : "That didn't work."))
      .finally(() => {
        setBusy(false);
        load();
      });
  };
  return <RemovedMembersView removed={removed} busy={busy} note={note} onReadmit={readmit} />;
}
