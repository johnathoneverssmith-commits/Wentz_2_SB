import { SetupCreationNotice } from "./journey/SetupCreationNotice";
// shell-wide: setup, the how-it-works drawer and the 44px phone tap targets live here
import "./journey/journey.css";
import { usePending } from "@/state/pending";
import { playingText, usePlaying } from "@/state/playing";
import { leaveForDynasty } from "@/state/leagueOrigin";
import { useEffect, useRef, useState } from "react";
import { goLocal, lastLeagueId, onlineSession } from "@/state/online";
import { SaveBackup } from "./SaveBackup";
import { NewDynastyConfirm } from "./NewDynastyConfirm";
import { LeagueWire } from "./LeagueWire";
import { TurnClock } from "./TurnClock";
import { TurnAlerts } from "./TurnAlerts";
import { displaySeasonFor } from "@/state/stageMachine";
import { NavLink, useLocation, useNavigate } from "react-router-dom";

import { currentScreen } from "@/state/stageMachine";
import { stepOf } from "@/state/reveal";
import { useOnlineSync } from "@/state/useLeagueActions";
import { useGameAudio } from "@/audio/useGameAudio";

import { SoundControl } from "./SoundControl.tsx";
import { MotionControl } from "@/motion/MotionControl";
import { isOnline } from "@/state/online";
import {
  dismissPriorSaveFailure,
  isInSeason,
  onPriorSaveFailure,
  onSaveCorrupted,
  onSaveRecovered,
  chooseMockForThisDynasty,
  dismissResetRefused,
  onEngineChoice,
  onEngineIssue,
  onEngineUpgrade,
  confirmEngineUpgrade,
  type EngineUpgrade,
  onResetRefused,
  onSaveStateChange,
  retryEngine,
  saveStatus,
  useStore,
} from "@/state/store";
import { engineLabel, engineOf } from "@/sim/engineMode";
import { EngineProgressLine } from "@/components/EngineProgressLine";
import { useSetupCreating } from "@/components/journey/SetupCreationNotice";
import type { SaveStatus } from "@/state/durableSave";
import { teamFullName } from "@/data/teams";
import { viewerWeek } from "@/state/reveal";
import { onTheClock as faOnTheClock } from "@/state/freeAgencyEvent";
import { contractOnTheClock } from "@/state/contractEvents";
import { coachingOnTheClock } from "@/state/coachingDraft";
import { onTheClock as deadlineOnTheClock, pendingFor } from "@/state/tradeDeadline";

import { HowItWorksDock } from "./HowItWorksDock";
import { RankChip } from "@/visual/RankChip";
import { AtmosphereBackdrop } from "@/visual/AtmosphereBackdrop";
import { UnitGradesDock } from "./UnitGradesDock";
import "./app-shell.css";
import { useTeamTheme } from "./useTeamTheme.ts";
import { cardsCheckpoint } from "@/state/eventReveals";
import { Crown, SportsIcon, type SportsIconName } from "./roster/SportsPresentation";
import "./roster/sports-shell.css";

/** The viewer's team, for the counts the rail badges show. */
function teamCodeOf(s: { gms: { id: string; teamCode: string }[]; viewerGmId: string }): string {
  return s.gms.find((g) => g.id === s.viewerGmId)?.teamCode ?? "";
}

interface NavItem {
  to: string;
  label: string;
  group?: string;
}

const IN_SEASON_NAV: NavItem[] = [
  { to: "/hub", label: "Weekly Team Hub" },
  { to: "/game-plan", label: "Game Plan" },
  { to: "/bracket", label: "Playoff Bracket" },
  { to: "/roster", label: "Roster & Cap", group: "Front office" },
  { to: "/roster?tab=cap", label: "Finances & Cap" },
  { to: "/league-rosters", label: "League Rosters" },
  { to: "/coaching", label: "Coaching Staff" },
  { to: "/hot-seat", label: "Your Job" },
  { to: "/trade", label: "Trade History" },
  { to: "/free-agency", label: "Free Agent Market" },
  { to: "/schedule", label: "Full Schedule", group: "League" },
  { to: "/games", label: "Game History", group: "League" },
  { to: "/league-stats", label: "League Stats" },
  { to: "/player-stats", label: "Player Statistics" },
  { to: "/history", label: "League History" },
  { to: "/fantasy", label: "Fantasy Football" },
];

