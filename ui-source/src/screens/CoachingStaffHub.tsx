import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { CommissionerTakeTurn } from "@/components/CommissionerTakeTurn";
import {
  CompareToggle,
  DecisionComparison,
  DecisionError,
  DecisionFrame,
  DecisionHeading,
  DecisionSortControl,
  toggleComparison,
} from "@/components/decisions/DecisionWorkspace";
import { pruneComparison, sortDecisionRows, type DecisionRow, type DecisionSort } from "@/components/decisions/decision-view";
import { DisabledReason } from "@/components/DisabledReason";
import { RatingBar } from "@/components/ExpandableRow";
import { ListEmpty } from "@/components/ListEmpty";
import { Card, CardHeader, Footer, Panel, Tabs, Ticker, useTabs } from "@/components/primitives";
import { RosterNeeds } from "@/components/RosterNeeds";
import { lockedUntil } from "@/components/rosterLock";
import { useStaffPlan } from "@/components/StaffPlan";
import { TurnClock } from "@/components/TurnClock";
import { YourInjuries, injuriesLabel } from "@/components/YourInjuries";
import { getMotionLevel } from "@/motion/level";
import { TEAMS_BY_CODE } from "@/data/teams";
import type { Coach, CoachRole, DefenseScheme, DevelopmentRole, OffenseScheme } from "@/domain";
import { COACH_POSITION_GROUPS, COACH_ROLES, COACH_ROLE_LABEL, DEVELOPMENT_ROLES, SCHEME_LABEL } from "@/domain";
import { HybridSimulationService } from "@/sim/HybridSimulationService";
import { coachPriorities } from "@/sim/priorities";
import { coachFit, staffCoachingOptions, unitsForRole } from "@/state/coachingAdvice";
import { ratingOf } from "@/state/coachingDraft";
import type { CoachingMarketState } from "@/state/coachingMarket";
import {
  coachingMarketOnTheClock,
  coachingTurnToken,
  expiringCoaches,
  isMarketDelegated,
  roundOrder,
} from "@/state/coachingMarket";
import { developmentMultiplier, recoveryMultiplier, regressionMultiplier } from "@/state/coachEffects";
import { listScope, useListMemory, useScrollMemory } from "@/state/listMemory";
import { schemeFitOn } from "@/state/schemeTags";
import { teamRoster, viewerTeamCode } from "@/state/selectors";
import { STAGE_HOME } from "@/state/stageMachine";
import { useStore } from "@/state/store";
import { unitReport, type UnitRow } from "@/state/unitReport";
import { useLeagueActions } from "@/state/useLeagueActions";
import { millions, posLabel } from "@/util/format";
import "./people-gameday.css";

const sim = new HybridSimulationService();
// the twelve-role table now lives in the domain, with the position groups
const ROLE_LABEL = COACH_ROLE_LABEL;
const schemeLabel = (s: OffenseScheme | DefenseScheme | undefined): string =>
  s ? SCHEME_LABEL[s] : "—";
/** The number a role is judged on: game management for a head coach, play-calling for a coordinator, overall for the rest. */
const headline = (c: Coach): number => (c.role === "HC" ? (c.gameManagement ?? 0) : c.role === "OC" || c.role === "DC" ? (c.playCallIq ?? 0) : ratingOf(c));
const headlineName = (role: CoachRole): string =>
  role === "HC" ? "game management" : role === "OC" || role === "DC" ? "play-calling" : "overall";
const isCore = (role: CoachRole): boolean => role === "HC" || role === "OC" || role === "DC";
/** A multiplier as the swing it is: 1.12 reads "+12%". */
const pct = (multiplier: number): string => {
  const v = Math.round((multiplier - 1) * 100);
  return v === 0 ? "±0%" : `${v > 0 ? "+" : ""}${v}%`;
};
/** What the market signs him for (`signedDeal`): his old salary or his asking price, three years. */
const salaryOf = (c: Coach): number => c.contract?.annualValue ?? coachPriorities(c).expectation.baseSalary;

