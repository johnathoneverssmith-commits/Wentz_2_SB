/**
 * The "waiting on X of Y GMs" readiness gate. It is always the bottom-most
 * element on a screen. The viewer toggles their own ready state; other human
 * GMs auto-ready a moment after the stage loads. When all are ready:
 *  - by default `tryAdvance()` runs the stage transition, then `onAdvance()`;
 *  - if `action` is given (e.g. the hub's "simulate the week"), it runs instead.
 *
 * Online it is the same control over a different machine, and the difference
 * is worth stating because it is the whole point of the mode. The other GMs
 * are people: nobody auto-readies, and "waiting on 2 of 4" means two humans
 * who may be asleep. And this client does not advance the league — it tells
 * the server it is ready, and the server decides, either when the last GM
 * readies up or when the phase clock runs out and the absent GMs' staffs act
 * for them. So the local transition is skipped entirely, and the new stage
 * arrives the same way any other change does: pushed.
 */
import { BettingWait } from "@/components/BettingWait";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { playingText, usePlaying } from "@/state/playing";
import { openSlots as countOpenSlots, rosterGate } from "@/state/rules";
import { lastLeagueId, onlineSession } from "@/state/online";
import { CopyButton } from "@/components/CopyButton";
import { currentScreen, STAGE_HOME, STAGE_READY_LABEL } from "@/state/stageMachine";
import { stepOf } from "@/state/reveal";
import { advanceWanted } from "@/state/advanceWanted";
import { isInSeason, onEngineIssue, onEngineUpgrade, useStore } from "@/state/store";
import { useLeagueActions } from "@/state/useLeagueActions";

/** Stages whose last check-in simulates the next block of games. */
const BLOCK_GATES = new Set(["offseasonDepthChart", "midseasonDepthChart", "leagueDevelopments"]);