/**
 * Reference screens that are safe to browse from any offseason stage.
 *
 * Trade Proposal was missing, which is backwards: the offseason is when
 * trades happen, and it's when the league sends offers. A GM could be sitting
 * on two of them with no way to reach the screen from the rail.
 */
const OFFSEASON_REFERENCE_NAV: NavItem[] = [
  { to: "/roster", label: "Roster & Cap" },
  { to: "/roster?tab=cap", label: "Finances & Cap" },
  { to: "/league-rosters", label: "League Rosters" },
  { to: "/trade", label: "Trade History" },
  // Signing is asynchronous now — there is no free-agency stage to visit, so
  // the market has to be reachable from wherever you happen to be.
  { to: "/free-agency", label: "Free Agent Market" },
  { to: "/coaching", label: "Coaching Staff" },
  { to: "/hot-seat", label: "Your Job" },
  { to: "/history", label: "League History" },
  { to: "/fantasy", label: "Fantasy Football" },
];

/** Points betting exists only in online leagues, where the server keeps the points. */
const withBetting = (items: NavItem[], offered: boolean): NavItem[] => (isOnline() && offered ? [...items, { to: "/betting", label: "Betting", group: items.some((i) => i.group === "League") ? "League" : undefined }] : items);

/** The fortune shop, where the server has it and the league switched it on. */
const withShop = (items: NavItem[], offered: boolean): NavItem[] => (isOnline() && offered ? [...items, { to: "/shop", label: "Fortune Shop", group: items.some((i) => i.group === "League") ? "League" : undefined }] : items);

/** The events screen, while this season has cards to show. */
const withEvents = (items: NavItem[], offered: boolean): NavItem[] =>
  offered ? [...items, { to: "/events", label: "Random events", group: items.some((i) => i.group === "League") ? "League" : undefined }] : items;

const active = ({ isActive }: { isActive: boolean }) => (isActive ? "active" : "");

/**
 * Take everyone to Game Day when a week is actually played.
 *
 * Single-player the action that simulates the week also routes to the screen
 * that shows it. Online the week is played by the server, so the result
 * arrives as a state change with nothing to carry anyone there — GMs got new
 * standings and never saw a game, which is the whole point of playing one.
 *
 * Driven by the league's own `pendingGameDay` rather than by whoever clicked,
 * so the GM who readied last and the three who were already waiting all land
 * on the same screen. It fires on the change, not on the value, so reloading
 * or navigating away afterwards doesn't drag you back.
 */
function useGameDayArrival(): void {
  const nav = useNavigate();
  const { pathname } = useLocation();
  const pending = useStore((s) => s.pendingGameDay);
  const key = pending ? `${pending.phase}-${pending.week}-${pending.gameIds.length}` : null;
  const seen = useRef<string | null>(key);
  useEffect(() => {
    if (!isOnline()) {
      seen.current = key;
      return;
    }
    if (key && key !== seen.current && pathname !== "/game-day") {
      seen.current = key;
      nav("/game-day");
      return;
    }
    seen.current = key;
  }, [key, nav, pathname]);
}

/** A press the server has not answered for a moment: said out loud, so nobody presses it again wondering. */
function ServerWorking() {
  const pending = usePending();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending) return setSlow(false);
    const t = setTimeout(() => setSlow(true), 700);
    return () => clearTimeout(t);
  }, [pending]);
  if (!slow) return null;
  return (
    <div className="notice" role="status" data-testid="server-working" style={{ position: "fixed", left: "50%", top: 8, transform: "translateX(-50%)", zIndex: 1000, pointerEvents: "none" }}>
      <strong>Working on it…</strong> no need to press again.
    </div>
  );
}

