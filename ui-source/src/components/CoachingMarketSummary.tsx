import { useState } from "react";

import { COACH_ROLE_LABEL } from "@/domain";
import { marketSummaryFor } from "@/state/coachingMarket";
import { useStore } from "@/state/store";

const ENDED = { quiet: "after a round with no hires", limit: "at the round limit", empty: "with nobody left to hire" } as const;

const keyFor = (seed: unknown, season: number, team: string) => `wentz.marketSummary.${String(seed)}.${season}.${team}`;

function seen(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/**
 * The coaching market's closing summary, for whoever's league it is — the GM
 * who finished it, another GM, or the staff's last safety — on the first screen
 * after the market (Training Camp). Everything shown is read from the closed
 * market's own record; nothing is recomputed. Dismissed per GM, per market, and
 * remembered, so a reconnect shows it once if it was never seen.
 */
export function CoachingMarketSummary({ code }: { code: string }) {
  const s = useStore();
  const sum = marketSummaryFor(s, code);
  const key = sum ? keyFor(s.seed, sum.season, code) : "";
  const [hidden, setHidden] = useState(() => (key ? seen(key) : false));
  if (!sum || hidden) return null;
  const dismiss = () => {
    try {
      localStorage.setItem(key, "1");
    } catch {
      /* private mode: it just shows again next time */
    }
    setHidden(true);
  };
  const by = (b?: string) => (b === "staff" ? " (your staff)" : b === "fallback" ? " (filled by the final safety)" : "");
  return (
    <section className="notice" role="region" aria-label="Coaching market summary" data-testid="market-summary">
      <strong>The coaching market has closed.</strong> It ran {sum.rounds} round{sum.rounds === 1 ? "" : "s"}
      {sum.endedBy ? `, ending ${ENDED[sum.endedBy]}` : ""}; {sum.leagueHires} hires league-wide.
      {sum.departed.length > 0 && (
        <p className="cs-note" data-testid="market-summary-departed">
          Left your staff: {sum.departed.map((d) => `${d.name ?? "—"} (${d.role}, ${d.reason})`).join(", ")}.
        </p>
      )}
      <ul className="stage-list" data-testid="market-summary-hires">
        {sum.hires.length === 0 && sum.fallback.length === 0 && (
          <li>You made no hires{sum.passes ? ` (${sum.passes} pass${sum.passes === 1 ? "" : "es"})` : ""}.</li>
        )}
        {sum.hires.map((h, i) => (
          <li key={`h${i}`}>
            Hired <strong>{h.coach}</strong> as {COACH_ROLE_LABEL[h.role] ?? h.role}
            {h.replaced ? `, replacing ${h.replaced}` : ""}
            {by(h.by)}
          </li>
        ))}
        {sum.fallback.map((h, i) => (
          <li key={`f${i}`}>
            <strong>{h.coach}</strong> filled your open {COACH_ROLE_LABEL[h.role] ?? h.role} job{by("fallback")}
          </li>
        ))}
      </ul>
      <p className="cs-note">
        Your staff now:{" "}
        {sum.staff.map((x) => `${COACH_ROLE_LABEL[x.role] ?? x.role} ${x.name ?? "—"}`).join(" · ")}.
      </p>
      <button type="button" className="btnlink" onClick={dismiss}>
        Got it
      </button>
    </section>
  );
}