/** What a job touches, as this team's units read now. */
function coachesWhat(role: CoachRole, units: readonly UnitRow[]): string {
  if (role === "HC") return "Runs the whole team";
  if (role === "OC") return "Calls the offense";
  if (role === "DC") return "Calls the defense";
  if (role === "MED") return "Injury recovery, whole roster";
  const mine = unitsForRole(role).map((k) => units.find((u) => u.key === k)).filter((u): u is UnitRow => !!u);
  if (mine.length === 0) return `Works with ${(COACH_POSITION_GROUPS[role as DevelopmentRole] ?? []).map(posLabel).join(", ")}`;
  return `Works with your ${mine.map((u) => `${u.label.toLowerCase()} (${u.grade}, #${u.rank})`).join(", ")}`;
}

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
  const actions = useLeagueActions();
  const staffPlan = useStaffPlan();
  const { active, setActive } = useTabs(s.stage === "coachingHiring" ? "market" : "current");
  const staff = useStaff(code);
  const roster = code ? teamRoster(s, code) : [];
  const oc = staff.OC ?? null;
  const dc = staff.DC ?? null;
  const useFit = schemeFitOn(s.config);
  const fitRows = useFit ? roster.slice(0, 12).map((p) => ({ p, fit: sim.computeSchemeFit(p, oc, dc) })) : [];
  const avgFit = fitRows.length ? Math.round(fitRows.reduce((n, r) => n + r.fit, 0) / fitRows.length) : 0;
  const units = useMemo(
    () => (code ? unitReport(s, code).units : []),
    [s.players, s.depthChart, s.teams, code], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // the server's own rule (`refuseDuringBlock`): a block's games are played
  const hiringClosed = actions.online && (s.stage === "preseason" || s.stage === "regularSeason");
  const market = s.coachingMarket ?? null;
  const marketLive = market?.status === "open";
  const h = marketLive ? market.hiring : undefined;
  const running = !!h && !h.complete;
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
  const clock = marketLive ? coachingMarketOnTheClock(s) : undefined;
  const yourTurn = !!code && clock === code;
  const delegated = !!code && isMarketDelegated(s, code);
  const turn = coachingTurnToken(s);
  /** May this GM hire right now, as far as the screen knows (the server rules either way). */
  const canHire = !hiringClosed && (!marketLive || yourTurn);
  const [busy, setBusy] = useState(false);
  const acting = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const memoryScope = listScope({ seed: s.seed, team: code ?? "", generation: `${s.season}:${s.stage}`, list: "coach-market" });
  const [view, remember] = useListMemory(
    memoryScope,
    { search: "", sort: "board", limit: 80, role: "all", sortBy: "role" },
    {
      sort: (v) => ["board", "name", "rating", "age"].includes(v),
      sortBy: (v) => v === "role" || v === "fit",
      limit: (v) => v >= 80 && v <= 4000,
    },
  );
  const { search, limit } = view;
  const displaySort = view.sort as DecisionSort;
  const sortBy = view.sortBy as "role" | "fit";
  const [compared, setCompared] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [hiringId, setHiringId] = useState<string | null>(null);

  const pool = useMemo(() => {
    const list = Object.values(s.coaches)
      .filter((c) => c.team === null && c.status !== "retired")
      // by role, then each role's own headline rating: head coaches used to
      // be ranked by the coordinators' play-calling number
      .sort((a, b) => COACH_ROLES.indexOf(a.role) - COACH_ROLES.indexOf(b.role) || ratingOf(b) - ratingOf(a));
    if (sortBy === "fit") list.sort((a, b) => coachFit(staff[b.role], b).gain - coachFit(staff[a.role], a).gain || ratingOf(b) - ratingOf(a));
    return list;
  }, [s.coaches, sortBy, staff]);

  const roleFilter =
    view.role === "all" || view.role === "position" || pool.some((c) => c.role === view.role) ? view.role : "all";
  const inRole = (c: Coach): boolean =>
    roleFilter === "all" || (roleFilter === "position" ? !isCore(c.role) : c.role === roleFilter);
  const shown = sortDecisionRows(pool.map((c) => ({ c, id: c.id, name: c.name, rating: ratingOf(c), age: c.age ?? 99 })), displaySort)
    .map((r) => r.c)
    .filter((c) => inRole(c) && c.name.toLowerCase().includes(search.trim().toLowerCase()));
  const publicRows: DecisionRow[] = pool.map((c) => ({
    id: c.id,
    name: c.name,
    position: ROLE_LABEL[c.role],
    rating: ratingOf(c),
    ratingLabel: "OVR",
    age: c.age ?? 0,
    context: [
      c.scheme ? schemeLabel(c.scheme) : null,
      c.role === "HC" ? `game mgmt ${c.gameManagement ?? "—"}, discipline ${c.discipline ?? "—"}` : null,
      c.role === "OC" || c.role === "DC" ? `play-calling ${c.playCallIq ?? "—"}` : null,
      `asks ${millions(salaryOf(c))}/yr`,
      coachFit(staff[c.role], c).label,
    ].filter(Boolean).join(" · "),
  }));
  useScrollMemory(memoryScope, !!code && pool.length > 0);

  const selected = canHire ? pool.find((c) => c.id === hiringId) : undefined;
  useEffect(() => setHiringId(null), [turn, canHire]);
  useEffect(() => setCompared((ids) => pruneComparison(ids, pool)), [pool]);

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

  const run = (go: () => Promise<{ ok: boolean; reason?: string }>, failed: string) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    void go()
      .then((res) => {
        if (!res.ok) setError(res.reason ?? failed);
        else setHiringId(null);
      })
      .finally(() => {
        acting.current = false;
        setBusy(false);
      });
  };
  const hire = (coachId: string, token: string) =>
    run(
      () => (marketLive ? actions.coachingMarketTurn({ coachId, turn: token }) : actions.hireCoach(coachId)),
      "That hire didn't go through.",
    );
  const pass = (token: string) => run(() => actions.coachingMarketTurn({ pass: true, turn: token }), "That didn't go through.");

  const askStaff = () => {
    const st = useStore.getState();
    const token = coachingTurnToken(st);
    const options = staffCoachingOptions(st, code);
    if (options.length === 0) {
      void staffPlan
        .ask({
          title: "Your staff recommends no hire this turn.",
          lines: [
            COACH_ROLES.every((r) => staff[r])
              ? "Every job is filled, and nobody free is clearly better than who you have."
              : "Nobody free can take your open job, and nobody free is clearly better than who you have.",
          ],
          yes: "Pass",
        })
        .then((ok) => ok && pass(token));
      return;
    }
    void staffPlan
      .choose({
        title: "Your staff's options (pick one):",
        lines: [],
        options: options.map((o) => {
          const c = st.coaches[o.coachId]!;
          return {
            label: `${c.name} (${c.role} ${ratingOf(c)}): ${millions(salaryOf(c))} × 3`,
            detail: o.why,
            warning: o.replaces ? `${o.replaces} is let go.` : undefined,
          };
        }),
        note: "A hire uses your turn.",
        no: "None of these",
      })
      .then((i) => {
        const o = i === null ? undefined : options[i];
        if (o) hire(o.coachId, token);
      });
  };

  const expiring = marketLive ? expiringCoaches(s, code) : [];
  const staffCount = COACH_ROLES.filter((r) => staff[r]).length;
  const title = s.stage === "coachingHiring" ? "Coaching Market" : "Coaching Staff";
  const subtitle = running
    ? `Round ${h.round} of ${h.maxRounds} · one hire or pass per turn`
    : `${TEAMS_BY_CODE[code]!.label} front office. Your coaches${useFit ? ", how well your players fit their schemes," : ""} and who you could hire instead.`;
  const moves = market?.hiring?.moves ?? [];
  const label = (t: string) => TEAMS_BY_CODE[t]?.abbr ?? t;
  const clearFilters = () => remember({ search: "", role: "all" });

  return (
    <DecisionFrame kind="market" code={code} focused={!!selected}>
      <div className="coach-market">
        <Card maxWidth={1440}>
          <DecisionHeading code={code} title={title} subtitle={subtitle}>
            {running && (
              <>
                <p>{yourTurn ? "Your turn" : "On the clock"}</p>
                <p>{clock ? (TEAMS_BY_CODE[clock]?.label ?? clock) : "Resolving"}</p>
              </>
            )}
          </DecisionHeading>
          <Ticker
            stats={[
              ...(running ? [{ label: "Round", value: `${h.round} / ${h.maxRounds}` }] : []),
              { label: "Available", value: pool.length },
              { label: "Staff", value: `${staffCount} / ${COACH_ROLES.length}` },
              { label: "Offensive scheme", value: schemeLabel(oc?.scheme), className: "sm" },
              { label: "Defensive scheme", value: schemeLabel(dc?.scheme), className: "sm" },
              ...(useFit ? [{ label: "Avg scheme fit", value: `${avgFit}%`, className: avgFit >= 70 ? "good" : undefined }] : []),
            ]}
          />

          <DecisionError message={error} />
          <div className="decision-layout">
            <div className="decision-main">
              {staffPlan.card}
              {running && yourTurn && !delegated && (
                <div className="notice" role="status">
                  <strong>You&rsquo;re up.</strong> Hire one coach or pass. Hiring over someone on your staff lets him go
                  (he can&rsquo;t come back to you) and uses the turn.
                  <div style={{ marginTop: 8, display: "flex", flexWrap: "wrap", gap: 8 }}>
                    <button type="button" className="btnlink" disabled={busy} onClick={() => pass(turn)}>
                      Pass this turn
                    </button>
                    <button type="button" className="btnlink" disabled={busy} onClick={askStaff}>
                      Let my staff take this turn
                    </button>
                  </div>
                </div>
              )}
              {market && <MarketBoard market={market} code={code} expiring={expiring} />}
              {hiringClosed && (
                <div className="notice" role="status">
                  <strong>Hiring is closed until {lockedUntil(s)}.</strong> The league has already played this stretch of
                  games with the staff you have now.
                </div>
              )}

              <Tabs
                tabs={[
                  { id: "market", label: `Available (${pool.length})` },
                  { id: "current", label: "Current Staff" },
                  { id: "needs", label: "Roster Needs" },
                  { id: "injuries", label: injuriesLabel(s, code) },
                  ...(useFit ? [{ id: "fit", label: "Scheme Fit" }] : []),
                  ...(market?.hiring ? [{ id: "moves", label: `Hires (${moves.filter((x) => x.kind === "hire").length})` }] : []),
                ]}
                active={active}
                onChange={setActive}
                label="Coaching"
              />

              <Panel id="market" open={active === "market"}>
                <p className="cs-note">
                  Coaches without a job. Hiring one replaces whoever holds that role on your staff, and sends him back to
                  this list.{" "}
                  {/* it said "do it whenever" directly under "hiring is closed" */}
                  {marketLive
                    ? "Hiring is by turn while the offseason market runs."
                    : actions.online
                      ? "Any time the season isn't being played will do — there's no deadline."
                      : "There is no window and no deadline — do it whenever."}
                </p>
                <div className="decision-toolbar">
                  <label>
                    Search coaches{" "}
                    <input type="search" value={search} onChange={(ev) => remember({ search: ev.target.value })} placeholder="Find a coach" />
                  </label>
                  <DecisionSortControl value={displaySort} onChange={(v) => remember({ sort: v })} />
                  <label htmlFor="coach-sort" style={{ fontSize: 11.5, color: "var(--ink-faint)" }}>
                    Sort
                  </label>
                  <select id="coach-sort" value={sortBy} onChange={(ev) => remember({ sortBy: ev.target.value })}>
                    <option value="role">By role (head coach first)</option>
                    <option value="fit">Best upgrade for your staff</option>
                  </select>
                  <select aria-label="Role" value={roleFilter} onChange={(ev) => remember({ role: ev.target.value })}>
                    <option value="all">All roles</option>
                    {COACH_ROLES.filter((r) => isCore(r) && pool.some((c) => c.role === r)).map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                    <option value="position">All position coaches</option>
                    {DEVELOPMENT_ROLES.filter((r) => pool.some((c) => c.role === r)).map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                  </select>
                  <span style={{ fontSize: 11, color: "var(--ink-faint)" }}>
                    {shown.length > limit ? `Showing ${limit} of ${shown.length}` : `${shown.length} shown`}
                  </span>
                </div>
                <DisabledReason>
                  {busy
                    ? "Sending your last move. Hiring reopens when it lands."
                    : !hiringClosed && !canHire /* a closed window has its own notice above */
                        ? `Hiring is locked until your turn: ${clock ? `${label(clock)} is on the clock` : "the next turn has not opened"}. You can still search, sort and compare coaches.`
                        : null}
                </DisabledReason>
                {shown.length === 0 ? (
                  pool.length === 0 ? (
                    <ListEmpty kind="none">Every coach in the league is under contract.</ListEmpty>
                  ) : (
                    <ListEmpty kind="filtered" onClear={clearFilters}>
                      No free coach matches your search or role. {pool.length}{" "}
                      {pool.length === 1 ? "coach is" : "coaches are"} hidden by your filters.
                    </ListEmpty>
                  )
                ) : (
                  shown.slice(0, limit).map((c) => {
                    const now = staff[c.role];
                    const fit = coachFit(now, c);
                    const d = now ? headline(c) - headline(now) : 0;
                    const open = expanded.includes(c.id);
                    const barred = marketLive && market.barred[c.id] === code;
                    const isHiring = selected?.id === c.id;
                    return (
                      <div key={c.id} data-coach-id={c.id}>
                        <div className="lobby-row">
                          <div>
                            <p className="pname">
                              {c.name}
                              <span className="ppos">{c.role}</span>
                              <FitChip fit={fit} />
                            </p>
                            <p className="lobby-sub">
                              {ROLE_LABEL[c.role]}
                              {c.age ? ` · age ${c.age}` : ""}
                              {c.origin === "retiredPlayer" ? " · former player" : ""}
                              {c.scheme ? ` · ${schemeLabel(c.scheme)}` : ""}
                              {c.role === "HC"
                                ? ` · game mgmt ${c.gameManagement ?? "—"}, discipline ${c.discipline ?? "—"}`
                                : isCore(c.role)
                                  ? ` · play-calling ${c.playCallIq ?? "—"}`
                                  : ""}
                              {` · asks ${millions(salaryOf(c))}/yr`}
                            </p>
                            {/* against the man he'd replace */}
                            <p
                              className="lobby-sub"
                              style={{ color: !now || d === 0 ? undefined : d > 0 ? "var(--good)" : "var(--bad)" }}
                            >
                              {now
                                ? `Replaces ${now.name} (${d > 0 ? "+" : ""}${d} on ${headlineName(c.role)})`
                                : `Fills your vacant ${ROLE_LABEL[c.role].toLowerCase()} job.`}
                            </p>
                            <p className="lobby-sub">{coachesWhat(c.role, units)}</p>
                            {barred && <p className="lobby-sub">You let him go this offseason; he won&rsquo;t come back.</p>}
                          </div>
                          <div className="lobby-actions">
                            {/* the same rating badge the coaching draft shows */}
                            <span className="ovrpill" aria-label={`Overall ${ratingOf(c)}`}>
                              {ratingOf(c)}
                            </span>
                            <button
                              type="button"
                              className="btnlink"
                              aria-expanded={open}
                              aria-label={`Coach details ${c.name}`}
                              onClick={() => setExpanded((ids) => (open ? ids.filter((x) => x !== c.id) : [...ids, c.id]))}
                            >
                              Details
                            </button>
                            <CompareToggle
                              row={publicRows.find((row) => row.id === c.id)!}
                              selected={compared}
                              onToggle={(id) => setCompared((ids) => toggleComparison(ids, id))}
                            />
                            <button
                              type="button"
                              className="btn-primary"
                              // closed buttons used to ask "let him go?" and then be refused
                              disabled={busy || !canHire || barred}
                              aria-label={isHiring ? `Cancel hiring ${c.name}` : `${now ? "Replace with" : "Hire"} ${c.name}`}
                              onClick={() => setHiringId(isHiring ? null : c.id)}
                            >
                              {isHiring ? "Cancel" : now ? "Replace" : "Hire"}
                            </button>
                          </div>
                          {open && <CoachDetail coach={c} />}
                        </div>
                      </div>
                    );
                  })
                )}
                {shown.length > limit && (
                  <button type="button" onClick={() => remember({ limit: limit + 80 })}>
                    Show more coaches
                  </button>
                )}
              </Panel>

              <Panel id="current" open={active === "current"}>
                {(["HC", "OC", "DC"] as CoachRole[]).map((role) => {
                  const c = staff[role];
                  return (
                    <div key={role} className="cs-card">
                      <div className="cs-card__head">
                        <p className="cs-card__role">{ROLE_LABEL[role]}</p>
                        <p className="cs-card__name">{c?.name ?? "Vacant"}</p>
                        {c && (
                          <span className="ovrpill" aria-label={`Overall ${ratingOf(c)}`}>
                            {ratingOf(c)}
                          </span>
                        )}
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
                <p className="subhead">Development staff</p>
                <table className="stbl cs-dev">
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

              <Panel id="needs" open={active === "needs"}>
                <RosterNeeds roster={roster} />
              </Panel>

              <Panel id="injuries" open={active === "injuries"}>
                <YourInjuries team={code} />
              </Panel>

              <Panel id="fit" open={useFit && active === "fit"}>
                <p className="cs-note">
                  Against current schemes: {oc ? schemeLabel(oc.scheme) : "no OC"} (offense),{" "}
                  {dc ? schemeLabel(dc.scheme) : "no DC"} (defense)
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

              <Panel id="moves" open={active === "moves"}>
                {moves.length === 0 ? (
                  <div className="emptystate">Nobody has hired or passed yet.</div>
                ) : (
                  [...moves].reverse().map((mv, i) => (
                    <div key={i} className="lobby-row">
                      <div>
                        <p className="pname">
                          {mv.kind === "hire" ? (s.coaches[mv.coachId!]?.name ?? "a coach") : "Passed"}
                          {mv.role && <span className="ppos">{mv.role}</span>}
                        </p>
                        <p className="lobby-sub">
                          Round {mv.round} · {label(mv.team)}
                          {mv.by === "staff" ? " (staff)" : ""}
                          {mv.replaced ? ` · replaced ${mv.replaced}` : ""}
                        </p>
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
            </div>
            <aside className="decision-sidebar" aria-label="Coaching workspace">
              {selected ? (
                <HirePanel
                  key={selected.id}
                  coach={selected}
                  incumbent={staff[selected.role]}
                  marketLive={marketLive}
                  busy={busy}
                  onCancel={() => setHiringId(null)}
                  onConfirm={() => hire(selected.id, turn)}
                />
              ) : (
                <section className="decision-context">
                  <h2>Build your staff</h2>
                  <p>Select Hire or Replace on a coach to see the terms and who would make way.</p>
                  <p>
                    {marketLive
                      ? "One hire or pass per turn. An expiring coach you don't replace is re-signed for two years when the market closes."
                      : "A hire takes the job at once and sends the coach it replaces back to the market."}
                  </p>
                </section>
              )}
              <DecisionComparison
                rows={publicRows}
                ids={compared}
                onClear={() => setCompared([])}
                title="Coach comparison"
                empty="Choose up to two coaches to compare their ratings, age, scheme and asking price."
              />
              <section className="decision-context" aria-label="Your staff">
                <h2>Your staff</h2>
                <table className="coach-side">
                  <tbody>
                    {COACH_ROLES.map((role) => {
                      const c = staff[role];
                      const up = !!c && expiring.some((x) => x.id === c.id);
                      return (
                        <tr key={role}>
                          <th className="n" scope="row" title={ROLE_LABEL[role]}>
                            {role}
                          </th>
                          <td>
                            {c?.name ?? "Vacant"}
                            {up && <span className="expiring">Contract expiring</span>}
                          </td>
                          <td className="n">{c ? ratingOf(c) : "—"}</td>
                          <td className="n">{c?.contract && !up ? `${c.contract.yearsRemaining}y` : ""}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </section>
              <section className="decision-context" aria-label="Your units">
                <h2>Your units</h2>
                <table className="coach-side">
                  <thead>
                    <tr>
                      <th scope="col">Unit</th>
                      <th scope="col" className="n">Grade</th>
                      <th scope="col" className="n">Rank</th>
                      <th scope="col" className="n">Coach</th>
                    </tr>
                  </thead>
                  <tbody>
                    {units
                      .filter((u) => u.weight >= 0.05)
                      .map((u) => {
                        const role = DEVELOPMENT_ROLES.find((r) => unitsForRole(r).includes(u.key));
                        const c = role ? staff[role] : undefined;
                        return (
                          <tr key={u.key}>
                            <td>{u.label}</td>
                            <td className="n">{u.grade}</td>
                            <td className="n">#{u.rank}</td>
                            <td className="n">{role ? `${role} ${c ? ratingOf(c) : "—"}` : "—"}</td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </section>
            </aside>
          </div>
        </Card>
      </div>
    </DecisionFrame>
  );
}

/** What a candidate changes against the man in his job. */
function FitChip({ fit }: { fit: ReturnType<typeof coachFit> }) {
  const color = fit.tone === "good" ? "var(--good)" : fit.tone === "neutral" ? "var(--ink-dim)" : "var(--ink-faint)";
  return (
    <span
      style={{ font: "600 11px/1.6 var(--gd-body)", color, border: `1px solid ${color}`, borderRadius: 999, padding: "1px 7px", marginLeft: 8, whiteSpace: "nowrap", verticalAlign: "middle", textTransform: "none" }}
    >
      {fit.label}
    </span>
  );
}

/** The expanded part of a market row: every rating the job carries, and what it does. */
function CoachDetail({ coach }: { coach: Coach }) {
  const ovr = ratingOf(coach);
  return (
    <div className="coach-detail">
      {coach.role === "HC" && (
        <>
          <RatingBar label="Discipline" value={coach.discipline ?? 0} />
          <RatingBar label="Game management" value={coach.gameManagement ?? 0} />
          <RatingBar label="Aggressiveness" value={coach.aggressiveness ?? 0} />
        </>
      )}
      {(coach.role === "OC" || coach.role === "DC") && (
        <>
          <RatingBar label="Play-calling IQ" value={coach.playCallIq ?? 0} />
          <RatingBar
            label={coach.role === "OC" ? "Pass tendency" : "Blitz rate"}
            value={(coach.role === "OC" ? coach.tendencyPassRate : coach.tendencyBlitzRate) ?? 0}
            suffix="%"
          />
          <p>Scheme: {schemeLabel(coach.scheme)}</p>
        </>
      )}
      {!isCore(coach.role) && (
        <p>
          {coach.role === "MED"
            ? `Injury recovery ${pct(recoveryMultiplier(ovr))} against an average trainer.`
            : `Development ${pct(developmentMultiplier(ovr))}, regression ${pct(regressionMultiplier(ovr))} against an average coach, for ${(COACH_POSITION_GROUPS[coach.role as DevelopmentRole] ?? []).map(posLabel).join(", ")}.`}
        </p>
      )}
    </div>
  );
}

/** Making one hire: the terms, who makes way, and a yes. */
function HirePanel({
  coach,
  incumbent,
  marketLive,
  busy,
  onCancel,
  onConfirm,
}: {
  coach: Coach;
  incumbent: Coach | undefined;
  marketLive: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  // it opens beside (or above) the list, often off-screen from the row that was clicked
  const box = useRef<HTMLElement>(null);
  const yes = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    box.current?.scrollIntoView({ block: "nearest", behavior: getMotionLevel() === "off" ? "auto" : "smooth" });
    yes.current?.focus({ preventScroll: true });
    return () => {
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  const role = ROLE_LABEL[coach.role];
  return (
    <section ref={box} className="decision-context" aria-label={`Hire ${coach.name}`}>
      <h2>Hire {coach.name}</h2>
      <p>
        {role} · {ratingOf(coach)} OVR{coach.age ? ` · age ${coach.age}` : ""}
        {coach.scheme ? ` · ${schemeLabel(coach.scheme)}` : ""}
      </p>
      {marketLive && <p>Signs for 3 years at {millions(salaryOf(coach))}/yr.</p>}
      <p>
        {incumbent
          ? `${incumbent.name} (${ratingOf(incumbent)} OVR) is let go${marketLive ? " and can't come back to you this offseason" : ""}.`
          : `Fills your vacant ${role.toLowerCase()} job.`}
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <button ref={yes} type="button" className="btn-primary" disabled={busy} onClick={onConfirm}>
          {busy ? "Submitting…" : marketLive && incumbent ? `Replace ${incumbent.name} (uses your turn)` : `Hire as ${coach.role}`}
        </button>
        <button type="button" className="btnlink" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </section>
  );
}

/**
 * The offseason coaching market's state, in the turn banner's style: what
 * happened to your staff, whose turn it is, the order, and the controls that
 * are not a hire. The rules shown here are enforced by the server
 * (`decideCoachingMarketTurn`).
 */
function MarketBoard({ market, code, expiring }: { market: CoachingMarketState; code: string; expiring: Coach[] }) {
  const s = useStore();
  const h = market.hiring;
  const onClock = coachingMarketOnTheClock(s);
  const open = market.status === "open";
  const yours = open && onClock === code;
  const order = h ? roundOrder(h, h.round) : [];
  const label = (t: string) => TEAMS_BY_CODE[t]?.abbr ?? t;
  const mine = market.departures.filter((d) => d.team === code && d.departed);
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
            {!yours && <CommissionerTakeTurn team={onClock} />}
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
          <MarketDelegation code={code} />
          <details className="cs-rules">
            <summary>How the market works</summary>
            <p className="cs-note">
              On your turn you may hire one available coach or pass. Hiring over someone on your staff lets him go (he
              can't come back to you) and uses the turn. Every team acts before the next round starts. The market ends
              after a round in which nobody hires, after round {h.maxRounds}, or when no coach is left; coaches released
              on the way go back into the pool for later turns. If you run out of time, your staff takes your turn: it
              fills your most important open job, or passes. A job still empty when the market ends is filled for you in
              the same order as round 1, head coach first. An expiring coach you don't replace is re-signed for two
              years.
            </p>
          </details>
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