/** The league server is playing a block: every GM sees how far along it is, and why a roster change has to wait. */
function LeaguePlaying() {
  const now = usePlaying();
  if (!now) return null;
  return (
    <div className="notice" role="status" data-testid="league-playing" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
      <strong>{playingText(now)}</strong> The results arrive together when the last game is done. Roster and game-plan changes wait
      until then; you can leave this page.
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  useTeamTheme();
  const location = useLocation();
  const railRef = useRef<HTMLElement>(null);
  // on a phone the rail is a strip that scrolls sideways: bring the current
  // screen's link into view, so a GM never has to hunt for where they are
  useEffect(() => {
    const rail = railRef.current;
    const here = rail?.querySelector<HTMLElement>("a.active");
    if (!rail || !here || rail.scrollWidth <= rail.clientWidth) return;
    rail.scrollLeft = Math.max(0, here.offsetLeft - (rail.clientWidth - here.offsetWidth) / 2);
  }, [location.pathname, location.search]);
  useGameDayArrival();
  // in an online league, take the server's copy whenever it says the league
  // moved; inert (and it costs nothing) in a single-player game
  useOnlineSync();
  // the score follows where you are; the cues follow what happens to you.
  // Silent until the player turns it on — see `SoundControl`.
  useGameAudio();
  // losing a dynasty to a silent storage failure is the worst bug this app
  // could have, so it is the one thing the shell always says out loud
  const [saveBroken, setSaveBroken] = useState(false);
  useEffect(() => onSaveStateChange(setSaveBroken), []);
  // while saves are failing, leaving the page loses the unsaved play: ask first
  useEffect(() => {
    if (!saveBroken) return;
    const warn = (e: BeforeUnloadEvent): void => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [saveBroken]);
  // the last session ended with saves failing: what loaded is the last write that landed
  const [priorFailure, setPriorFailure] = useState<SaveStatus | null>(null);
  useEffect(() => onPriorSaveFailure(setPriorFailure), []);
  // the newest stored record was unreadable; the one before it was loaded
  const [recoveredAt, setRecoveredAt] = useState<number | null | undefined>(undefined);
  useEffect(() => onSaveRecovered(setRecoveredAt), []);
  // a save that failed to *read back* is a different failure from one that
  // failed to write — the player is looking at a fresh league right now and
  // needs to know that isn't the dynasty they left, not just that saving is
  // currently broken
  const [saveCorrupted, setSaveCorrupted] = useState(false);
  useEffect(() => onSaveCorrupted(setSaveCorrupted), []);
  // the dynasty's simulator is fixed; if it is the real engine and the engine is unreachable, play stops here
  const [engineIssue, setEngineIssueMsg] = useState<string | null>(null);
  useEffect(() => onEngineIssue(setEngineIssueMsg), []);
  const creatingSetup = useSetupCreating();
  const [engineChoice, setEngineChoice] = useState(false);
  useEffect(() => onEngineChoice(setEngineChoice), []);
  // the game engine was rebuilt since this dynasty last played: nothing moves until the player confirms
  const [engineUpgrade, setEngineUpgradeState] = useState<EngineUpgrade | null>(null);
  useEffect(() => onEngineUpgrade(setEngineUpgradeState), []);
  // a new dynasty that was not started because the current one could not be kept first
  const [refusedReset, setRefusedReset] = useState<ReturnType<typeof Object> | null>(null);
  useEffect(() => onResetRefused(setRefusedReset as never), []);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryNote, setRetryNote] = useState<string | null>(null);
  const simMode = useStore((s) => engineOf(s));
  const lastSaveLabel = (): string | null => {
    const st = saveStatus();
    if (!st.okAt) return null;
    return `the last save landed ${new Date(st.okAt).toLocaleTimeString()}${st.okSeason ? `, season ${st.okSeason}` : ""}${st.okWeek ? `, week ${st.okWeek}` : ""}`;
  };
  // things waiting on the GM, so an offer doesn't sit unseen on a screen
  // they had no reason to open
  const offers = useStore((s) =>
    s.trades.filter((t) => t.status === "offered" && t.toTeam === teamCodeOf(s)).length,
  );
  const navBadges = { "/trade": offers };
  const eventsOffered = useStore((s) => engineOf(s) !== "mock" && !!cardsCheckpoint(s));
  const stage = useStore((s) => s.stage);
  const paused = useStore((s) => !!s.pause);
  const season = useStore((s) => s.season);
  const week = useStore(viewerWeek);
  const gms = useStore((s) => s.gms);
  const viewerGmId = useStore((s) => s.viewerGmId);
  const newLeague = useStore((s) => s.newLeague);
  const navTo = useNavigate();

  const teamCode = gms.find((g) => g.id === viewerGmId)?.teamCode;
  // your turn in a turn-based event, flagged on the rail: a turn left too
  // long is one your staff takes for you
  const yourTurn = useStore((s) => {
    const me = teamCodeOf(s);
    if (!me) return false;
    if ((s.stage === "fantasyDraft" || s.stage === "offseasonDraft") && s.draft) {
      return s.draft.pickOrder[s.draft.currentPickIndex] === me;
    }
    if (s.stage === "freeAgency" || s.stage === "midseasonFreeAgency") return faOnTheClock(s) === me;
    if (s.stage === "coachingDraft") return coachingOnTheClock(s) === me;
    if (s.stage === "offseasonContracts" || s.stage === "offseasonResign") return contractOnTheClock(s) === me;
    if (s.stage === "tradeDeadline") return pendingFor(s, me) != null;
    return false;
  });
  // who the clock is running for, when it isn't you
  const clockTeam = useStore((s) => {
    if ((s.stage === "fantasyDraft" || s.stage === "offseasonDraft") && s.draft) {
      return s.draft.pickOrder[s.draft.currentPickIndex] ?? null;
    }
    if (s.stage === "freeAgency" || s.stage === "midseasonFreeAgency") return faOnTheClock(s);
    if (s.stage === "coachingDraft") return coachingOnTheClock(s);
    if (s.stage === "offseasonContracts" || s.stage === "offseasonResign") return contractOnTheClock(s) ?? null;
    if (s.stage === "tradeDeadline" && s.tradeDeadline) {
      const a = s.tradeDeadline.active;
      return a ? (a.awaiting === "recipient" ? a.toTeam : a.fromTeam) : deadlineOnTheClock(s);
    }
    return null;
  });
  const session = onlineSession();
  // points betting is offered only where the server can run it and this league plays it (or this GM has points or bets to look at)
  const [bettingOffered, setBettingOffered] = useState(false);
  const [shopOffered, setShopOffered] = useState(false);
  useEffect(() => {
    let live = true;
    if (session) void session.client.sideGames(session.leagueId).then((v) => {
      if (!live) return;
      setBettingOffered(v.betting.page);
      setShopOffered(!!v.fortune?.page);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [session?.leagueId, stage]); // eslint-disable-line react-hooks/exhaustive-deps
  const step = useStore((st) => stepOf(st, st.viewerGmId));
  const screen = currentScreen(stage, step);
  // the tab title too: a league left open in a background tab is how most
  // async turns get noticed
  useEffect(() => {
    // and a count of offers waiting on you, so a background tab shows it too
    document.title = yourTurn
      ? "● Your turn — Franchise Sim"
      : offers > 0
        ? `(${offers}) Franchise Sim`
        : "Franchise Sim";
  }, [yourTurn, offers]);
  const seasonScreens = isInSeason(stage);
  const inSetup = stage === "setup";

  return (
    <div className="app sports-shell">
      <button type="button" className="ui-skip" onClick={() => document.getElementById("franchise-main")?.focus()}>Skip to content</button>
      <nav ref={railRef} className="rail" aria-label="Main">
        <div className="brand">
          <span className="mark" aria-hidden="true"><Crown/></span>
          <div>
            <b>WENTZ 2 SB</b>
            <span>{teamCode ? teamFullName(teamCode) : "No team yet"}</span>
            {session && <span style={{ display: "block", opacity: 0.7 }}>{session.leagueName}</span>}
          </div>
        </div>
        {teamCode && <div className="rail-rank"><RankChip team={teamCode} /></div>}
        <div className="stagechip">
          {screen.label} · {displaySeasonFor(season, stage)}
          {week ? ` · Wk ${week}` : ""}
        </div>
        {session && <TurnClock stage={stage} yourTurn={yourTurn} team={clockTeam} />}

        {inSetup && (
          <>
            <NavLink to="/setup" className={active}>
              League Setup
            </NavLink>
            <p className="railnote">Pick your team and league rules, then mark ready to begin.</p>
          </>
        )}

        {!inSetup && seasonScreens && renderGroupedNav(withShop(withBetting(withEvents(IN_SEASON_NAV, eventsOffered), bettingOffered), shopOffered), navBadges, location.search)}

        {!inSetup && !seasonScreens && (
          <>
            <div className="railgroup">Current stage</div>
            <NavLink to={screen.route} className={active}>
              {screen.label}
              {yourTurn && (
                <span className="railbadge" aria-label="your turn">
                  Your turn
                </span>
              )}
            </NavLink>
            <div className="railgroup">Reference</div>
            {renderGroupedNav(withShop(withBetting(withEvents(OFFSEASON_REFERENCE_NAV, eventsOffered), bettingOffered), shopOffered), navBadges, location.search)}
          </>
        )}

        {session && !inSetup && <LeagueWire />}
        <div className="spacer" />
        {session && <TurnAlerts yourTurn={yourTurn} stageLabel={screen.label} offers={offers} />}
        <SoundControl />
        <MotionControl />
        {!inSetup && (
          <NavLink to="/setup" className={active}>
            League settings
          </NavLink>
        )}
        <NavLink to="/online" className={active}>
          Online leagues
        </NavLink>
        {import.meta.env.DEV && (
          <NavLink to="/gallery" className={active}>
            Screen Gallery
          </NavLink>
        )}
        {/* solo-save controls; a detached online copy isn't the solo save */}
        {!onlineSession() && lastLeagueId() === null && <SaveBackup />}
        {/* a solo-save control: inside an online league it read as though it
            could wipe the league */}
        {/* an online league remembered but not connected: the way out is back
            to the solo save, not a brand-new one over the top of it */}
        {!session && lastLeagueId() !== null && (
          <button
            className="reset"
            onClick={() => {
              goLocal();
              if (!leaveForDynasty()) navTo("/");
            }}
            title="Your online league stays in the lobby; this switches this device back to your solo dynasty."
          >
            Play single-player
          </button>
        )}
        {!session && lastLeagueId() === null && (
        <button
          className="reset"
          onClick={() => setConfirmingReset(true)}
          title="Solo play on this device. For a league real people can join, use Online leagues above."
        >
          New solo dynasty
        </button>
        )}
      </nav>
      {confirmingReset && (
        <NewDynastyConfirm
          onCancel={() => setConfirmingReset(false)}
          onStart={(force) => {
            setConfirmingReset(false);
            // a new league starts at setup — staying on the current screen left
            // you looking at (say) rookie signings for a league with no team.
            // And forget an online league this browser couldn't reconnect to —
            // otherwise the new solo game is treated as a disconnected copy
            // of it, and every move is refused
            goLocal();
            void newLeague(undefined, undefined, force ? { discardUnkept: true } : undefined);
            navTo("/setup");
          }}
        />
      )}
      <main className="app-main" id="franchise-main" tabIndex={-1}>
        <AtmosphereBackdrop />
        {session && paused && (
          // the commissioner paused the league (online): shown to every connected GM, announced to screen readers
          <div className="notice bad league-paused" role="status" aria-live="polite" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            <strong>The league is paused.</strong> The commissioner has stopped the clock; nothing advances and
            moves are held until they resume. Your decisions so far are safe.
          </div>
        )}
        {session && <LeaguePlaying />}
        <ServerWorking />
        {!creatingSetup && <EngineProgressLine className="notice" />}
        {engineUpgrade && (
          <div className="notice bad" role="alert" data-testid="engine-upgrade" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            <strong>The game engine has been updated.</strong> This dynasty was last played on engine{" "}
            <code>{engineUpgrade.from.slice(0, 8)}</code>; this page now carries <code>{engineUpgrade.to.slice(0, 8)}</code>.
            The older engine isn&rsquo;t available any more, so the dynasty can only carry on on the new one. Everything already
            played keeps its results and your schedule is unchanged, but games from here on are played by the new engine, and the
            play-by-play of earlier games may no longer match what you watched. Nothing has been played or changed yet. After you
            upgrade, Game Day carries on by itself; if you were fast-forwarding or finishing a week, press that button again.{" "}
            <button type="button" className="btnlink sm" data-testid="confirm-engine-upgrade" onClick={() => confirmEngineUpgrade()}>
              Upgrade the engine
            </button>
          </div>
        )}
        {engineIssue && (
          <div className="notice bad" role="alert" data-testid="engine-unavailable" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            <strong>Play is stopped.</strong> {engineIssue}{" "}
            <button
              type="button"
              className="btnlink sm"
              disabled={retrying}
              onClick={async () => {
                setRetrying(true);
                setRetryNote(null);
                const ok = await retryEngine();
                setRetrying(false);
                setRetryNote(ok ? null : "Still can\u2019t reach the engine.");
              }}
            >
              {retrying ? "Checking…" : "Retry"}
            </button>
            {retryNote && <span role="status"> {retryNote}</span>}
            {engineChoice && (
              <>
                {" "}
                <span>This older save never recorded which simulator it uses and has no games to tell. Retry with the engine running, or choose the built-in Mock simulation for it (permanent for this dynasty):</span>{" "}
                <button type="button" className="btnlink sm" data-testid="choose-mock" onClick={() => chooseMockForThisDynasty()}>
                  Play this dynasty on the Mock simulation
                </button>
              </>
            )}
          </div>
        )}
        {saveCorrupted && (
          <div className="notice bad" role="status" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            <strong>Your saved dynasty couldn&rsquo;t be read.</strong> What you&rsquo;re looking at
            now is a fresh one, not the one you left — the old save was unreadable rather than
            gone, and a copy of the raw data has been kept in this browser's storage in case it can
            be recovered. Playing on from here will not get it back.
          </div>
        )}
        {saveBroken && (
          <div className="notice bad" role="alert" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            <strong>This dynasty isn&rsquo;t being saved.</strong> The browser refused to write to
            storage (full, or blocked by a private window). Play continues, but closing this tab
            will lose everything since the last successful save
            {lastSaveLabel() ? <> — {lastSaveLabel()}</> : null}. Download a backup now: it holds
            everything up to this moment and can be restored from here later.
            <SaveBackup inline />
          </div>
        )}
        {priorFailure && !saveBroken && (
          <div className="notice bad" role="status" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            {priorFailure.unsavedTail ? (
              <>
                <strong>Your last action wasn&rsquo;t saved.</strong> The page was closed or reloaded a
                moment after a change, before it reached storage, so this is the save from just before it
                — redo that last step.
              </>
            ) : (
              <>
                <strong>Some progress from your last session wasn&rsquo;t saved.</strong> Saving was
                failing when it ended, so this is the last save that landed
                {priorFailure.okAt
                  ? <> ({new Date(priorFailure.okAt).toLocaleString()}{priorFailure.okSeason ? `, season ${priorFailure.okSeason}` : ""}{priorFailure.okWeek ? `, week ${priorFailure.okWeek}` : ""})</>
                  : null}
                . If you downloaded a backup afterwards, restore it:
                <SaveBackup inline />
              </>
            )}{" "}
            <button type="button" className="btnlink sm" onClick={dismissPriorSaveFailure}>
              Dismiss
            </button>
          </div>
        )}
        {recoveredAt !== undefined && (
          <div className="notice bad" role="status" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            <strong>Your latest save couldn&rsquo;t be read, so the one before it was loaded</strong>
            {recoveredAt ? <> (from {new Date(recoveredAt).toLocaleString()})</> : null}. You may
            have lost the last few moves. The unreadable copy is kept aside in this browser.
          </div>
        )}
        <SetupCreationNotice />
        {children}
        {refusedReset && (
          <div className="notice bad" role="alert" data-testid="reset-refused" style={{ maxWidth: 820, margin: "0 auto 16px" }}>
            <strong>A new dynasty wasn&rsquo;t started.</strong> A recovery copy of your current dynasty couldn&rsquo;t be made in this
            browser (storage full or blocked), so nothing was replaced. Download a backup first, or start the new dynasty anyway and
            lose the current one.{" "}
            <SaveBackup inline />{" "}
            <button
              type="button"
              className="btnlink sm"
              onClick={() => {
                const r = refusedReset as unknown as { seed: number; config: never };
                dismissResetRefused();
                void newLeague(r.seed, r.config, { discardUnkept: true });
                navTo("/setup");
              }}
            >
              Start anyway — lose current dynasty
            </button>{" "}
            <button type="button" className="btnlink sm" onClick={dismissResetRefused}>Dismiss</button>
          </div>
        )}
        {simMode === "mock" && ["/hub", "/game-day", "/bracket"].includes(location.pathname) && (
          <div className="notice" role="status" data-testid="mock-mode" style={{ maxWidth: 820, margin: "16px auto 0", fontSize: 12.5 }}>
            <strong>{engineLabel("mock")}.</strong> This dynasty was begun on the simplified built-in simulator (no play-by-play,
            weather or full box scores), and it stays on it; a dynasty never changes simulator midway. New dynasties are played on
            the full game engine, which runs in your browser.
          </div>
        )}
        {/* desktop: two floating buttons. Phone: one solid bar along the bottom edge, so neither sits on a control */}
        <div className="dock-bar">
          <HowItWorksDock />
          <UnitGradesDock teamCode={teamCode} />
        </div>
      </main>
    </div>
  );
}

/** Count of things waiting on the GM at a route, shown as a rail badge. */
function renderGroupedNav(items: NavItem[], badges: Record<string, number> = {}, search = "") {
  const out: React.ReactNode[] = [];
  let lastGroup: string | undefined;
  for (const item of items) {
    if (item.group && item.group !== lastGroup) {
      out.push(
        <div className="railgroup" key={`g-${item.group}`}>
          {item.group}
        </div>,
      );
      lastGroup = item.group;
    }
    const badge = badges[item.to] ?? 0;
    const rosterQueryMatches = (new URLSearchParams(search).get("tab") === "cap") === item.to.includes("?tab=cap");
    out.push(
      <NavLink key={item.to} to={item.to} aria-current={item.to.startsWith("/roster") ? rosterQueryMatches ? "page" : false : undefined} className={({ isActive }) => isActive && (item.to.startsWith("/roster") ? rosterQueryMatches : true) ? "active" : ""}>
        <SportsIcon name={navIconFor(item.to)} className="sports-nav-icon"/>
        {item.label}
        {badge > 0 && (
          <span className="railbadge" aria-label={`${badge} waiting`}>
            {badge}
          </span>
        )}
      </NavLink>,
    );
  }
  return out;
}

function navIconFor(to: string): SportsIconName {
  if (to.includes("tab=cap")) return "coins";
  if (to === "/hub") return "home";
  if (to.includes("schedule") || to.includes("game-plan")) return "calendar";
  if (to.includes("trade")) return "trade";
  if (to.includes("roster") || to.includes("coaching")) return "roster";
  if (to.includes("history") || to.includes("bracket")) return "star";
  return "file";
}
