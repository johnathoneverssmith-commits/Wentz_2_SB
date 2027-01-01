import { schemeFitOn } from "@/state/schemeTags";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { STAGE_HOME } from "@/state/stageMachine";

import { RatingBar } from "@/components/ExpandableRow";
import { lockedUntil } from "@/components/rosterLock";
import { useLeagueActions } from "@/state/useLeagueActions";
import { Card, CardHeader, Footer, Panel, Tabs, Ticker, useTabs } from "@/components/primitives";
import { GameDayMasthead } from "@/design/GameDayMasthead";
import { GdPage } from "@/design/GdPage";
import "@/design/gameday.css";
import "@/design/gameday-blocks.css";
import "./people-gameday.css";
import { TEAMS_BY_CODE } from "@/data/teams";
import type { Coach, CoachRole, DefenseScheme, OffenseScheme } from "@/domain";
import { COACH_POSITION_GROUPS, COACH_ROLES, COACH_ROLE_LABEL, DEVELOPMENT_ROLES, SCHEME_LABEL } from "@/domain";
import { HybridSimulationService } from "@/sim/HybridSimulationService";
import { ratingOf } from "@/state/coachingDraft";
import { coachingMarketOnTheClock, coachingTurnToken, expiringCoaches, isMarketDelegated, roundOrder } from "@/state/coachingMarket";
import type { CoachingChange } from "@/state/coachingCarousel";
import type { CoachingMarketState } from "@/state/coachingMarket";
import { TurnClock } from "@/components/TurnClock";
import { useStore } from "@/state/store";
import { teamRoster, viewerTeamCode } from "@/state/selectors";
import { millions, posLabel } from "@/util/format";

const sim = new HybridSimulationService();
// the twelve-role table now lives in the domain, with the position groups
const ROLE_LABEL = COACH_ROLE_LABEL;
const schemeLabel = (s: OffenseScheme | DefenseScheme | undefined): string =>
  s ? SCHEME_LABEL[s] : "—";
/** The number a role is judged on: game management for a head coach, play-calling for a coordinator. */
const headline = (c: Coach): number => (c.role === "HC" ? (c.gameManagement ?? 0) : (c.playCallIq ?? 0));

/**
 * Your staff, and the coaches you could hire instead.
 *
 * This used to open into a five-day sealed-bid hiring window that ran once a
 * year at a fixed point in the calendar, with a twelve-minute clock per day.
 * Teams started with nobody and bid against each other to fill three jobs.
 * That window is gone: every team begins with the staff it actually has, and
 * changing a coach is something you do when you want to, from here.
 */
export function CoachingStaffHub() {
  const s = useStore();
  return <NormalHub code={viewerTeamCode(s)} />;
}

function useStaff(code: string | undefined) {
  const coaches = useStore((s) => s.coaches);
  return useMemo(() => {
    const byRole = Object.fromEntries(COACH_ROLES.map((r) => [r, undefined])) as Record<
      CoachRole,
      Coach | undefined
    >;
    for (const c of Object.values(coaches)) if (c.team === code) byRole[c.role] = c;
    return byRole;
  }, [coaches, code]);
}

