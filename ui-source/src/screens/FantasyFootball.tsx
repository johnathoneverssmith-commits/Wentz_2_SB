import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Footer, Ticker } from "@/components/primitives";
import { GameDayMasthead } from "@/design/GameDayMasthead";
import { GdPage } from "@/design/GdPage";
import "@/design/gameday.css";
import "@/design/gameday-blocks.css";
import "./office-gameday.css";
import "./fantasy-gameday.css";
import { onlineSession } from "@/state/online";
import { ACCEPTS, SLOT_ORDER, isCompleteLineup, moveOnBench, placeInSlot } from "@/state/fantasyLineup";
import { viewerTeamCode } from "@/state/selectors";
import { useStore } from "@/state/store";
import { fantasyApi, type FantasyView, type MatchupSide, type RosterPlayer } from "@/sim/fantasyApi";

/**
 * Fantasy Football (PROTOTYPE): an optional, separate activity beside the NFL league. It reads committed NFL
 * results and never influences them (see docs/fantasy_football.md). Online leagues only.
 */
type Tab = "overview" | "draft" | "team" | "matchup" | "standings" | "rules";

const pts = (h: number) => (h / 100).toFixed(2);

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : "Something went wrong.";
}

export function FantasyFootball() {
  const s = useStore();
  const code = viewerTeamCode(s);
  const session = onlineSession();
  const leagueId = session?.leagueId ?? null;
  const [view, setView] = useState<FantasyView | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [week, setWeek] = useState<number | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!leagueId) return;
    try {
      setView(await fantasyApi.view(leagueId, week));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [leagueId, week]);

  useEffect(() => {
    void load();
  }, [load, tab]); // reading again on every tab change picks up reveals the GM made elsewhere
  // a draft in progress is settled by reads (AI turns, expired clocks): keep it fresh
  useEffect(() => {
    if (view?.status !== "drafting") return;
    const t = setInterval(() => void load(), 6000);
    return () => clearInterval(t);
  }, [view?.status, load]);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      await load();
      setError(null);
    } catch (e) {
      setError(errorText(e));
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (!leagueId) {
    return (
      <GdPage code={code}>
        <GameDayMasthead code={code ?? ""} compact title="Prototype" heading="Fantasy Football" sub="Fantasy football is available in online leagues." />
        <p className="fb-note">Join or create an online league to use the fantasy football prototype.</p>
      </GdPage>
    );
  }

  const status = view?.status;
  const you = view?.you;
  const tabs: { id: Tab; label: string; show: boolean }[] = [
    { id: "overview", label: "Overview", show: true },
    { id: "draft", label: "Draft", show: !!view?.enabled && status !== "enrollment" && status !== "closed" },
    { id: "team", label: "My team", show: status === "active" && !!you },
    { id: "matchup", label: "Matchup", show: status === "active" },
    { id: "standings", label: "Standings", show: status === "active" },
    { id: "rules", label: "Rules", show: true },
  ];
  const activeTab = tabs.find((t) => t.id === tab && t.show) ? tab : "overview";

  return (
    <GdPage code={code} className="fb-page">
      <GameDayMasthead
        code={code ?? ""}
        compact
        title="Prototype · optional"
        heading="Fantasy Football"
        sub={`${view?.season ?? s.season} season · ${view?.capacity?.total ?? 10} teams · half-PPR · regular-season games only`}
      />
      <Ticker
        stats={[
          { label: "Status", value: view?.enabled ? labelOf(status) : "Off", className: "accent sm" },
          { label: "Human teams", value: view?.capacity ? `${view.capacity.humans} of ${view.capacity.max}` : "—", className: "sm" },
          { label: "Next lineup lock", value: view?.nextLock ? `Weeks ${view.nextLock.first}–${view.nextLock.last}` : "—", className: "sm" },
          { label: "Your team", value: you ? (you.autopilotNow || you.autopilot ? "Autopilot" : "You manage it") : "Not enrolled", className: "sm" },
        ]}
      />

      <div aria-live="polite" className="fb-status">
        {error && <p className="fb-error" role="alert">{error}</p>}
        {notice && <p className="fb-ok" role="status">{notice}</p>}
      </div>

      <div role="tablist" aria-label="Fantasy football sections" className="fb-tabs">
        {tabs.filter((t) => t.show).map((t) => (
          <button key={t.id} role="tab" id={`fb-tab-${t.id}`} aria-selected={activeTab === t.id} aria-controls={`fb-panel-${t.id}`} className={"gd-btn" + (activeTab === t.id ? " gd-go" : "")} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      <section role="tabpanel" id={`fb-panel-${activeTab}`} aria-labelledby={`fb-tab-${activeTab}`} className="ui-surface fb-panel">
        {!view && !error && <p>Loading fantasy football…</p>}
        {view && activeTab === "overview" && <Overview view={view} busy={busy} act={act} leagueId={leagueId} />}
        {view && activeTab === "draft" && <Draft view={view} busy={busy} act={act} leagueId={leagueId} />}
        {view && activeTab === "team" && <MyTeam view={view} busy={busy} act={act} leagueId={leagueId} />}
        {view && activeTab === "matchup" && <Matchup view={view} week={week} setWeek={setWeek} />}
        {view && activeTab === "standings" && <Standings view={view} />}
        {view && activeTab === "rules" && <Rules view={view} />}
      </section>
      <Footer>Prototype. Fantasy football only reads committed NFL results; it never changes them.</Footer>
    </GdPage>
  );
}

const labelOf = (st?: string) => (st === "enrollment" ? "Enrollment open" : st === "drafting" ? "Drafting" : st === "active" ? "In season" : st === "closed" ? "No competition" : "Off");

type Act = (fn: () => Promise<unknown>, done?: string) => Promise<void>;

function Overview({ view, busy, act, leagueId }: { view: FantasyView; busy: boolean; act: Act; leagueId: string }) {
  if (!view.enabled) {
    return (
      <div>
        <h2>Fantasy football is off in this league</h2>
        <p>It is an optional extra: a competition of up to ten fantasy teams (fewer in a league with fewer NFL teams) scored from the NFL games this league plays. It never affects the NFL league itself.</p>
        {view.isCommissioner ? (
          <>
            <p>Only the commissioner can switch it on, and only before the regular season starts.</p>
            <button className="gd-btn gd-go" disabled={busy || view.canEnable === false} onClick={() => act(() => fantasyApi.enable(leagueId, true), "Fantasy football is on. Enrollment is open.")}>
              Switch fantasy football on
            </button>
            {view.canEnable === false && <p className="fb-note">The regular season has started; try again next preseason.</p>}
          </>
        ) : (
          <p>Ask your commissioner to switch it on.</p>
        )}
      </div>
    );
  }
  const cap = view.capacity!;
  return (
    <div>
      <h2>{view.status === "enrollment" ? "Enrollment" : "Competition"}</h2>
      <p>
        <b>{cap.humans}</b> human {cap.humans === 1 ? "team" : "teams"} · <b>{cap.aiFilled}</b> AI-managed slot{cap.aiFilled === 1 ? "" : "s"} · {cap.total} teams in all.
      </p>
      <p className="fb-note">{String(view.rules.limit)}</p>
      {view.note && <p className="fb-note">{view.note}</p>}
      {view.status === "enrollment" && (
        <div className="fb-actions">
          {!view.you && (
            <button className="gd-btn gd-go" disabled={busy || view.canEnroll === false} onClick={() => act(() => fantasyApi.enroll(leagueId), "You are enrolled.")}>
              Enroll my account
            </button>
          )}
          {view.you && (
            <button className="gd-btn" disabled={busy} onClick={() => act(() => fantasyApi.withdraw(leagueId), "You withdrew.")}>
              Withdraw
            </button>
          )}
          {view.full && <p role="alert" className="fb-error">This competition already has {cap.max} human teams, so you cannot enroll. You have not been added to anything.</p>}
          {view.isCommissioner && (
            <button className="gd-btn" disabled={busy || !view.canStartDraft} onClick={() => act(() => fantasyApi.startDraft(leagueId), "The draft has started. Participation is now frozen.")}>
              Start the draft (freezes enrollment)
            </button>
          )}
          {view.isCommissioner && !view.canStartDraft && <p className="fb-note">The draft can start once NFL rosters are set (training camp or later) and at least one person has enrolled. If it has not started when the regular season is advanced into, the server finishes it then.</p>}
        </div>
      )}
      <h3>Teams</h3>
      <table className="stbl fb-table">
        <caption className="sr-only">Fantasy teams</caption>
        <thead><tr><th>#</th><th>Team</th><th>Manager</th><th>Control</th></tr></thead>
        <tbody>
          {(view.teams ?? []).map((t, i) => (
            <tr key={t.teamId} className={view.you?.teamId === t.teamId ? "highlight" : ""}>
              <td>{t.slot !== null ? t.slot + 1 : i + 1}</td>
              <td className="name">{t.name}</td>
              <td>{t.kind === "human" ? t.owner : `AI manager · ${t.blurb}`}</td>
              <td>{t.kind === "ai" ? "AI" : t.autopilot ? "Autopilot" : "Human"}</td>
            </tr>
          ))}
          {view.status === "enrollment" && Array.from({ length: Math.max(0, cap.aiFilled) }, (_, i) => (
            <tr key={`ai-${i}`}><td>—</td><td className="name">AI manager slot</td><td>Filled with a named AI manager when the draft starts</td><td>AI</td></tr>
          ))}
        </tbody>
      </table>
      {view.you && (
        <p>
          <b>Autopilot:</b> {view.you.autopilot ? `on — ${view.you.note ?? "you switched it on"}` : view.you.autopilotNow ? `this block — ${view.you.note ?? "no lineup was submitted before the lock"}` : "off"}.{" "}
          {view.status !== "enrollment" && (
            <button className="gd-btn" disabled={busy} onClick={() => act(() => fantasyApi.autopilot(leagueId, !view.you!.autopilot), view.you!.autopilot ? "You are back in control." : "Autopilot is on.")}>
              {view.you.autopilot ? "Resume control" : "Switch autopilot on"}
            </button>
          )}
        </p>
      )}
      {view.nextLock && <p className="fb-note">Next lineup lock: {view.nextLock.rule}</p>}
    </div>
  );
}

function Draft({ view, busy, act, leagueId }: { view: FantasyView; busy: boolean; act: Act; leagueId: string }) {
  const d = view.draft!;
  const [pos, setPos] = useState("ALL");
  const teamName = useMemo(() => new Map((view.teams ?? []).map((t) => [t.teamId, t.name])), [view.teams]);
  const avail = d.available.filter((p) => pos === "ALL" || p.position === pos).sort((a, b) => b.projection - a.projection).slice(0, 60);
  const recent = [...d.picks].reverse().slice(0, 12);
  return (
    <div>
      <h2>Draft {view.status === "active" ? "(complete)" : ""}</h2>
      {view.status === "drafting" && (
        <p role="status">
          Pick <b>{d.pickNo + 1}</b> of {d.total} · round {d.round} · on the clock: <b>{d.onClock?.name ?? "—"}</b>
          {d.deadline && <> · clock ends {new Date(d.deadline).toLocaleString()}</>}
          {d.yourTurn && <b> — it is your pick.</b>}
        </p>
      )}
      {view.draftCompletion === "rule" && <p className="fb-note">The regular season was advanced into before the draft finished, so the server completed it by autopick (see Rules).</p>}
      {d.needs.length > 0 && (
        <p>Your roster still needs: {d.needs.map((n) => `${n.need} ${n.position}`).join(", ")}.</p>
      )}
      {view.status === "drafting" && (
        <>
          <label htmlFor="fb-pos">Position </label>
          <select id="fb-pos" value={pos} onChange={(e) => setPos(e.target.value)}>
            {["ALL", "QB", "RB", "WR", "TE"].map((p) => <option key={p}>{p}</option>)}
          </select>
          <table className="stbl fb-table">
            <caption>Best available (top 60 by projection)</caption>
            <thead><tr><th>Player</th><th>Pos</th><th>NFL team</th><th>Age</th><th>OVR</th><th>Proj/gm</th><th><span className="sr-only">Draft</span></th></tr></thead>
            <tbody>
              {avail.map((p) => (
                <tr key={p.id}>
                  <td className="name">{p.name}</td><td>{p.position}</td><td>{p.team}</td><td>{p.age}</td><td>{p.overall}</td><td>{p.projection.toFixed(1)}</td>
                  <td>
                    <button className="gd-btn gd-go" disabled={busy || !d.yourTurn} aria-label={`Draft ${p.name}`} onClick={() => act(() => fantasyApi.pick(leagueId, p.id, d.pickNo), `Drafted ${p.name}.`)}>
                      Draft
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <h3>Recent picks</h3>
      <ol className="fb-picks">
        {recent.map((p) => (
          <li key={p.pickNo}>#{p.pickNo + 1} {teamName.get(p.teamId)} — {p.name} ({p.position}, {p.team}){p.source !== "human" && p.source !== "ai" ? ` · ${p.source}` : ""}</li>
        ))}
      </ol>
    </div>
  );
}

function MyTeam({ view, busy, act, leagueId }: { view: FantasyView; busy: boolean; act: Act; leagueId: string }) {
  const roster = view.roster ?? [];
  const byId = useMemo(() => new Map(roster.map((p) => [p.id, p])), [roster]);
  const lineup = view.lineup;
  const [starters, setStarters] = useState<Record<string, string>>(lineup?.starters ?? {});
  const [bench, setBench] = useState<string[]>(lineup?.bench ?? []);
  const revKey = useRef("");
  // adopt the server's lineup whenever it changes (a save, a reload)
  useEffect(() => {
    const k = `${lineup?.blockFirst}|${lineup?.rev}|${JSON.stringify(lineup?.starters)}|${JSON.stringify(lineup?.bench)}`;
    if (revKey.current !== k && lineup) {
      revKey.current = k;
      setStarters(lineup.starters);
      setBench(lineup.bench);
    }
  }, [lineup]);
  if (!lineup) return <p>The regular season is over; there is no lineup left to set.</p>;

  const positionOf = new Map(roster.map((p) => [p.id, p.position]));
  const place = (slot: string, id: string) => {
    const next = placeInSlot({ starters, bench }, positionOf, slot, id);
    setStarters(next.starters);
    setBench(next.bench);
  };
  const move = (i: number, d: -1 | 1) => setBench(moveOnBench({ starters, bench }, i, d).bench);
  const complete = isCompleteLineup({ starters, bench }, roster.length);
  const dirty = JSON.stringify(starters) !== JSON.stringify(lineup.starters) || JSON.stringify(bench) !== JSON.stringify(lineup.bench);
  const options = (slot: string): RosterPlayer[] => roster.filter((p) => ACCEPTS[slot]!.includes(p.position));

  return (
    <div>
      <h2>Lineup for weeks {lineup.blockFirst}–{lineup.blockLast}</h2>
      <p>
        One lineup covers every NFL week of this block. It locks when the block's games are committed ({view.nextLock?.rule}). Source: {lineup.source === "suggested" ? "a suggestion — save it to confirm" : lineup.source}.
      </p>
      <table className="stbl fb-table">
        <caption>Starters</caption>
        <thead><tr><th>Slot</th><th>Player</th></tr></thead>
        <tbody>
          {SLOT_ORDER.map((slot) => (
            <tr key={slot}>
              <td><label htmlFor={`fb-slot-${slot}`}>{slot === "FLEX" ? "FLEX (RB/WR/TE)" : slot}</label></td>
              <td>
                <select id={`fb-slot-${slot}`} value={starters[slot] ?? ""} onChange={(e) => place(slot, e.target.value)}>
                  {!starters[slot] && <option value="">Choose…</option>}
                  {options(slot).map((p) => <option key={p.id} value={p.id}>{p.name} ({p.position}, {p.team})</option>)}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3 id="fb-bench-h">Bench — substitution priority</h3>
      <p className="fb-note">For a bye, or a starter officially out at the lock, the first available, eligible player listed here steps in. Nobody is ever swapped because of how they played.</p>
      <ol aria-labelledby="fb-bench-h" className="fb-bench">
        {bench.map((id, i) => (
          <li key={id}>
            <span>{i + 1}. {byId.get(id)?.name} ({byId.get(id)?.position}, {byId.get(id)?.team})</span>{" "}
            <button className="gd-btn" aria-label={`Move ${byId.get(id)?.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button className="gd-btn" aria-label={`Move ${byId.get(id)?.name} down`} disabled={i === bench.length - 1} onClick={() => move(i, 1)}>↓</button>
          </li>
        ))}
      </ol>
      <div className="fb-actions">
        <button
          className="gd-btn gd-go"
          disabled={busy || !complete || (!dirty && lineup.source === "human")}
          onClick={() => act(() => fantasyApi.lineup(leagueId, { blockFirst: lineup.blockFirst, rev: lineup.rev, starters, bench }), "Lineup saved for this block.")}
        >
          Save lineup
        </button>
        {!complete && <span className="fb-note"> Every slot needs a player.</span>}
      </div>
      <h3>Roster</h3>
      <p>{roster.map((p) => `${p.name} (${p.position})${p.ambiguous ? " — shares a name with a teammate: unavailable, nothing is guessed" : ""}`).join(" · ")}</p>
    </div>
  );
}

function SideCard({ side }: { side: MatchupSide }) {
  return (
    <div className="fb-side">
      <h3>{side.name} — {pts(side.hundredths)}</h3>
      {side.lineup && <p className="fb-sub">Lineup set by {{ owner: "its owner", "carried-over": "the carry-over rule (owner submitted nothing)", default: "the default rule", ai: "its AI manager" }[side.lineup.by]}; locked with the NFL commit.</p>}
      <table className="stbl fb-table">
        <caption className="sr-only">{side.name} scoring</caption>
        <thead><tr><th>Slot</th><th>Player</th><th>Pts</th></tr></thead>
        <tbody>
          {side.slots.map((sl) => (
            <tr key={sl.slot}>
              <td>{sl.slot}</td>
              <td className="name">
                {sl.player ?? <i>empty</i>}{sl.position ? ` (${sl.position})` : ""}
                {sl.note && <small className="fb-sub"> {sl.substituted ? `Substitute for ${sl.named}. ` : ""}{sl.note}</small>}
                {sl.rows.length > 0 && (
                  <details>
                    <summary>Scoring breakdown</summary>
                    <ul>{sl.rows.map((r) => <li key={r.key}>{r.label}: {r.units} → {pts(r.hundredths)}</li>)}</ul>
                  </details>
                )}
              </td>
              <td>{pts(sl.hundredths)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Matchup({ view, week, setWeek }: { view: FantasyView; week: number | undefined; setWeek: (w: number) => void }) {
  const weeks = view.weeks ?? [];
  if (weeks.length === 0) {
    return (
      <div>
        <h2>Matchups</h2>
        <p>No fantasy week has been revealed to you yet. Scores appear only for NFL weeks you have revealed, exactly like game results (you have revealed through week {view.revealedThrough ?? 0}).</p>
        {view.unscoredNote && <p className="fb-note">{view.unscoredNote}</p>}
      </div>
    );
  }
  const list = view.matchups ?? [];
  const mine = list.find((m) => m.mine);
  return (
    <div>
      <h2>Week {view.week} matchups{(list[0]?.revision ?? 1) > 1 ? ` (corrected, revision ${list[0]!.revision})` : ""}</h2>
      {view.seasonComplete && <p className="fb-note">The fantasy regular season is complete for you: these are the final standings.</p>}
      <label htmlFor="fb-week">Week </label>
      <select id="fb-week" value={week ?? view.week ?? weeks[weeks.length - 1]} onChange={(e) => setWeek(Number(e.target.value))}>
        {weeks.map((w) => <option key={w} value={w}>Week {w}</option>)}
      </select>
      {view.unscoredNote && <p className="fb-note">{view.unscoredNote}</p>}
      <ul className="fb-scores">
        {list.map((m) => (
          <li key={m.home.teamId} className={m.mine ? "fb-mine" : ""}>
            {m.home.name} <b>{pts(m.home.hundredths)}</b> – <b>{pts(m.away.hundredths)}</b> {m.away.name}
            {m.home.hundredths === m.away.hundredths ? " (tie)" : ""}
          </li>
        ))}
      </ul>
      {mine && (
        <div className="fb-sides">
          <SideCard side={mine.home} />
          <SideCard side={mine.away} />
        </div>
      )}
    </div>
  );
}

function Standings({ view }: { view: FantasyView }) {
  return (
    <div>
      <h2>Standings (through week {view.revealedThrough ?? 0})</h2>
      <table className="stbl fb-table">
        <caption className="sr-only">Fantasy standings</caption>
        <thead><tr><th>#</th><th>Team</th><th>W</th><th>L</th><th>T</th><th>Pct</th><th>PF</th><th>PA</th></tr></thead>
        <tbody>
          {(view.standings ?? []).map((r) => (
            <tr key={r.teamId} className={view.you?.teamId === r.teamId ? "highlight" : ""}>
              <td>{r.rank}</td><td className="name">{r.name}</td><td>{r.wins}</td><td>{r.losses}</td><td>{r.ties}</td><td>{r.pct.toFixed(3)}</td><td>{pts(r.pointsFor)}</td><td>{pts(r.pointsAgainst)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="fb-note">{String(view.rules.standings)}</p>
    </div>
  );
}

function Rules({ view }: { view: FantasyView }) {
  const r = view.rules;
  const unsupported = (r.unsupported as string[]) ?? [];
  return (
    <div>
      <h2>Rules (prototype)</h2>
      <dl className="fb-rules">
        {([["Teams", "teams"], ["Roster", "roster"], ["Scoring", "scoring"], ["Lineups and locks", "lineup"], ["Automatic substitutions", "substitution"], ["Autopilot", "autopilot"], ["Draft completion", "draftCompletion"], ["Standings", "standings"], ["Privacy", "privacy"]] as const).map(([h, k]) => (
          <div key={k}><dt>{h}</dt><dd>{String(r[k])}</dd></div>
        ))}
      </dl>
      <h3>Not scored (unsupported by the stored statistics)</h3>
      <ul>{unsupported.map((u) => <li key={u}>{u}</li>)}</ul>
    </div>
  );
}