export function ReadinessGate({
  title,
  onAdvance,
  label,
  action,
  disabled: disabledProp = false,
  disabledHint: hintProp,
  secondary,
  note,
}: {
  title?: string;
  onAdvance: (route: string) => void;
  /** override the button copy (defaults to the stage's label). */
  label?: string;
  /** run this instead of `tryAdvance` when everyone is ready. */
  action?: () =>
    | { route: string }
    | { moved: boolean; route: string }
    | Promise<{ route: string } | { moved: boolean; route: string }>;
  disabled?: boolean;
  disabledHint?: string;
  /** a related control shown beside the main button (stacked below on a phone) */
  secondary?: ReactNode;
  /** said in place of "Ready when you are": what this GM is ready with */
  note?: ReactNode;
}) {
  const actions = useLeagueActions();
  const hintId = useId();
  const online = actions.online;
  // An online league is remembered but not connected (the resume failed, or
  // is still trying): pressing this would move a private copy of the league
  // on, and nothing would reach the other GMs. Hold it until it reconnects.
  const detached = !online && lastLeagueId() !== null;
  const disabled = disabledProp || detached;
  const disabledHint = detached ? "Reconnect to your league to continue" : hintProp;
  const gms = useStore((s) => s.gms);
  const readiness = useStore((s) => s.readiness);
  const viewerGmId = useStore((s) => s.viewerGmId);
  const stage = useStore((s) => s.stage);
  const setReady = useStore((s) => s.setReady);
  const autoReadyNonViewers = useStore((s) => s.autoReadyNonViewers);
  const tryAdvance = useStore((s) => s.tryAdvance);

  // you first: "qa_2 — pending · You — pending · qa_1 — pending" hid the one
  // check-in that is yours to give among the others
  const humans = gms
    .filter((g) => g.isHuman)
    .sort((a, b) => Number(b.id === viewerGmId) - Number(a.id === viewerGmId));
  const readyCount = humans.filter((g) => readiness[g.id]).length;
  const viewerReady = !!readiness[viewerGmId];

  // Starting the league is the one transition that waits for the seats as
  // well as the people in them; see `rosterGate`. Every later stage passes
  // this trivially, so the extra term costs nothing after kickoff.
  //
  // Built from the subscribed `gms`/`stage` rather than a `getState()` read,
  // so the gate re-renders the moment somebody claims the last seat — which
  // is the one time anyone is watching it.
  const seatsOpen = countOpenSlots({ gms, stage } as Parameters<typeof countOpenSlots>[0]);
  const heldForSeats = !rosterGate({ gms, stage } as Parameters<typeof rosterGate>[0]);
  const allReady = readyCount === humans.length && !heldForSeats;
  const isCommissioner = onlineSession()?.isCommissioner ?? false;

  useEffect(() => {
    // online the other GMs are people, and a person is ready when they say so
    // — including while the league is remembered but not connected, when this
    // used to mark them ready on the local copy and show them as ready
    if (online || detached) return;
    const t = setTimeout(() => autoReadyNonViewers(), 1400);
    return () => clearTimeout(t);
  }, [stage, autoReadyNonViewers, online, detached]);

  // Always call the latest onAdvance, and never drop it once the transition
  // has run: several screens unmount this gate the moment the stage changes
  // (League Setup locks, the FA window closes, the bracket hides it after the
  // Super Bowl), and swallowing the navigation there strands the player on
  // a screen whose stage has already moved on. The timer itself is still
  // cancelled on re-render so a transition can't be triggered twice.
  const [busy, setBusy] = useState(false);
  // a block of games takes a while on the league server; after a few
  // seconds of "Simulating…" say so, rather than look stuck
  const nowPlaying = usePlaying();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) {
      setSlow(false);
      return;
    }
    const t = setTimeout(() => setSlow(true), 8_000);
    return () => clearTimeout(t);
  }, [busy]);
  const [readyError, setReadyError] = useState<string | null>(null);
  const [resetCode, setResetCode] = useState<{ name: string; code: string } | null>(null);
  const [managing, setManaging] = useState<string | null>(null);
  const onAdvanceRef = useRef(onAdvance);
  onAdvanceRef.current = onAdvance;
  const advancingRef = useRef(false);
  // When the engine could not be had, the move was not made and everyone stays checked in. Retry clears the notice;
  // this is what then makes the move again, instead of leaving a gate that says "moving on…" and does nothing.
  const [engineIssue, setEngineIssueMsg] = useState<string | null>(null);
  useEffect(() => onEngineIssue(setEngineIssueMsg), []);
  const [engineUpgrade, setEngineUpgradeHeld] = useState(false);
  useEffect(() => onEngineUpgrade((u) => setEngineUpgradeHeld(u !== null)), []);
  useEffect(() => {
    // the server owns the transition online; it arrives on the stream
    // (and while the engine is reported down there is nothing to try until Retry clears it)
    if (!advanceWanted({ online, allReady, engineIssue, engineUpgrade })) return;
    const t = setTimeout(async () => {
      if (advancingRef.current) return;
      advancingRef.current = true;
      setBusy(true);
      try {
        const res = await (action ? action() : tryAdvance());
        const moved = "moved" in res ? res.moved : true;
        if (moved) onAdvanceRef.current(res.route);
      } finally {
        advancingRef.current = false;
        setBusy(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [allReady, action, tryAdvance, online, engineIssue, engineUpgrade]);

  // An old stage's screen, opened again (the back button, a link from the
  // history) after the league moved on: its gate showed the *current*
  // stage's button — "Ready to advance to the draft" under last season's
  // results — and checked the GM into a stage they had never looked at.
  const { pathname } = useLocation();
  const goTo = useNavigate();
  const step = useStore((s) => stepOf(s, s.viewerGmId));
  const here = currentScreen(stage, step);
  const elsewhere =
    online &&
    pathname !== here.route &&
    pathname !== STAGE_HOME[stage] &&
    Object.values(STAGE_HOME).includes(pathname);
  if (elsewhere) {
    return (
      <div className="readiness">
        <div className="readiness-top">
          <p>The league has moved on</p>
          <span>It&rsquo;s at {here.label} now</span>
        </div>
        <button type="button" className="btn-primary" style={{ width: "100%" }} onClick={() => goTo(here.route)}>
          Go to {here.label}
        </button>
      </div>
    );
  }

  const waiting = humans.length - readyCount;
  // everyone else is in: this press is the one that moves the league
  const lastIn = humans.every((g) => g.id === viewerGmId || readiness[g.id]);

  return (
    <div className="readiness">
      <div className="readiness-top">
        <p>{title ?? "Readiness"}</p>
        {/* the one thing on the page that changes without the player doing
            anything — other GMs readying up — so it's worth announcing */}
        <span aria-live="polite" className={note ? "gd-next-note" : undefined}>
          {heldForSeats
            ? `Waiting on ${seatsOpen} more ${seatsOpen === 1 ? "GM" : "GMs"} to join`
            : waiting === 0
              ? "All GMs ready"
              : // a solo dynasty: "Waiting on 1 of 1 GM", meaning you
                humans.length === 1 && humans[0]!.id === viewerGmId
                ? (note ?? "Ready when you are")
                : `Waiting on ${waiting} of ${humans.length} GM${humans.length === 1 ? "" : "s"}`}
        </span>
      </div>
      <div className="gmchiprow">
        {humans.map((g) => (
          <div key={g.id} className={`gmchip ${readiness[g.id] ? "ready" : "pending"}`}>
            <span className="dot" />
            {g.id === viewerGmId ? "You" : g.name} &mdash; {readiness[g.id] ? "ready" : "pending"}
            {/* the seat and password controls are rare and drastic; they sat
                beside every GM's name at every check-in */}
            {online && isCommissioner && g.id !== viewerGmId && (
              <button
                type="button"
                className="btnlink"
                style={{ marginLeft: 6, fontSize: 11 }}
                aria-expanded={managing === g.id}
                onClick={() => setManaging((m) => (m === g.id ? null : g.id))}
              >
                {managing === g.id ? "close" : "manage"}
              </button>
            )}
            {/* a GM who quit: without this the league waited a full phase
                clock on them at every stage, and nobody could replace them */}
            {online && isCommissioner && g.id !== viewerGmId && !heldForSeats && managing === g.id && (
              <button
                type="button"
                className="btnlink"
                style={{ marginLeft: 6, fontSize: 11 }}
                disabled={busy}
                onClick={() => {
                  if (
                    !confirm(
                      `Take ${g.name} out of the league?

` +
                        `The AI runs ${g.teamCode} from now on, and the team is listed as open under ` +
                        `your invite code for someone new to take over.`,
                    )
                  ) {
                    return;
                  }
                  setBusy(true);
                  void actions
                    .vacateSeat(g.teamCode)
                    .then((res) => {
                      if (!res.ok) setReadyError(res.reason ?? "Couldn't open that seat.");
                    })
                    .finally(() => setBusy(false));
                }}
              >
                open seat
              </button>
            )}
            {/* a GM locked out: accounts have no email, so the commissioner
                issues a one-time code and passes it on */}
            {online && isCommissioner && g.id !== viewerGmId && managing === g.id && (
              <button
                type="button"
                className="btnlink"
                style={{ marginLeft: 6, fontSize: 11 }}
                disabled={busy}
                onClick={() => {
                  const session = onlineSession();
                  if (!session) return;
                  setBusy(true);
                  void session.client
                    .issueResetCode(session.leagueId, g.teamCode)
                    // shown on the page rather than in an alert, which many
                    // browsers won't let you copy from
                    .then(({ name, code }) => setResetCode({ name, code }))
                    .catch((err: unknown) => setReadyError(err instanceof Error ? err.message : "Couldn't make a code."))
                    .finally(() => setBusy(false));
                }}
              >
                reset code
              </button>
            )}
            {online && isCommissioner && g.id !== viewerGmId && managing === g.id && (
              <button
                type="button"
                className="btnlink"
                style={{ marginLeft: 6, fontSize: 11 }}
                disabled={busy}
                onClick={() => {
                  const session = onlineSession();
                  if (!session) return;
                  if (!confirm(`Make ${g.name} the commissioner? You'll lose the commissioner's controls.`)) return;
                  setBusy(true);
                  void session.client
                    .transferCommissioner(session.leagueId, g.teamCode)
                    .then(() => actions.refresh())
                    .then(() => setManaging(null))
                    .catch((err: unknown) =>
                      setReadyError(err instanceof Error ? err.message : "Couldn't hand over the role."),
                    )
                    .finally(() => setBusy(false));
                }}
              >
                make commissioner
              </button>
            )}
          </div>
        ))}
        {Array.from({ length: seatsOpen }, (_, i) => (
          <div key={`open-${i}`} className="gmchip open">
            <span className="dot" />
            Empty seat &mdash; nobody yet
          </div>
        ))}
      </div>

      {heldForSeats && (
        <p className="readiness-held">
          The league can't start until every seat is taken — otherwise whoever joins later
          arrives to a fantasy draft that already happened.
          {isCommissioner
            ? seatsOpen === 1
              ? " If he isn't coming, you can start without him and the AI will run the empty team."
              : " If they aren't coming, you can start without them and the AI will run the empty teams."
            : seatsOpen === 1
              ? " Your commissioner can start without him if he isn't coming."
              : " Your commissioner can start without them if they aren't coming."}
        </p>
      )}
      <div className="readiness-actions" style={secondary ? { display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-start" } : undefined}>
      <button
        className="btn-primary"
        style={secondary ? { flex: "1 1 200px" } : { width: "100%" }}
        // Simulating a week is sixteen games over HTTP; without this the
        // player clicks, nothing visibly happens for a second or two, and
        // clicks again.
        disabled={disabled || busy}
        aria-describedby={disabled && disabledHint ? hintId : undefined}
        aria-busy={busy || undefined}
        aria-pressed={viewerReady}
        onClick={() => {
          if (!online) {
            setReady(viewerGmId, !viewerReady);
            return;
          }
          setBusy(true);
          setReadyError(null);
          void actions
            .readyUp(!viewerReady)
            .then((res) => {
              // a refused or dropped press looked like a button that did nothing
              if (!res.ok) {
                setReadyError(res.reason ?? "Couldn't reach the league. Try again.");
                return;
              }
              // the server may have moved the league on the strength of this
              const next = useStore.getState().stage;
              if (next !== stage) onAdvanceRef.current("/");
              // checked in and still waiting: to the checkpoint, where the
              // wait is explained and the commissioner can move it on (a
              // check-in on camp results otherwise left them on the results)
              else if (!viewerReady) onAdvanceRef.current("/");
            })
            .finally(() => setBusy(false));
        }}
      >
        {busy
          ? // an in-season press plays games, and so does the last check-in
            // before a block — that one takes a while, and "Saving…" for
            // fifteen seconds read as stuck
            isInSeason(stage) || (lastIn && BLOCK_GATES.has(stage))
            ? nowPlaying
              ? playingText(nowPlaying)
              : "Simulating…"
            : "Saving…"
          : disabled
            ? (disabledHint ?? "Not ready yet")
            : viewerReady
              ? heldForSeats
                ? "You're ready — waiting on the empty seats"
                : // everyone's in and the next stage is being built; "waiting
                  // on the league" read as stuck in a solo dynasty
                  waiting === 0
                  ? "Everyone's in — moving on…"
                  : "You're ready — waiting on the league"
              : (label ?? STAGE_READY_LABEL[stage])}
      </button>
      {secondary}
      </div>
      {disabled && disabledHint && <p id={hintId} className="readiness-held">{disabledHint}</p>}
      <BettingWait />
      {/* the button is a toggle, but once pressed it read as a status line —
          nobody guessed a second press takes the check-in back */}
      {online && viewerReady && !busy && !disabled && (
        <p style={{ margin: "6px 0 0", fontSize: 11.5, color: "var(--ink-faint)" }}>
          Changed your mind? Press it again to take your check-in back while the others finish.
        </p>
      )}
      {slow && (
        <p role="status" style={{ margin: "8px 0 0", fontSize: 11.5, color: "var(--ink-faint)" }}>
          Still working — simulating a block of games can take a minute or two on the league server. You can
          leave this page; the league moves on either way.
        </p>
      )}
      {readyError && (
        <p className="form-error" role="status" style={{ margin: "8px 0 0" }}>
          {readyError}
        </p>
      )}
      {resetCode && (
        <div className="notice" role="status" style={{ marginTop: 10 }}>
          Reset code for <strong>{resetCode.name}</strong>:{" "}
          <span className="oswald" style={{ fontSize: 15, letterSpacing: "0.08em", userSelect: "all" }}>
            {resetCode.code}
          </span>{" "}
          <CopyButton text={resetCode.code} />
          <br />
          Send it to him. On the sign-in screen he chooses &ldquo;Forgot your password?&rdquo; and
          enters it with a new password. It works once, for 24 hours.{" "}
          <button
            type="button"
            className="btnlink sm"
            onClick={() => setResetCode(null)}
          >
            Done
          </button>
        </div>
      )}

      {heldForSeats && isCommissioner && (
        <button
          type="button"
          className="btnlink readiness-force"
          disabled={busy}
          onClick={() => {
            const teams = seatsOpen === 1 ? "team" : "teams";
            if (
              !confirm(
                `Start without the missing ${seatsOpen === 1 ? "GM" : "GMs"}?

` +
                  `The AI runs the empty ${teams} until someone joins with your invite code; ` +
                  `he'll take a team as it stands then.`,
              )
            ) {
              return;
            }
            setBusy(true);
            void actions
              .forceAdvance()
              .then((res) => {
                if (!res.ok) {
                  setReadyError(res.reason ?? "The league wouldn't start.");
                  return;
                }
                const next = useStore.getState().stage;
                if (next !== stage) onAdvanceRef.current("/");
              })
              .finally(() => setBusy(false));
          }}
        >
          Start without {seatsOpen === 1 ? "him" : "them"} — the AI takes the {seatsOpen === 1 ? "empty team" : "empty teams"}
        </button>
      )}
    </div>
  );
}