function NormalHub({ code }: { code: string | undefined }) {
  const nav = useNavigate();
  const s = useStore();
  const { active, setActive } = useTabs(s.stage === "coachingHiring" ? "market" : "current");
  const staff = useStaff(code);
  const roster = code ? teamRoster(s, code) : [];
  const oc = staff.OC ?? null;
  const dc = staff.DC ?? null;
  const useFit = schemeFitOn(s.config);
  const fitRows = useFit ? roster.slice(0, 12).map((p) => ({ p, fit: sim.computeSchemeFit(p, oc, dc) })) : [];
  const actions = useLeagueActions();
  // the server's own rule (`refuseDuringBlock`): a block's games are played
  const hiringClosed = actions.online && (s.stage === "preseason" || s.stage === "regularSeason");
  const marketLive = s.coachingMarket?.status === "open";
  // the market ends on someone's turn (often this GM's own pass) and the league moves on: take them along,
  // as every other turn-based event's screen does when it is over
  const inMarket = useRef(s.stage === "coachingHiring");
  useEffect(() => {
    if (s.stage === "coachingHiring") inMarket.current = true;
    else if (inMarket.current) {
      inMarket.current = false;
      nav(STAGE_HOME[s.stage]);
    }
  }, [s.stage, nav]);
  const yourTurn = marketLive && !!code && coachingMarketOnTheClock(s) === code;
  const turn = coachingTurnToken(s);
  const [hiring, setHiring] = useState(false);
  const hiringRef = useRef(false);
  const [hireError, setHireError] = useState<string | null>(null);
  const openCoaches = useMemo(
    () =>
      Object.values(s.coaches)
        .filter((c) => c.team === null && c.status !== "retired")
        // by role, then each role's own headline rating: head coaches used to
        // be ranked by the coordinators' play-calling number
        .sort(
          (a, b) =>
            COACH_ROLES.indexOf(a.role) - COACH_ROLES.indexOf(b.role) || ratingOf(b) - ratingOf(a),
        ),
    [s.coaches],
  );
  const market = s.coachingMarket ?? null;
  const expiring = market?.status === "open" && code ? expiringCoaches(s, code) : [];
  const mine = market && code ? market.departures.filter((d) => d.team === code && d.departed) : [];
  const avgFit = fitRows.length ? Math.round(fitRows.reduce((n, r) => n + r.fit, 0) / fitRows.length) : 0;

  if (!code) {
    return (
      <Card>
        <CardHeader badge="FS" title="Coaching Staff" subtitle="No team selected" />
        <div className="panel open">
          <div className="emptystate">Pick a team first.</div>
        </div>
      </Card>
    );
  }

  return (
    <GdPage code={code} className="people-gd">
      <GameDayMasthead
        code={code}
        title="Coaching staff"
        sub={`${TEAMS_BY_CODE[code]!.label} front office. Your coaches${useFit ? ", how well your players fit their schemes," : ""} and who you could hire instead.`}
      />
      <Ticker
        stats={[
          { label: "Offensive scheme", value: schemeLabel(oc?.scheme), className: "sm" },
          { label: "Defensive scheme", value: schemeLabel(dc?.scheme), className: "sm" },
          ...(useFit ? [{ label: "Avg scheme fit", value: `${avgFit}%`, className: avgFit >= 70 ? "good" : undefined }] : []),
          { label: "Staff", value: `${COACH_ROLES.filter((r) => staff[r]).length} / ${COACH_ROLES.length}` },
        ]}
      />
      <div className="gd-hub">
      <Tabs
        tabs={[
          { id: "current", label: "Current Staff" },
          ...(useFit ? [{ id: "fit", label: "Scheme Fit" }] : []),
          { id: "market", label: `Available (${openCoaches.length})` },
        ]}
        active={active}
        onChange={setActive}
      />
      </div>
      <Panel id="current" open={active === "current"}>
        {(["HC", "OC", "DC"] as CoachRole[]).map((role) => {
          const c = staff[role];
          return (
            <div key={role} className="cs-card">
              <div className="cs-card__head">
                <p className="cs-card__role">{ROLE_LABEL[role]}</p>
                <p className="cs-card__name">{c?.name ?? "Vacant"}</p>
                {c && <span className="ovrpill" aria-label={`Overall ${ratingOf(c)}`}>{ratingOf(c)}</span>}
                <p className="cs-card__sub">
                  {c?.contract ? `${c.contract.yearsRemaining} yrs · ${millions(c.contract.annualValue)}/yr` : "Open position"}
                </p>
              </div>
              {c && role === "HC" && (
                <>
                  <RatingBar label="Discipline" value={c.discipline ?? 0} />
                  <RatingBar label="Game management" value={c.gameManagement ?? 0} />
                  <RatingBar label="Aggressiveness" value={c.aggressiveness ?? 0} />
                </>
              )}
              {c && role !== "HC" && (
                <>
                  <span className="prio-chip cs-card__chip">{schemeLabel(c.scheme)}</span>
                  <RatingBar label="Play-calling IQ" /* the same number the rest of the game calls play-calling; "Coverage IQ" read as a second rating */ value={c.playCallIq ?? 0} />
                  <RatingBar
                    label={role === "OC" ? "Pass tendency" : "Blitz rate"}
                    value={(role === "OC" ? c.tendencyPassRate : c.tendencyBlitzRate) ?? 0}
                    suffix="%"
                  />
                </>
              )}
            </div>
          );
        })}
        {/* The nine development coaches a GM drafts alongside the big three
            used to appear nowhere after the coaching draft — the staff read
            "3 / 3" with nine hires missing from it. */}
        <p className="subhead">
          Development staff
        </p>
        <table className="stbl">
          <thead>
            <tr>
              <th>Role</th>
              <th>Coach</th>
              <th>Works with</th>
              <th className="c">OVR</th>
              <th className="r">Contract</th>
            </tr>
          </thead>
          <tbody>
            {DEVELOPMENT_ROLES.map((role) => {
              const c = staff[role];
              return (
                <tr key={role}>
                  <td>{COACH_ROLE_LABEL[role]}</td>
                  <td>{c?.name ?? "Vacant"}</td>
                  <td className="cs-dim">
                    {role === "MED" ? "Injury recovery" : (COACH_POSITION_GROUPS[role] ?? []).join(", ")}
                  </td>
                  <td className="c">{c?.overall ?? "—"}</td>
                  <td className="r cs-dim">
                    {c?.contract ? `${c.contract.yearsRemaining}y · ${millions(c.contract.annualValue)}` : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>
      <Panel id="fit" open={useFit && active === "fit"}>
        <p className="cs-note">
          Against current schemes: {oc ? schemeLabel(oc.scheme) : "no OC"} (offense), {dc ? schemeLabel(dc.scheme) : "no DC"} (defense)
        </p>
        <table className="stbl">
          <thead>
            <tr>
              <th>Player</th>
              <th className="c">Pos</th>
              <th className="c">Fit</th>
            </tr>
          </thead>
          <tbody>
            {fitRows.map(({ p, fit }) => (
              <tr key={p.id}>
                <td className="name">{p.name}</td>
                <td className="c">{posLabel(p.position)}</td>
                <td className="c" style={{ fontWeight: 600, color: fit >= 75 ? "var(--good)" : fit >= 60 ? "var(--notice)" : "var(--bad)" }}>
                  {fit}%
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <Panel id="market" open={active === "market"}>
        {market && <MarketBoard market={market} code={code} expiring={expiring} mine={mine} />}
        {hiringClosed && (
          <div className="notice" role="status">
            <strong>Hiring is closed until {lockedUntil(s)}.</strong> The league has already played
            this stretch of games with the staff you have now.
          </div>
        )}
        <p className="cs-note">
          Coaches without a job. Hiring one replaces whoever holds that role on your staff, and
          sends him back to this list.{" "}
          {/* it said "do it whenever" directly under "hiring is closed" */}
          {market?.status === "open"
            ? "Hiring is by turn while the offseason market runs — see the board above."
            : actions.online
            ? "Any time the season isn't being played will do — there's no deadline."
            : "There is no window and no deadline — do it whenever."}
        </p>
        {hireError && (
          <div className="notice bad" role="status">
            {hireError}
          </div>
        )}
        {openCoaches.length === 0 ? (
          <div className="emptystate">Every coach in the league is under contract.</div>
        ) : (
          openCoaches.map((c) => (
            <div key={c.id} className="lobby-row">
              <div>
                <p className="pname">
                  {c.name}
                  <span className="ppos">{c.role}</span>
                </p>
                <p className="lobby-sub">
                  {ROLE_LABEL[c.role]}
                  {c.age ? ` · age ${c.age}` : ""}
                  {c.origin === "retiredPlayer" ? " · former player" : ""}
                  {c.scheme ? ` · ${schemeLabel(c.scheme)}` : ""}
                  {c.role === "HC"
                    ? ` · game mgmt ${c.gameManagement ?? "—"}, discipline ${c.discipline ?? "—"}`
                    : ` · play-calling ${c.playCallIq ?? "—"}`}
                </p>
                {/* against the man he'd replace */}
                {(() => {
                  const now = staff[c.role];
                  if (!now) return <p className="lobby-sub">Fills your vacant {ROLE_LABEL[c.role].toLowerCase()} job.</p>;
                  const d = headline(c) - headline(now);
                  return (
                    <p className="lobby-sub" style={{ color: d > 0 ? "var(--good)" : d < 0 ? "var(--bad)" : undefined }}>
                      Replaces {now.name} ({d > 0 ? "+" : ""}
                      {d} on {c.role === "HC" ? "game management" : "play-calling"})
                    </p>
                  );
                })()}
              </div>
              <div className="lobby-actions">
                {/* the same rating badge the coaching draft shows */}
                <span className="ovrpill" aria-label={`Overall ${ratingOf(c)}`}>{ratingOf(c)}</span>
                <button
                  type="button"
                  className="btn-primary"
                  // closed buttons used to ask "let him go?" and then be refused
                  disabled={hiring || hiringClosed || (marketLive && !yourTurn)}
                  title={
                    hiringClosed
                      ? `Hiring is closed until ${lockedUntil(s)}.`
                      : marketLive && !yourTurn
                        ? "You can hire only on your turn."
                        : undefined
                  }
                  onClick={() => {
                    if (hiringRef.current) return;
                    // it fires whoever holds the job, on the spot
                    const now = staff[c.role];
                    if (now && !confirm(`Hire ${c.name} as ${ROLE_LABEL[c.role].toLowerCase()}? ${now.name} is let go.`)) return;
                    hiringRef.current = true;
                    setHiring(true);
                    setHireError(null);
                    void (marketLive ? actions.coachingMarketTurn({ coachId: c.id, turn }) : actions.hireCoach(c.id))
                      .then((res) => {
                        if (!res.ok) setHireError(res.reason ?? "That hire didn't go through.");
                      })
                      .finally(() => {
                        hiringRef.current = false;
                        setHiring(false);
                      });
                  }}
                >
                  {marketLive && staff[c.role] ? `Replace ${staff[c.role]!.name} (uses your turn)` : `Hire as ${c.role}`}
                </button>
              </div>
            </div>
          ))
        )}
      </Panel>
      <Footer>
        <button type="button" className="btnlink btn-primary" onClick={() => nav("/hub")}>
          Return to team hub
        </button>
      </Footer>
    </GdPage>
  );
}

/**
 * The offseason coaching market, as a board: whose turn, in what order, and
 * what the turn can do. The rules shown here are enforced by the server
 * (`decideCoachingMarketTurn`); the buttons are disabled to say so, not to
 * protect anything.
 */
function MarketBoard({
  market,
  code,
  expiring,
  mine,
}: {
  market: CoachingMarketState;
  code: string;
  expiring: Coach[];
  mine: CoachingChange[];
}) {
  const s = useStore();
  const actions = useLeagueActions();
  const h = market.hiring;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const onClock = coachingMarketOnTheClock(s);
  const delegated = isMarketDelegated(s, code);
  const open = market.status === "open";
  const yours = open && onClock === code;
  const order = h ? roundOrder(h, h.round) : [];
  const label = (t: string) => TEAMS_BY_CODE[t]?.abbr ?? t;
  const last = h?.moves.slice(-6).reverse() ?? [];
  return (
    <div className="notice" role="status" data-testid="coaching-market-board">
      <strong>
        {!open
          ? "This offseason's coaching market has closed."
          : !h
            ? "The coaching market opens after free agency."
            : h.complete
              ? "The coaching market is over."
              : `Coaching market — round ${h.round} of ${h.maxRounds}`}
      </strong>{" "}
      {market.departures.length} coaches left jobs around the league (fired, retired or out of contract).
      {mine.length > 0 && ` Left your staff: ${mine.map((d) => `${d.departed} (${d.role}, ${d.reason})`).join(", ")}.`}
      {expiring.length > 0 && ` Contracts up: ${expiring.map((c) => `${c.name} (${c.role}, ${ratingOf(c)} OVR)`).join(", ")}.`}
      {open && h && !h.complete && (
        <>
          <div data-testid="coaching-market-clock">
            {yours ? "It's your turn." : `${onClock ? label(onClock) : "—"} is on the clock.`}{" "}
            <TurnClock stage={s.stage} yourTurn={yours} team={onClock ?? null} />
          </div>
          <p className="cs-note">
            Round order ({h.round % 2 === 1 ? "best record first" : "reversed — the snake"}):{" "}
            {order.map((t, i) => (
              <span key={t} style={{ fontWeight: i === h.turnIndex ? 700 : 400, opacity: i < h.turnIndex ? 0.5 : 1 }}>
                {label(t)}
                {i < order.length - 1 ? " · " : ""}
              </span>
            ))}
          </p>
          <p className="cs-note">
            On your turn you may hire one available coach or pass. Hiring over someone on your staff lets him go (he can't
            come back to you) and uses the turn. Every team acts before the next round starts. The market ends after a
            round in which nobody hires, after round {h.maxRounds}, or when no coach is left; coaches released on the way
            go back into the pool for later turns. If you run out of time, your staff takes your turn: it fills your most
            important open job, or passes. A job still empty when the market ends is filled for you in the same order as
            round 1, head coach first. An expiring coach you don't replace is re-signed for two years.
          </p>
          <MarketDelegation code={code} />
          <button
            type="button"
            className="btn-primary"
            disabled={!yours || busy || delegated}
            onClick={() => {
              setBusy(true);
              setErr(null);
              void actions
                .coachingMarketTurn({ pass: true, turn: coachingTurnToken(s) })
                .then((r) => !r.ok && setErr(r.reason ?? "That didn't go through."))
                .finally(() => setBusy(false));
            }}
          >
            Pass this turn
          </button>
          {err && <div className="notice bad">{err}</div>}
          {last.length > 0 && (
            <p className="cs-note">
              Latest:{" "}
              {last
                .map((m) =>
                  m.kind === "pass"
                    ? `${label(m.team)} passed${m.by === "staff" ? " (staff)" : ""}`
                    : `${label(m.team)}${m.by === "staff" ? "'s staff" : ""} hired ${s.coaches[m.coachId!]?.name ?? "a coach"} (${m.role})${m.replaced ? `, replacing ${m.replaced}` : ""}`,
                )
                .join(" · ")}
            </p>
          )}
        </>
      )}
      {h?.complete && (
        <p className="cs-note">
          Ended {h.endedBy === "quiet" ? "after a round with no hires" : h.endedBy === "limit" ? "at the round limit" : "with nobody left to hire"}
          {h.fallback.length > 0 ? `; ${h.fallback.length} empty job${h.fallback.length === 1 ? "" : "s"} filled by the final safety` : ""}.
        </p>
      )}
    </div>
  );
}

/**
 * "Let staff handle the market" — hand this GM's remaining turns to the staff,
 * and take them back while the market is open. Two clicks to hand over, one to
 * take back; the explanation says what the staff will and will not do.
 */
function MarketDelegation({ code }: { code: string }) {
  const s = useStore();
  const actions = useLeagueActions();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const delegated = isMarketDelegated(s, code);
  const run = (go: () => Promise<{ ok: boolean; reason?: string }>) => {
    setBusy(true);
    setErr(null);
    void go()
      .then((r) => {
        if (!r.ok) setErr(r.reason ?? "That didn't go through.");
        else setConfirming(false);
      })
      .finally(() => setBusy(false));
  };
  return (
    <div data-testid="market-delegation" data-delegated={delegated ? "true" : "false"}>
      {delegated ? (
        <>
          <p role="status">
            <strong>Your staff is playing your market turns.</strong> Each time it&rsquo;s your turn it fills your most
            important open job or passes, and you don&rsquo;t wait on a clock.
          </p>
          <button type="button" className="btnlink" disabled={busy} onClick={() => run(() => actions.resumeMarket())}>
            {busy ? "Taking back…" : "Take my turns back"}
          </button>
        </>
      ) : confirming ? (
        <div className="stage-confirm">
          <p className="cs-note">
            Your staff will take each of your remaining turns: it hires the best coach it can find for your most
            important open job (head coach first) — never one you let go this market, never over a coach you already
            have — and passes when no job is open. It follows the same rules as your own turns, only your team&rsquo;s
            turns are taken, and you can take them back any time before the market closes. Hires already made stay.
          </p>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => run(() => actions.delegateMarket())}>
            {busy ? "Handing over…" : "Yes, let staff handle it"}
          </button>{" "}
          <button type="button" className="btnlink" disabled={busy} onClick={() => setConfirming(false)}>
            Keep my turns
          </button>
        </div>
      ) : (
        <button type="button" className="btnlink" disabled={busy} onClick={() => setConfirming(true)}>
          Let staff handle the market
        </button>
      )}
      {err && <div className="notice bad">{err}</div>}
    </div>
  );
}
