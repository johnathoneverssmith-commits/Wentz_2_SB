import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { onlineSession } from "@/state/online";
import type { SideGameKind, SideGamesView } from "@/sim/OnlineLeagueClient";

import "./side-games.css";

const NAME: Record<SideGameKind, string> = { fantasy: "Fantasy football", betting: "Points betting", fortune: "Fortune shop" };

/** What taking part means, in the order a GM meets it. Shown whether the game is on or off, so the choice is an informed one. */
const ABOUT: Record<SideGameKind, string[]> = {
  fantasy: [
    "A separate competition with its own draft, scored from this league's NFL games. It is not the player draft that fills your NFL roster.",
    "Joining is each GM's own choice. Named AI managers fill the empty teams.",
    "You set one lineup per block of weeks. It locks when the league advances into that block.",
    "It never holds the league up: a fantasy draft that is unfinished when the regular season starts is finished by autopick, and if nobody has joined by then there is no competition this season.",
  ],
  betting: [
    "Points only, with no cash value. Before each block of games the GMs take turns picking from one shared board, up to three selections each. A selection you take is gone for everyone else.",
    "There is no timer. The league can't play the block until every GM has finished or passed, or the commissioner closes betting and advances.",
  ],
  fortune: [
    "Each team gets a fortune roll at the end of the preseason and at the trade deadline: it may bring good luck, bad luck or nothing.",
    "GMs can spend points to tilt a roll: help their own team, jinx another, or protect themselves. Off unless the commissioner switches it on.",
  ],
};

/** The league's side-game switches as the server holds them, re-read on demand. Null offline and until the first answer. */
export function useSideGames() {
  const session = onlineSession();
  const id = session?.leagueId;
  const [view, setView] = useState<SideGamesView | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    if (!session) return;
    try {
      setView(await session.client.sideGames(session.leagueId));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setView(null);
    void load();
  }, [load]);
  return { view, setView, failed, load };
}

function stateOf(kind: SideGameKind, v: SideGamesView): string {
  const g = v[kind]!;
  if (!g.on) return "Off in this league.";
  if (!g.available) return kind === "betting" ? "On for this league, but not open yet." : "On for this league, but switched off on this server for now.";
  if (kind === "fantasy" && v.fantasy.again && !g.fixed) return "On. This season's competition hasn't been opened yet.";
  if (kind !== "fantasy") return "On.";
  if (v.fantasy.status === "enrollment") return "On. Enrollment is open.";
  if (v.fantasy.status === "drafting") return "On. The fantasy draft is under way.";
  if (v.fantasy.status === "active") return "On. The fantasy season is being played.";
  if (v.fantasy.status === "closed") return "There is no fantasy competition this season.";
  return v.fantasy.fixed ? "Not running this season." : "On. Enrollment opens once the league has started and its teams are set.";
}

/**
 * Fantasy football and points betting for this league: what each one is, whether it is on, and the commissioner's switch, which works
 * until that game begins. Everything it says about state comes from the server.
 */
/** `onlyToReopen`: nothing is shown unless a later season's fantasy competition is waiting for the commissioner to open it. */
export function SideGamesPanel({ kinds = ["fantasy", "betting", "fortune"], onChanged, onlyToReopen }: { kinds?: SideGameKind[]; onChanged?: () => void; onlyToReopen?: boolean }) {
  const session = onlineSession();
  const { view, setView, failed, load } = useSideGames();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!session) return null;
  if (onlyToReopen && !(view?.fantasy.again && view.fantasy.on && !view.fantasy.fixed)) return null;

  const set = async (kind: SideGameKind, on: boolean) => {
    if (!on && !confirm(kind === "fantasy" ? "Switch fantasy football off for this league? Anyone who has already joined is taken out of it." : "Switch points betting off for this league? There will be no betting drafts.")) return;
    setBusy(true);
    setError(null);
    try {
      setView(await session.client.setSideGames(session.leagueId, { [kind]: on }));
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't save.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ui-surface side-games" aria-label="Side games" data-testid="side-games">
      {kinds.length > 1 && <h2>Side games</h2>}
      {kinds.length > 1 && <p className="side-games__note">Both are on in a new league and separate from the NFL season. The commissioner can switch either one off before it begins.</p>}
      {failed && !view && <p role="alert">Couldn&rsquo;t load the side games. <button type="button" className="gd-btn" onClick={() => void load()}>Try again</button></p>}
      {error && <p role="alert" className="side-games__error">{error}</p>}
      {view && kinds.map((kind) => {
        const g = view[kind];
        // the fortune shop is only spoken of where the server has it, or the league has already switched it on
        if (!g || (kind === "fortune" && !g.on && !g.available)) return null;
        return (
          <div key={kind} className="side-games__game" data-testid={`side-game-${kind}`}>
            <h3>{NAME[kind]}</h3>
            <p><strong>{stateOf(kind, view)}</strong>{kind === "betting" && g.on && view.betting.why ? ` ${view.betting.why}` : ""}</p>
            <ul>{ABOUT[kind].map((t) => <li key={t}>{t}</li>)}</ul>
            {kinds.length > 1 && kind === "fantasy" && view.fantasy.status && <p><Link to="/fantasy">Go to Fantasy Football</Link></p>}
            {view.isCommissioner && kind === "fantasy" && view.fantasy.again && g.on && !g.fixed && g.available && (
              <button type="button" className="gd-btn gd-go" disabled={busy} onClick={() => void set("fantasy", true)}>
                Open this season&rsquo;s fantasy competition
              </button>
            )}
            {view.isCommissioner && (g.fixed
              ? <p className="side-games__note">{g.fixed}</p>
              : (
                <button type="button" className={"gd-btn" + (g.on ? " gd-cut" : "")} disabled={busy || (!g.on && kind === "fantasy" && !g.available)} onClick={() => void set(kind, !g.on)}>
                  {g.on ? `Switch ${NAME[kind].toLowerCase()} off` : `Switch ${NAME[kind].toLowerCase()} on`}
                </button>
              ))}
          </div>
        );
      })}
    </section>
  );
}
