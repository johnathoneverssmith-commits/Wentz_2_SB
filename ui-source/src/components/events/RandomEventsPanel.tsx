import { useState } from "react";

import type { RandomEvent } from "@/domain";
import { TEAMS_BY_CODE } from "@/data/teams";
import { eventEffect, eventLine, visibleEvents } from "@/state/eventNarrative";
import { cardsCheckpoint, rememberRevealed, revealedEvents, revealKey } from "@/state/eventReveals";
import { onlineSession } from "@/state/online";
import { reputationOf } from "@/state/randomEvents";
import { engineOf } from "@/sim/engineMode";
import { useStore } from "@/state/store";
import { viewerTeamCode } from "@/state/selectors";
import "./events.css";

export const EVENT_CHECKPOINT_LABEL = { preseason: "End of preseason", deadline: "Trade deadline", season: "End of the regular season" } as const;

/**
 * The events for the latest checkpoint rolled, then the owner and the fans: the body of the events screen. Display
 * only: it reads what was stored at the checkpoint and never rolls or applies anything, so opening it twice or
 * reloading changes nothing. Motion is a CSS transition switched off by reduced motion.
 */
export function RandomEventsPanel({ onDone }: { onDone: () => void }) {
  const s = useStore();
  const me = viewerTeamCode(s) ?? "";
  const checkpoint = cardsCheckpoint(s);
  // remembered in this browser, so a reload keeps them open and the fortune shop knows which ones it may name
  const cards = revealKey(onlineSession()?.leagueId ?? null, me);
  const revealed = revealedEvents(cards);
  const [, redraw] = useState(0);
  const reveal = (ids: string[]): void => {
    rememberRevealed(cards, ids);
    redraw((n) => n + 1);
  };
  const [page, setPage] = useState<1 | 2>(1);
  // a league on the simplified simulator rolls none (the setup screen and How It Works say so)
  const events = engineOf(s) === "mock" || !checkpoint ? [] : visibleEvents(s, s.season, checkpoint, me);
  if (!checkpoint || events.length === 0) {
    return (
      <>
        <p className="emptystate">There are no events to show right now.</p>
        <button type="button" className="gd-btn gd-go rev-continue" onClick={onDone}>Continue</button>
      </>
    );
  }
  const rep = reputationOf(s, me);
  const mine = events.filter((e) => e.teamCode === me);
  // your own team's events are the ones to sit through; the rest of the league is there to open if you want it
  const own = events.filter((e) => e.teamCode === me);
  const rest = events.filter((e) => e.teamCode !== me);
  const allRevealed = own.every((e) => revealed.has(e.id));
  const revealMany = (list: RandomEvent[]): void => reveal(list.map((e) => e.id));
  const card = (e: RandomEvent) => {
    const shown = revealed.has(e.id);
    return (
      <li key={e.id}>
        <button
          type="button"
          className={`rev-card ${shown ? (e.sign > 0 ? "rev-good" : "rev-bad") : ""} rev-${e.tier}`}
          aria-expanded={shown}
          onClick={() => reveal([e.id])}
        >
          <strong>{TEAMS_BY_CODE[e.teamCode]?.name ?? e.teamCode}</strong>
          {shown ? (
            <>
              <span className="rev-line">{eventLine(s, e)}</span>
              <span className="rev-effect">{eventEffect(e)}</span>
            </>
          ) : (
            <span className="rev-line">{e.tier} {e.sign > 0 ? "good" : "bad"} news… click to reveal</span>
          )}
        </button>
      </li>
    );
  };

  return (
    <section className="rev-pop" aria-label="Random events">
      <header className="rev-head">
        <h2>{EVENT_CHECKPOINT_LABEL[checkpoint]}</h2>
        <button type="button" className="gd-btn" onClick={onDone}>Continue</button>
      </header>
      {page === 1 ? (
        <>
          <p className="rev-sub">Click each of your cards to see what happened.</p>
          {own.length === 0 && <p className="rev-sub">Nothing happened to your team this time.</p>}
          <ul className="rev-list">{own.map(card)}</ul>
          {rest.length > 0 && (
            <details className="rev-rest">
              <summary>Around the league ({rest.length})</summary>
              <button type="button" className="gd-btn" onClick={() => revealMany(rest)}>Reveal all</button>
              <ul className="rev-list">{rest.map(card)}</ul>
            </details>
          )}
          <button type="button" className="gd-btn gd-go" disabled={!allRevealed} onClick={() => setPage(2)}>
            Next: the owner and the fans
          </button>
        </>
      ) : (
        <div className="rev-two">
          <p>Owner confidence: <strong>{rep.owner >= 0 ? "+" : ""}{rep.owner}</strong> · Fan support: <strong>{rep.fans >= 0 ? "+" : ""}{rep.fans}</strong></p>
          {mine.filter((e) => e.category === "owner" || e.category === "fans").map((e) => (
            <p key={e.id}>{eventLine(s, e)} <em>{eventEffect(e)}</em></p>
          ))}
          <p className="rev-sub">These feed your job-security score; they fade each offseason.</p>
          <button type="button" className="gd-btn gd-go" onClick={onDone}>Done</button>
        </div>
      )}
    </section>
  );
}
