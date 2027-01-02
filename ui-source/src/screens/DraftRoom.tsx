import { ReadinessGate } from "@/components/ReadinessGate";
import { draftBoardOpen } from "@/state/rules";
import { pruneComparison } from "@/components/decisions/decision-view";
import { DecisionFrame, DecisionHeading, DecisionSortControl, DecisionComparison, CompareToggle, ConfirmDecision, toggleComparison } from "@/components/decisions/DecisionWorkspace";
import { DraftContext } from "@/components/decisions/DraftContext";
import { sortDecisionRows, resolveDecision, type DecisionRow, type DecisionSort } from "@/components/decisions/decision-view";
import { unitReport } from "@/state/unitReport";
import { CommissionerTakeTurn } from "@/components/CommissionerTakeTurn";
import { useEffect, useMemo, useRef, useState } from "react";
import { ListEmpty } from "@/components/ListEmpty";
import { DisabledReason } from "@/components/DisabledReason";
import { listScope, useListMemory, useProfileRoute, profileLeague, useScrollMemory } from "@/state/listMemory";
import { projectedRookieRange, projectedSlot } from "@/sim/draft-outcomes";
import { displaySeason } from "@/state/stageMachine";
import { playerPoolOf } from "@/state/universe";
import { useNavigate } from "react-router-dom";

import { GradePill, OvrPill, TeamBadge } from "@/components/bits";
import { FullScreenOverlay } from "@/components/FullScreenOverlay";
import { positionFilterLabel, positionMatches, useListFilter } from "@/components/ListFilter";
import { PlayerDossier } from "@/components/PlayerDossier";
import "@/components/player-dossier.css";
import { useLeagueActions } from "@/state/useLeagueActions";
import { lastLeagueId } from "@/state/online";
import { Card, CardHeader, Footer, Panel, Tabs, Ticker, useTabs } from "@/components/primitives";
import { FitTag } from "@/components/FitTag";
import { NeedsFilter } from "@/components/NeedsFilter";
import { RosterNeeds } from "@/components/RosterNeeds";
import { TEAMS_BY_CODE } from "@/data/teams";
import type { DraftMode, Player, Position } from "@/domain";
import { draftTargetsFor, humanDraftRounds } from "@/state/rules";
import { bestAvailable, draftValue, picksMadeBy, useStore } from "@/state/store";
import { teamRoster, viewerTeamCode } from "@/state/selectors";
import { fitFor } from "@/state/unitReport";
import { posLabel } from "@/util/format";
import { PickMoments } from "@/components/PickMoments";
import { ScoutingBrief } from "@/components/ScoutingBrief";
import { draftHype, HYPE_HEADLINE } from "@/state/draftHype";
import { expectedRatings } from "@/state/draftBoard";
import { HUMAN_POINTS, pointsSpent, reportsFor } from "@/state/scouting";

interface Available {
  id: string;
  name: string;
  position: Position;
  age: number;
  ovr: number;
  sub: string;
  /** scouting: measurements, projected draft range and the note (rookie board) */
  scout?: string;
}

export function DraftRoom() {
  const s = useStore();
  const nav = useNavigate();
  const { active, setActive } = useTabs("available");
  const draftMode: string = s.draft?.mode ?? s.stage;
  // Board view memory: per league, team and draft (season + kind), so the next
  // draft never inherits this one's filters.
  const memoryScope = listScope({ seed: s.seed, team: viewerTeamCode(s), generation: `${s.season}:${draftMode}`, list: "draft-board" });
  const [boardView, rememberBoard] = useListMemory(
    memoryScope,
    { sort: "board", limit: 100 },
    { sort: (v) => ["board", "name", "rating", "age", "scouted"].includes(v), limit: (v) => v >= 100 && v <= 5000 },
  );
  const sort = boardView.sort as DecisionSort;
  const setSort = (v: DecisionSort) => rememberBoard({ sort: v });
  const [compared, setCompared] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const boardLimit = boardView.limit;
  const setBoardLimit = (fn: (n: number) => number) => rememberBoard({ limit: fn(boardView.limit) });
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  const profile = useProfileRoute(profileLeague(s.seed));
  const inspect: Player | null = (profile.id && s.players[profile.id]) || null;
  const setInspect = (p: Player | null) => (p ? profile.open(p.id) : profile.close());
  useEffect(() => {
    if (profile.id && !s.players[profile.id]) profile.close();
  }, [profile.id, s.players]); // eslint-disable-line react-hooks/exhaustive-deps
  // one pick in flight at a time: on a slow connection a second click used
  // to send a second pick, and a refused one said nothing at all
  // (the ref, because state lags: two clicks before a re-render both passed)
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const pick = (id: string): void => {
    if (pickingRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    setPickError(null);
    void actions
      .makeDraftPick(id)
      .then((r) => {
        if (!r.ok) setPickError(r.reason ?? "That pick didn't go through.");
      })
      .finally(() => {
        pickingRef.current = false;
        setPicking(false);
      });
  };

  const code = viewerTeamCode(s);
  // what each prospect would add to your starting units (public grades only)
  const fit = useMemo(() => (code ? fitFor({ players: s.players }, code) : null), [s.players, code]);
  const startDraft = useStore((st) => st.startDraft);
  const actions = useLeagueActions();
  // online, a human GM's pick is someone's decision, not the CPU's — the
  // board used to read the same for both
  const gmOf = (team: string): string | undefined => s.gms.find((g) => g.isHuman && g.teamCode === team)?.name;
  const autoReady = useStore((st) => st.autoReadyNonViewers);

  const isDraftStage = s.stage === "fantasyDraft" || s.stage === "offseasonDraft";
  /**
   * Which draft this stage *wants*. Only the start effect below should use
   * it: it is the thing a stale board is compared against.
   */
  const stageMode: DraftMode = s.stage === "fantasyDraft" ? "fantasy" : "rookie";
  /**
   * Which draft is actually on the screen, which is what every label and the
   * board itself have to follow.
   *
   * These two part company for exactly as long as the "draft complete"
   * overlay is up. Completing the board advances the stage from inside
   * `makePick`, but the overlay deliberately keeps the player here until they
   * press it — so the stage already reads `fantasyDraftSummary` while the
   * fantasy draft is still the thing being looked at. Deriving the labels
   * from the stage meant the last thing you saw after your own fantasy draft
   * was a header reading "2026 Rookie Draft", an "Available Prospects" tab,
   * and a board of college juniors.
   */
  const mode: DraftMode = s.draft?.mode ?? stageMode;

  useEffect(() => {
    // Online the draft belongs to the server: it is made when the stage opens,
    // and arrives with the league. Making one here would be this client
    // inventing its own board — a different order per GM, and picks the server
    // would refuse because they are against a draft only this browser can see.
    if (actions.online) return;
    // also for a board already finished with the league still on the draft (a save left there): starting it again
    // keeps the board and moves the league on
    if (isDraftStage && (!s.draft || s.draft.mode !== stageMode || !draftBoardOpen(s))) startDraft(stageMode);
  }, [isDraftStage, s, stageMode, startDraft, actions.online]);

  // No draft and no draft stage: this is a stale link or a reload ahead of
  // the league (online the board only exists once the server opens the
  // stage). "Setting up…" would sit there forever — go where the league is.
  useEffect(() => {
    if (!s.draft && !isDraftStage) nav("/", { replace: true });
  }, [s.draft, isDraftStage, s.stage, nav]);

  // Reaching the manual-pick threshold completes the board and advances the
  // stage from inside `makePick` itself. That used to double as the exit —
  // this screen silently navigated itself away the instant the stage moved,
  // which fixed the old "no functional exit" deadlock but replaced it with a
  // teleport: the player never saw the board finish. Playtest finding 1a asks
  // for an explicit moment to leave instead, so the stage change now just
  // reveals a "draft complete" overlay (below) rather than triggering nav().

  const draft = s.draft;
  const taken = useMemo(() => new Set(draft?.results.map((r) => r.selectedId) ?? []), [draft]);
  const onClockTeam = draft ? draft.pickOrder[draft.currentPickIndex] : undefined;
  const yourPick = onClockTeam === code;
  // how many picks a GM makes before the board completes itself
  // (`draftThresholdMet`): one round of the rookie draft, or the
  // commissioner's number in a fantasy draft — none when it's all by hand
  // (a rookie first round is every first-round pick a team holds — a GM who
  // traded for a second one makes both by hand)
  const handRounds = humanDraftRounds(s.config);
  const handPicks: number | null =
    mode === "rookie"
      ? handRounds === null
        ? null
        : (draft?.pickOrder ?? []).filter((c, i) => c === code && (draft?.roundOf?.[i] ?? Math.floor(i / Math.max(1, Object.keys(s.teams).length)) + 1) <= handRounds).length
      : (s.config.draftSimulateAfterPicks ?? null);
  const complete = draft ? draft.currentPickIndex >= draft.pickOrder.length : false;
  // how much hand-drafting this GM still owes before the board finishes itself
  const threshold = s.config.draftSimulateAfterPicks;
  const picksLeftForYou =
    threshold == null || !code ? 0 : Math.max(0, threshold - picksMadeBy(s, code));

  // the whole board, best first — filtered *before* the display slice so a
  // position filter can always reach every player at that position (a K/P
  // would otherwise never appear in the top 100 by overall)
  const available = useMemo<Available[]>(() => {
    if (!draft) return [];
    if (mode === "rookie") {
      return s.draftClass
        .filter((p) => !taken.has(p.id))
        // by projected draft position, the board's order; the college grade only splits a tie
        .sort((a, b) => projectedSlot(a) - projectedSlot(b) || b.collegeOverall - a.collegeOverall)
        .map((p) => ({
          id: p.id,
          name: p.name,
          position: p.position,
          age: p.age,
          ovr: p.collegeOverall,
          // the typical rookie OVR for his projected draft slot — the college
          // grade is the board's slot on a college scale and runs well above
          // it, and a late-rounder's range is far wider than a top pick's
          sub: (() => {
            const [lo, hi] = projectedRookieRange(p);
            return `${p.school} · ${p.classYear} · projected rookie OVR ${lo}–${hi}`;
          })(),
          scout: [
            `${Math.floor(p.heightIn / 12)}'${p.heightIn % 12}" · ${p.weightLb} lb${p.fortyTime ? ` · ${p.fortyTime}s 40` : ""}`,
            p.projectedRange ? `projected ${p.projectedRange}` : "",
            p.scoutingNote,
          ]
            .filter(Boolean)
            .join(" · "),
        }));
    }
    // everyone on a fantasy board is unsigned, so "Free agent" under every
    // name said nothing; where he ranks at his position on the board does
    const atPosition = new Map<string, number>();
    return (
      Object.values(s.players)
        .filter((p) => !taken.has(p.id) && !p.retired)
        // Ordered the way the league values players, not by raw overall.
        // Sorting on `overall` alone put a 95 kicker at the top of a 640-pick
        // board, level with Lamar Jackson and Micah Parsons, while the app's
        // own evaluator — the suggested pick ("the AI would take") right
        // above this table — correctly had the quarterback first. That is the
        // same complaint that got the old "Projected" column deleted: its
        // ranking was "based on overall rating rather than position-adjusted
        // value". The column went; the list behind it kept doing it.
        // `draftValue` is the positional premium the CPU drafts on (QB +10,
        // EDGE +8 … K and P -14), so the board now reads like a board.
        .sort((a, b) => draftValue(b.overall, b.position) - draftValue(a.overall, a.position))
        .map((p) => ({
          id: p.id,
          name: p.name,
          position: p.position,
          age: p.age,
          ovr: p.overall,
          sub:
            // a single-player fantasy pool keeps each player's last team on
            // him until he's drafted: "Indianapolis" under Lamar Jackson read
            // as if he were already spoken for
            (p.free_agent ? undefined : TEAMS_BY_CODE[p.nfl_team]?.label) ??
            (() => {
              const n = (atPosition.get(p.position) ?? 0) + 1;
              atPosition.set(p.position, n);
              return `${posLabel(p.position)}${n} on the board`;
            })(),
        }))
    );
  }, [draft, mode, s.players, s.draftClass, taken]);

  // One control set for the board: a name search as well as a position, and
  // the same `position` drives the league draft board tab below.
  // the board is in draft-board order; search and position are the controls
  // scouting (rookie draft, leagues that opted in): this GM's own reports only
  const scoutingOn = mode === "rookie" && !!s.config.scouting && !!code && !!draft;
  const myReports = useMemo(() => (scoutingOn ? reportsFor(s, code!, draft!.year) : {}), [scoutingOn, s.scouting, code, draft?.year]); // eslint-disable-line react-hooks/exhaustive-deps
  // what "sort by scouted projections" reads: a report's estimate, else the public projection for his draft slot
  const projections = useMemo(() => (scoutingOn ? expectedRatings(s.draftClass, 1) : null), [scoutingOn, s.draftClass]);
  const sortedAvailable = useMemo(
    () => sortDecisionRows(available.map(p => ({...p, rating:p.ovr, scouted: myReports[p.id]?.estimate ?? projections?.get(p.id)})), sort === "scouted" && !scoutingOn ? "board" : sort),
    [available, sort, scoutingOn, myReports, projections],
  );
  const market = useListFilter<Available>(sortedAvailable, boardLimit, undefined, memoryScope);
  useScrollMemory(memoryScope, sortedAvailable.length > 0);
  // public figures only (never potential): what a comparison may show
  const publicRow = (p: Available): DecisionRow => ({id:p.id,name:p.name,position:p.position,rating:p.ovr,ratingLabel:mode === "rookie" ? "College grade" : "OVR",age:p.age,context:[p.sub,p.scout].filter(Boolean).join(" · ")});
  const publicRows = available.map(publicRow);
  useEffect(()=>setCompared(ids=>pruneComparison(ids,available)),[available]);
  useEffect(() => setConfirming(null), [draft?.currentPickIndex]);
  useEffect(() => { if (!yourPick || !available.some(p => p.id === confirming)) setConfirming(null); }, [yourPick, available, confirming]);
  const filtered = market.shown;
  const posFilter = market.position;

  // AI picks are no longer driven from here. `startDraft` sweeps the board
  // up to the first pick a human owes, and `makePick` sweeps again after
  // every human pick — both server-side online, both in the store locally
  // (the same `runAiPicks`, which is need/strategy/difficulty-aware). A
  // screen-local useEffect polling every 200ms and taking literal #1
  // overall used to stand in for that and is why the AI drafted by pure
  // overall regardless of position or need.

  useEffect(() => {
    // single-player only: it marks the other GMs ready on this device, and
    // online they are people — the gate showed "gm_kc — ready" for a GM who
    // hadn't checked in
    if (complete && !actions.online && lastLeagueId() === null) {
      const t = setTimeout(() => autoReady(), 700);
      return () => clearTimeout(t);
    }
  }, [complete, autoReady, actions.online]);

  // reset the on-the-clock overlay each time it becomes your pick
  useEffect(() => {
    if (yourPick) setOverlayDismissed(false);
  }, [yourPick, draft?.currentPickIndex]);

  // The AI-style suggestion walks every player on the board (need per position,
  // surplus lines, shortlist). It depends on the store alone, not on the search
  // box or the sort, so typing used to redo it on every keystroke: a lazy,
  // once-per-state value keeps it off that path and still reads fresh state the
  // moment `s` changes (a pick, a trade, a sign).
  const bestPick = useMemo(() => {
    let v: string | null | undefined;
    return (): string | null => (v === undefined ? (v = bestAvailable(s)) : v);
  }, [s]);

  const contextUnits = useMemo(() => {
    if (!draft || !code) return [];
    const view = mode === "fantasy" ? {...s,players:Object.fromEntries(draft.results.flatMap(r=>r.selectedId&&s.players[r.selectedId]?[[r.selectedId,s.players[r.selectedId]!]]:[]))} : s;
    return unitReport(view,code).units;
  }, [s,code,draft,mode]);

  if (!draft) {
    return (
      <Card>
        <CardHeader badge="FS" title="Draft Room" subtitle="Setting up…" />
        <div className="panel open">
          <div className="emptystate">Building the draft board…</div>
        </div>
      </Card>
    );
  }

  // read the board rather than a constant: the fantasy draft's length is a
  // league setting, and this used to say "Round 3 of 20" in a ten-round draft
  const maxRounds = draft.roundOf?.length
    ? Math.max(...draft.roundOf)
    : Math.max(1, Math.round(draft.pickOrder.length / Object.keys(s.teams).length));
  const round =
    draft.roundOf?.[Math.min(draft.currentPickIndex, draft.pickOrder.length - 1)] ??
    Math.floor((draft.currentPickIndex / draft.pickOrder.length) * maxRounds) + 1;
  const myResults = draft.results.filter((r) => r.teamCode === code);
  // in a fantasy draft every roster is being rebuilt from the pool, so the
  // only players that count are the ones drafted so far — not whoever still
  // carries this team's code from the pre-draft pool
  const myRoster = !code
    ? []
    : mode === "fantasy"
      ? myResults.map((r) => s.players[r.selectedId ?? ""]).filter((p): p is NonNullable<typeof p> => !!p)
      : teamRoster(s, code);
  // early in a fantasy draft nearly every position is empty, and a tag on
  // all hundred rows saying so told the GM nothing
  const sparseRoster = new Set(myRoster.map((p) => p.position)).size < 7;
  // the same need-weighted pick the AI would make for this roster, offered
  // as a one-click suggestion whenever it's the viewer's turn
  // your stars first: the highest target still on the board (the draft
  // preview is where they're set — they used to go nowhere)
  const myTargets = draftTargetsFor(s, s.viewerGmId);
  const pointsLeft = scoutingOn ? Math.max(0, HUMAN_POINTS - pointsSpent(s, code!, draft!.year)) : 0;
  // the talk about this class: public information, and sometimes wrong (`state/draftHype.ts`)
  const hype = mode === "rookie" ? draftHype(s.draftClass, s.seed ?? 0, draft.year) : null;
  const topTarget = mode === "rookie" ? myTargets.find((id) => available.some((a) => a.id === id)) : undefined;
  const suggestedId = yourPick && !complete ? (topTarget ?? bestPick()) : null;
  const suggested = suggestedId ? available.find((a) => a.id === suggestedId) : undefined;

  return (
    <DecisionFrame kind="draft" code={code}><Card maxWidth={1440}>
      <PickMoments />
      {yourPick && !complete && !overlayDismissed && (
        <FullScreenOverlay
          kicker="On the clock"
          big={`The ${TEAMS_BY_CODE[code!]!.city} ${TEAMS_BY_CODE[code!]!.name} are on the clock`}
          note="Tap or click anywhere to make your selection."
          onDismiss={() => setOverlayDismissed(true)}
        />
      )}
      {!isDraftStage && (
        <FullScreenOverlay
          kicker="Draft complete"
          big="Every pick is in."
          note={`Tap or click anywhere to continue to the ${draft.mode === "fantasy" ? "Fantasy Draft Summary" : "Rookie Draft Summary"}.`}
          onDismiss={() => nav("/")}
        />
      )}

      <DecisionHeading code={code} title="Draft Room" subtitle={`${displaySeason(s)} ${mode === "fantasy" ? "Fantasy Draft" : "Rookie Draft"} · Round ${Math.min(round,maxRounds)} · ${mode === "rookie" ? "Linear" : cap(draft.order)}`} />
      {mode === "rookie" && !complete && hype && (
        <h2 className="draft-hype" data-testid="draft-hype">{HYPE_HEADLINE[hype]}</h2>
      )}
      <ScoutingBrief profile={mode === "fantasy" ? (playerPoolOf(s) === "legacy" ? undefined : s.dna?.profile) : s.draftClassProfile} kind={mode === "fantasy" ? "league" : "class"} />
      <Ticker
        stats={[
          {
            label: "On the clock",
            value: complete ? "Complete" : onClockTeam ? TEAMS_BY_CODE[onClockTeam]!.label : "—",
            className: yourPick ? "accent" : undefined,
          },
          { label: "Pick", value: `${Math.min(draft.currentPickIndex + 1, draft.pickOrder.length)} / ${draft.pickOrder.length}`, className: "sm" },
          // when you're up next, which waiting on thirty other teams is about
          (() => {
            if (complete || yourPick || !code)
              return { label: "Your picks", value: handPicks != null && !complete ? `${myResults.length} of ${handPicks}` : myResults.length };
            // every hand pick made: the rest are the automatic draft's, and
            // "your next pick #37 · 14 away" promised a turn that never comes
            if (handPicks != null && myResults.length >= handPicks)
              return { label: "Your picks", value: `${myResults.length} — the rest are automatic`, className: "sm" };
            const next = draft.pickOrder.indexOf(code, draft.currentPickIndex);
            return next < 0
              ? { label: "Your next pick", value: "None left", className: "sm" }
              : {
                  label: "Your next pick",
                  value: `#${next + 1} · ${next - draft.currentPickIndex} away`,
                  className: "sm",
                };
          })(),
          { label: "Roster", value: myRoster.length },
        ]}
      />
      <div className="decision-layout"><div className="decision-main">
      {/* nothing said the board finishes itself: a GM drafting along found
          the draft over and fifteen players they never chose */}
      {handPicks != null && !complete && (
        <p style={{ margin: "0 26px 10px", fontSize: 12, color: "var(--ink-faint)" }}>
          {mode === "rookie"
            ? `The first ${handRounds === 1 ? "round is" : `${handRounds} rounds are`} picked by hand${handPicks === 1 ? " — you have one pick in it" : handPicks ? ` — you have ${handPicks} picks in ${handRounds === 1 ? "it" : "them"}` : ` — you have no picks in ${handRounds === 1 ? "it" : "them"}`}. After ${handRounds === 1 ? "it" : "them"}, your staff makes your remaining picks and the rest of the draft is made automatically.`
            : `Each GM makes ${handPicks === 1 ? "one pick" : `${handPicks} picks`} by hand. Once everyone has, the rest of the draft is made automatically, for every team.`}
        </p>
      )}
      <Tabs
        tabs={[
          { id: "available", label: mode === "fantasy" ? "Available Players" : "Available Prospects" },
          { id: "mine", label: "Your Players" },
          { id: "needs", label: "Team Needs" },
          { id: "board", label: "League Draft Board" },
        ]}
        active={active}
        onChange={setActive}
      />

      {active !== "needs" && (
        <div style={{ padding: "12px 26px", display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
          {active === "available" && !complete && <NeedsFilter roster={myRoster} positions={market.positions} value={posFilter} onChange={market.setPosition} />}
          {market.controls}<DecisionSortControl value={sort} onChange={setSort} ratingLabel={mode === "rookie" ? "College grade" : undefined} scouted={scoutingOn}/>
        </div>
      )}

      <Panel id="available" open={active === "available"}>
        {yourPick && !complete && (
          <div
            className="team-callout"
            style={{ marginBottom: 12, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}
            role="status"
          >
            <span style={{ flex: 1, minWidth: 200 }}>
              You're on the clock
              {suggested ? (
                <>
                  {" "}
                  {/* not "best fit": that's the sort below, by what a player adds to
                      your starting units, and it tagged this pick a "Minor upgrade"
                      beside three Major ones. This is value at the position,
                      weighed against your needs — the pick the AI would make. */}
                  — {suggested.id === topTarget ? "your top target" : "the AI would take"}:{" "}
                  <strong style={{ color: "var(--ink)" }}>{suggested.name}</strong>{" "}
                  <span style={{ color: "var(--ink-dim)", fontWeight: 500 }}>
                    ({posLabel(suggested.position)}, {suggested.ovr} {mode === "rookie" ? "college grade" : "OVR"})
                  </span>
                </>
              ) : (
                " — make your selection."
              )}
            </span>
            {suggested && (
              <button
                className="btn-primary draft-pick"
                disabled={picking}
                onClick={() => setConfirming(suggested.id)}
              >
                {picking ? "Drafting…" : `Draft ${suggested.name}`}
              </button>
            )}
          </div>
        )}
        {/* between picks the board is all greyed-out Draft buttons; say what
            the wait is good for — the stars are what the staff takes if this
            GM's clock runs out */}
        {!yourPick && !complete && onClockTeam && code && actions.online && (
          <div className="notice" role="status" style={{ marginBottom: 12 }}>
            {TEAMS_BY_CODE[onClockTeam]?.label ?? onClockTeam} is on the clock.{" "}
            {mode === "rookie"
              ? "Star the prospects you want, in order — if your own clock runs out, your staff drafts your top star still on the board."
              : "If your own clock runs out, your staff drafts the best fit left on your board."}
            <CommissionerTakeTurn team={onClockTeam} />
          </div>
        )}
        {pickError && (
          <div className="notice bad" role="status">
            {pickError}
          </div>
        )}
        {filtered.length === 0 && (available.length === 0 ? (
          <ListEmpty kind="none">Nobody is left on the board.</ListEmpty>
        ) : (
          <ListEmpty kind="filtered" onClear={market.clear}>
            {market.query.trim() === ""
              ? `No ${positionFilterLabel(posFilter)} left on the board.`
              : `Nobody on the board matches “${market.query.trim()}”${posFilter !== "ALL" ? ` among ${positionFilterLabel(posFilter)}` : ""}.`}{" "}
            {available.length} {available.length === 1 ? "prospect is" : "prospects are"} hidden by your filters.
          </ListEmpty>
        ))}
        {!complete && !yourPick && (
          <DisabledReason>
            Draft buttons unlock on your pick{onClockTeam ? ` — ${TEAMS_BY_CODE[onClockTeam]?.abbr ?? onClockTeam} is on the clock` : ""}. You can search, sort, scout and compare in the meantime.
          </DisabledReason>
        )}
        {mode === "rookie" && (
          <p className="decision-muted" data-testid="grade-legend">
            <strong>College grade</strong> is where the board has a prospect, on a college scale, so it runs well above
            NFL ratings. <strong>Projected rookie OVR</strong> is the usual range for a prospect at that draft slot. His
            actual rating stays hidden until you sign him.
          </p>
        )}
        {scoutingOn && !complete && (
          <div className="notice" role="status" data-testid="scouting-strip" style={{ marginBottom: 12 }}>
            <strong>Scouting:</strong> {pointsLeft} of {HUMAN_POINTS} reports left. A report gives a best guess at a prospect's rookie
            rating, a range, and a confidence: the chance his rating really is inside the range. Sort by scouted
            projections to rank the board by your reports, and by the public projection where you have none.{" "}
            <button type="button" className="btn-primary" style={{ fontSize: 11, padding: "5px 10px" }} disabled={pointsLeft <= 0} onClick={() => void actions.scoutProspects("needs")}>
              Scout my needs
            </button>
          </div>
        )}
        <div className="scroll-list" style={{ overflowX: "auto" }}>
          <table className={"stbl draft-avail" + (mode === "rookie" ? " draft-avail--prospects" : "")} aria-label="Available draft players">
            <thead>
              <tr>
                <th>Player</th>
                <th className="c">Pos</th>
                {/* a rookie board shows college grades, which run high */}
                <th className="c">{mode === "rookie" ? "College grade" : "OVR"}</th>
                <th className="c">Age</th>
                <th className="r"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((p) => (
                <tr key={p.id} data-player-id={p.id}>
                  <td className="name">
                    
                    {mode === "fantasy" ? (
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={() => setInspect(s.players[p.id] ?? null)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setInspect(s.players[p.id] ?? null); }
                        }}
                        style={{ textDecoration: "underline", textDecorationColor: "var(--line-strong)", cursor: "pointer" }}
                      >
                        {p.name}
                      </span>
                    ) : (
                      p.name
                    )}
                    {fit && !(sparseRoster && fit(p.position, p.ovr).label === "Fills an empty spot") && (
                      <FitTag fit={fit(p.position, p.ovr)} />
                    )}
                    {/* starring used to live only on the preview screen, so a GM
                        waiting between picks could see their stars and not
                        change them */}
                    {mode === "rookie" && !complete ? (
                      <button
                        type="button"
                        className="btnlink"
                        aria-pressed={myTargets.includes(p.id)}
                        aria-label={`${myTargets.includes(p.id) ? "Unstar" : "Star"} ${p.name}`}
                        title={myTargets.includes(p.id) ? "One of your draft targets" : "Make him a draft target"}
                        style={{ marginLeft: 6, color: "var(--notice)", textDecoration: "none" }}
                        onClick={() => void actions.toggleDraftTarget(p.id)}
                      >
                        {myTargets.includes(p.id) ? "★" : "☆"}
                      </button>
                    ) : (
                      myTargets.includes(p.id) && (
                        <span title="One of your draft targets" style={{ marginLeft: 6, color: "var(--notice)" }}>★</span>
                      )
                    )}
                    <span className="draft-sub" style={{ display: "block", color: "var(--ink-faint)" }}>{p.sub}</span>
                    {scoutingOn && (
                      myReports[p.id] ? (
                        <span data-testid="scout-report" style={{ display: "block", fontSize: 11, fontWeight: 650 }}>
                          Scouted: about {myReports[p.id]!.estimate} as a rookie ({myReports[p.id]!.lo}–{myReports[p.id]!.hi})
                          {myReports[p.id]!.confidence != null && `, ${myReports[p.id]!.confidence}% confidence`}
                        </span>
                      ) : !complete ? (
                        <>
                        {sort === "scouted" && <span style={{ fontSize: 11, marginRight: 6 }}>Public projection about {Math.round(projections!.get(p.id)!)}</span>}
                        <button type="button" className="btnlink" disabled={pointsLeft <= 0} aria-label={`Scout ${p.name}`} onClick={() => void actions.scoutProspects([p.id])}>
                          {pointsLeft > 0 ? `Scout (1 of ${pointsLeft})` : "No reports left"}
                        </button>
                        </>
                      ) : null
                    )}
                    {p.scout && <span className="draft-sub" style={{ display: "block", color: "var(--ink-dim)", marginTop: 2 }}>{p.scout}</span>}
                  </td>
                  <td className="c" data-label="Position">{posLabel(p.position)}</td>
                  <td className="c" data-label={mode === "rookie" ? "College grade" : "OVR"}>
                    {mode === "rookie" ? <GradePill value={p.ovr} short /> : <OvrPill value={p.ovr} />}
                  </td>
                  <td className="c" data-label="Age">{p.age}</td>
                  <td className="r">
                    {/* a finished draft left a hundred greyed-out Draft buttons */}
                    {complete ? (
                      <span style={{ fontSize: 11, color: "var(--ink-faint)" }}>Undrafted</span>
                    ) : (
                    <button
                      className="btn-primary draft-pick"
                      disabled={!yourPick || picking}
                      // a hundred identical "Draft" buttons, to a screen reader
                      aria-label={`Draft ${p.name}`}
                      onClick={() => setConfirming(p.id)}
                    >
                      Draft
                    </button>
                    )}
                    <CompareToggle row={publicRow(p)} selected={compared} onToggle={id=>setCompared(ids=>toggleComparison(ids,id))}/>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {market.matched > boardLimit && <button type="button" onClick={()=>setBoardLimit(n=>n+100)}>Show more players</button>}
      </Panel>

      <Panel id="mine" open={active === "mine"}>
        {myResults.length === 0 ? (
          <div className="emptystate">You haven't drafted anyone yet.</div>
        ) : (
          <table className="stbl">
            <thead>
              <tr>
                <th>Player</th>
                <th className="c">Pos</th>
                <th className="c">Age</th>
                <th className="c">Round · Pick</th>
                <th className="c">{mode === "rookie" ? "College grade" : "OVR"}</th>
              </tr>
            </thead>
            <tbody>
              {myResults.map((r) => {
                const p = mode === "fantasy" ? s.players[r.selectedId ?? ""] : undefined;
                const pr = mode === "rookie" ? s.draftClass.find((d) => d.id === r.selectedId) : undefined;
                const ovr = p?.overall ?? pr?.collegeOverall ?? "—";
                const age = p?.age ?? pr?.age ?? "—";
                return (
                  <tr key={r.pickNumber}>
                    <td className="name">{r.selectedName}</td>
                    <td className="c">{posLabel(r.selectedPosition)}</td>
                    <td className="c">{age}</td>
                    <td className="c">
                      R{r.round} · #{r.pickNumber}
                    </td>
                    <td className="c">{mode === "rookie" && typeof ovr === "number" ? <GradePill value={ovr} short /> : ovr}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Panel>

      <Panel id="needs" open={active === "needs"}>
        {code ? (
          <>
            <p style={{ margin: "0 0 12px", fontSize: 11.5, color: "var(--ink-faint)" }}>
              Numerator = players you've secured at the group · denominator = roster minimum. Red = still short.
            </p>
            <RosterNeeds roster={myRoster} />
          </>
        ) : (
          <div className="emptystate">Pick a team first.</div>
        )}
      </Panel>

      <Panel id="board" open={active === "board"}>
        <div className="scroll-list">
          {[...draft.results]
            .reverse()
            .filter((r) => positionMatches(posFilter, r.selectedPosition))
            .slice(0, 60)
            .map((r) => (
              <div key={r.pickNumber} className="board-pick" style={{ display: "grid", gridTemplateColumns: "44px 1fr 1.3fr", alignItems: "center", gap: 12, padding: "10px 6px", borderBottom: "1px solid var(--line)" }}>
                <span style={{ fontSize: 13, color: "var(--ink-dim)" }}>#{r.pickNumber}</span>
                <span style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 500 }}>
                  <TeamBadge code={r.teamCode} size={18} />
                  {TEAMS_BY_CODE[r.teamCode]?.label ?? r.teamCode}
                  {gmOf(r.teamCode) && <span style={{ fontSize: 11.5, color: "var(--ink-faint)", fontWeight: 400 }}> {gmOf(r.teamCode)}</span>}
                </span>
                <PickLine r={r} mode={mode} players={s.players} draftClass={s.draftClass} onInspect={setInspect} />
              </div>
            ))}
          {draft.results.length === 0 && <div className="emptystate">No picks yet.</div>}
        </div>
      </Panel>

      {/* online nothing else moves a league on from a board nobody owes a pick in: the room itself must offer it */}
      {actions.online && isDraftStage && !draftBoardOpen(s) && <ReadinessGate title="Draft complete" onAdvance={(r) => nav(r)} />}

      <Footer>
        {/*
          Change 1: no manual "Autopick Rest" button. When every GM has taken
          the picks the commissioner asked for, the rest of the board
          completes on the server and the league moves on by itself — the
          "draft complete" overlay above is what the player presses to leave.
          Offline the same rule applies locally.
        */}
        <span style={{ fontSize: 11.5, color: "var(--ink-faint)" }}>
          {complete
            ? "The draft is complete."
            : mode === "rookie"
            ? // the fantasy draft's manual-pick setting doesn't apply here (it
              // read "5 more picks to make" before a one-round draft ended)
              "Round one is picked by hand. Rounds two through seven complete themselves once it ends."
            : threshold == null
            ? "Every pick in this draft is made by hand."
            : picksLeftForYou > 0
              ? `${picksLeftForYou} more ${picksLeftForYou === 1 ? "pick" : "picks"} to make. The rest of the draft completes itself once every GM reaches ${threshold}.`
              : "You're done. The draft completes once every other GM reaches his picks."}
        </span>
      </Footer>

      </div><aside className="decision-sidebar" aria-label="Draft context">
        <DecisionComparison rows={publicRows} ids={compared} onClear={()=>setCompared([])}/>
        {mode === "fantasy" && (
          <section className="decision-context" aria-label="Scouting dossier">
            <h2>Scouting dossier</h2>
            <p className="decision-muted">Click any player's name — on the board, in Recent Picks or on the League Draft Board — to open a full dossier: every skill against the league's positional average, age, OVR and contract details.</p>
          </section>
        )}
        <DraftContext players={s.players} onInspect={mode === "fantasy" ? setInspect : undefined} pickOrder={draft.pickOrder} current={draft.currentPickIndex} recent={draft.results} roster={myRoster} units={contextUnits} mode={mode}/>
      </aside></div>
      {(() => { const candidate=resolveDecision(available,confirming,yourPick&&!complete&&!picking); return candidate ? <ConfirmDecision title={`Draft ${candidate.name}?`} onCancel={()=>setConfirming(null)} onConfirm={()=>{const current=resolveDecision(available,confirming,yourPick&&!complete&&!picking);if(current){setConfirming(null);pick(current.id);}}}><p><strong>{candidate.name}</strong> · {posLabel(candidate.position)} · {candidate.ovr} {mode === "rookie" ? "college grade" : "OVR"} · Age {candidate.age}</p><p>Pick {draft.currentPickIndex+1} for {code&&TEAMS_BY_CODE[code]?.label}. Confirming uses this selection; other teams may then take their turns.</p></ConfirmDecision> : null; })()}
      {inspect && <PlayerDossier player={inspect} onClose={() => setInspect(null)} />}
    </Card></DecisionFrame>
  );
}

/** One made pick: name (opens the dossier in a fantasy draft), position, OVR and age. */
function PickLine({ r, mode, players, draftClass, onInspect }: { r: { selectedId?: string | null; selectedName?: string | null; selectedPosition?: string | null }; mode: "fantasy" | "rookie"; players: Record<string, Player>; draftClass: { id: string; collegeOverall: number; age: number }[]; onInspect: (p: Player) => void }) {
  const pl = mode === "fantasy" && r.selectedId ? players[r.selectedId] : undefined;
  const pr = mode === "rookie" && r.selectedId ? draftClass.find((d) => d.id === r.selectedId) : undefined;
  const ovr = pl?.overall ?? pr?.collegeOverall;
  const age = pl?.age ?? pr?.age;
  return (
    <span className="pick-line">
      {pl ? <button type="button" className="pick-name" onClick={() => onInspect(pl)} aria-label={`Open scouting dossier for ${pl.name}`}>{r.selectedName}</button> : <span className="pick-name">{r.selectedName}</span>}
      <span className="pick-meta">
        {r.selectedPosition ? <span>{posLabel(r.selectedPosition as Position)}</span> : null}
        {ovr !== undefined && <span>{mode === "rookie" ? "College grade" : "OVR"} {ovr}</span>}
        {age !== undefined && <span>Age {age}</span>}
      </span>
    </span>
  );
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
