import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { OvrPill } from "@/components/bits";
import { Card, Footer } from "@/components/primitives";
import { CommissionerTakeTurn } from "@/components/CommissionerTakeTurn";
import { DecisionError, DecisionFrame, DecisionHeading } from "@/components/decisions/DecisionWorkspace";
import { PlayerStatsModal } from "@/components/PlayerStatsModal";
import { RosterFinance } from "@/components/roster/RosterFinance";
import { StageLoading } from "@/components/StageLoading";
import { useStaffPlan } from "@/components/StaffPlan";
import { TEAMS_BY_CODE } from "@/data/teams";
import type { Player } from "@/domain";
import {
  contractEventKindOf,
  contractOnTheClock,
  contractRounds,
  contractTurnToken,
  walkingAway,
  expiredPlayersOf,
  resignAsk,
  staffContractMove,
  type ContractTurnMove,
} from "@/state/contractEvents";
import { extensionAsk, previewRestructure } from "@/state/contracts";
import { marketScale, minSalaryM } from "@/state/capEconomy";
import { checkRelease, releasePenalty } from "@/state/reconciliation";
import { CONTRACT_MOVE_LIMIT, humanContractRounds } from "@/state/rules";
import { viewerTeamCode } from "@/state/selectors";
import { useStore } from "@/state/store";
import { useLeagueActions } from "@/state/useLeagueActions";
import { millions, posLabel } from "@/util/format";

type Move = ContractTurnMove | { kind: "finish" | "delegate"; letWalk?: boolean };

const DID = { restructure: "restructured", extend: "extended", release: "released", resign: "re-signed" } as const;

/**
 * The two off-season windows that open before the draft: contract adjustments, then re-signing expiring players.
 * One move or pass per turn, worst record first; the staff takes the turns a GM hands to them.
 */
export function ContractWindow() {
  const s = useStore();
  const nav = useNavigate();
  const actions = useLeagueActions();
  const staff = useStaffPlan();
  const code = viewerTeamCode(s);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  // state lags a render; a second click on a spent turn came back as "It isn't your turn"
  const acting = useRef(false);

  const kind = contractEventKindOf(s.stage);
  useEffect(() => {
    if (!kind) nav("/", { replace: true });
  }, [kind, nav]);

  const e = s.contractEvent;
  const clock = contractOnTheClock(s);
  useEffect(() => setOpen(null), [e?.round, e?.turnIndex]);

  const title = kind === "adjust" ? "Contract Adjustments" : "Re-signing";
  if (!kind || !e || e.kind !== kind || !code) {
    return (
      <Card>
        <div className="panel open">
          <StageLoading />
        </div>
      </Card>
    );
  }

  const yourTurn = clock === code;
  const finished = e.done.includes(code);
  const delegated = e.delegated.includes(code);
  const used = e.used[code] ?? 0;
  const byHand = humanContractRounds(s.config, kind);
  const team = s.teams[code]!;
  const room = Math.round((team.cap.total - team.cap.used) * 10) / 10;

  const act = (move: Move) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    // leaving the window is not tied to a turn; a move is
    const turn = move.kind === "finish" || move.kind === "delegate" ? undefined : contractTurnToken(s);
    void actions
      .contractTurn({ ...move, ...(turn ? { turn } : {}) })
      .then((res) => {
        if (!res.ok) setError(res.reason ?? "That didn't go through.");
        else setOpen(null);
      })
      .finally(() => {
        acting.current = false;
        setBusy(false);
      });
  };

  const list: Player[] = (
    kind === "resign"
      ? expiredPlayersOf(s, code)
      : Object.values(s.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent && p.contract)
  )
    .filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) =>
      kind === "resign" ? b.overall - a.overall : (b.contract?.cap_hit_by_year[0] ?? 0) - (a.contract?.cap_hit_by_year[0] ?? 0),
    );

  const describeStaff = () => {
    const st = useStore.getState();
    const move = staffContractMove(st, code);
    if (!move) {
      void staff
        .ask({ title: "Your staff would make no move.", lines: ["Nothing they would do is worth doing."], yes: "Pass this turn" })
        .then((ok) => ok && act({ kind: "pass" }));
      return;
    }
    const p = st.players[move.playerId];
    const what = p ? `${p.name} (${posLabel(p.position)} ${p.overall}, age ${p.age})` : "a player";
    const terms = move.kind === "resign" ? `: ${millions(move.salary)} a year for ${move.years} year${move.years === 1 ? "" : "s"}` : "";
    void staff
      .ask({ title: "Your staff would make this move:", lines: [`${move.kind} ${what}${terms}`], yes: "Do it" })
      .then((ok) => ok && act(move));
  };

  // closing the re-signing window gives up whoever is still unsigned: name them and ask first
  const finish = () => {
    const st = useStore.getState();
    const walking = walkingAway(st, code);
    if (walking.length === 0) return act({ kind: "finish" });
    void staff
      .ask({
        title: `${walking.length} of your players would walk:`,
        lines: walking.map((p) => `${p.name} (${posLabel(p.position)} ${p.overall}, age ${p.age}): asking ${millions(resignAsk(st, p).salary)} a year`),
        note: "Anyone you haven't re-signed goes to free agency after the draft. To have your staff re-sign who it can, go back and delegate the rest.",
        yes: "Let them walk",
        no: "Go back",
      })
      .then((ok) => ok && act({ kind: "finish", letWalk: true }));
  };

  const log = [...e.log].reverse().slice(0, 30);

  return (
    <DecisionFrame kind="market" code={code} focused={!!open}>
      <Card maxWidth={1100}>
        <DecisionHeading
          code={code}
          title={title}
          subtitle={
            kind === "adjust"
              ? `Round ${e.round} of ${contractRounds(kind)} · restructure, extend or release, up to ${CONTRACT_MOVE_LIMIT} moves`
              : `Round ${e.round} of ${contractRounds(kind)} · one expiring player a turn, worst record first`
          }
        >
          <p>{yourTurn && !finished && !delegated ? "Your turn" : "On the clock"}</p>
          <p>{clock ? (TEAMS_BY_CODE[clock]?.label ?? clock) : "Closing"}</p>
        </DecisionHeading>

        <DecisionError message={error} />
        {staff.card}

        <div className="notice" role="status">
          {finished ? (
            <>You are done with this window. It moves on once everyone else is.</>
          ) : delegated ? (
            <>Your staff is handling the rest of this window.</>
          ) : yourTurn ? (
            <>
              <strong>You&rsquo;re up.</strong>{" "}
              {kind === "adjust"
                ? `Make one move or pass. You have used ${used} of ${CONTRACT_MOVE_LIMIT}.`
                : "Re-sign one player or pass. A player accepts a fair offer; anyone you leave goes to free agency after the draft."}
            </>
          ) : (
            <>
              {clock ? (TEAMS_BY_CODE[clock]?.label ?? clock) : "The league"} is on the clock.
              {clock && <CommissionerTakeTurn team={clock} />}
            </>
          )}
          {byHand !== null && !finished && !delegated && <> After round {byHand} your staff takes your turns.</>}
          {!finished && !delegated && (
            <div style={{ marginTop: 8, display: "flex", gap: 14, flexWrap: "wrap" }}>
              {yourTurn && (
                <>
                  <button type="button" className="btnlink" disabled={busy} onClick={() => act({ kind: "pass" })}>
                    Pass this turn
                  </button>
                  <button type="button" className="btnlink" disabled={busy} onClick={describeStaff}>
                    Let my staff take this turn
                  </button>
                </>
              )}
              <button type="button" className="btnlink" disabled={busy} onClick={() => act({ kind: "delegate" })}>
                Delegate the rest to my staff
              </button>
              <button type="button" className="btnlink" disabled={busy} onClick={finish}>
                I&rsquo;m done with this window
              </button>
            </div>
          )}
        </div>

        <RosterFinance total={team.cap.total} used={team.cap.used} room={room} dead={team.cap.dead} />

        <div className="decision-toolbar">
          <label>
            Search players <input type="search" value={search} onChange={(ev) => setSearch(ev.target.value)} placeholder="Find a player" />
          </label>
        </div>

        {list.length === 0 && (
          <div className="emptystate">
            {search.trim() ? "No player matches." : kind === "resign" ? "You have no expiring players left to re-sign." : "No players under contract."}
          </div>
        )}
        {list.map((p) => {
          const hit = p.contract?.cap_hit_by_year[0] ?? 0;
          const canMove = yourTurn && !busy && !finished && !delegated;
          const restructure = kind === "adjust" ? previewRestructure(p, s.season, minSalaryM(s)) : null;
          const release = kind === "adjust" ? checkRelease(s, code, p.id) : null;
          return (
            <div key={p.id} data-player-id={p.id}>
              <div className="lobby-row">
                <div>
                  <p className="pname">
                    {p.name}
                    <span className="ppos">{posLabel(p.position)}</span>
                  </p>
                  <p className="lobby-sub">
                    Age {p.age} ·{" "}
                    {kind === "resign"
                      ? `asking ${millions(resignAsk(s, p).salary)}/yr for ${resignAsk(s, p).years}y`
                      : `${millions(hit)} this year · ${p.contract!.years_remaining}y left`}
                    {p.holdout === code && (
                      <strong> · Holding out: wants {millions(extensionAsk(p, marketScale(s)).baseSalary)}/yr for {extensionAsk(p, marketScale(s)).years}y</strong>
                    )}
                  </p>
                </div>
                <div className="lobby-actions">
                  <OvrPill value={p.overall} />
                  <button type="button" className="btnlink" aria-label={`Player details ${p.name}`} onClick={() => setInspecting(p.id)}>
                    Details
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!canMove}
                    aria-expanded={open === p.id}
                    aria-label={`${open === p.id ? "Close" : kind === "resign" ? "Re-sign" : "Adjust"} ${p.name}`}
                    onClick={() => setOpen(open === p.id ? null : p.id)}
                  >
                    {open === p.id ? "Close" : kind === "resign" ? "Re-sign" : "Adjust"}
                  </button>
                </div>
              </div>
              {open === p.id && canMove && kind === "resign" && (
                <TermsForm
                  label={`Offer to ${p.name}`}
                  salary={resignAsk(s, p).salary}
                  years={resignAsk(s, p).years}
                  submit="Re-sign him"
                  busy={busy}
                  onSubmit={(salary, years) => act({ kind: "resign", playerId: p.id, salary, years })}
                />
              )}
              {open === p.id && canMove && kind === "adjust" && (
                <div className="lobby-claim">
                  <p style={{ margin: "0 0 8px", fontSize: 12 }}>
                    Restructure: {restructure!.ok ? `frees ${millions(restructure!.freed ?? 0)} this year, paid later.` : restructure!.reason}{" "}
                    <button type="button" className="btnlink" disabled={busy || !restructure!.ok} onClick={() => act({ kind: "restructure", playerId: p.id })}>
                      Restructure
                    </button>
                  </p>
                  <p style={{ margin: "0 0 8px", fontSize: 12 }}>
                    Release: {release!.ok ? `leaves ${millions(releasePenalty(p))} of dead money and takes ${millions(hit)} off the books.` : release!.reason}{" "}
                    <button
                      type="button"
                      className="btnlink"
                      disabled={busy || !release!.ok}
                      onClick={() => {
                        if (confirm(`Release ${p.name}? This can't be undone.`)) act({ kind: "release", playerId: p.id });
                      }}
                    >
                      Release
                    </button>
                  </p>
                  <TermsForm
                    label={`Extend ${p.name}`}
                    salary={extensionAsk(p, marketScale(s)).baseSalary}
                    years={extensionAsk(p, marketScale(s)).years}
                    submit="Extend"
                    busy={busy}
                    onSubmit={(salary, years) => {
                      const ask = extensionAsk(p, marketScale(s));
                      // the guarantee keeps the share of the deal he asked for
                      const guaranteed = Math.round(((ask.guaranteed * salary * years) / Math.max(0.1, ask.baseSalary * ask.years)) * 10) / 10;
                      act({ kind: "extend", playerId: p.id, baseSalary: salary, years, guaranteed });
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}

        {log.length > 0 && (
          <>
            <p className="subhead">Latest moves</p>
            {log.map((m, i) => {
              const p = s.players[m.playerId];
              return (
                <div key={`${m.playerId}-${i}`} className="neg-row">
                  <span style={{ fontSize: 12.5 }}>
                    {TEAMS_BY_CODE[m.teamCode]?.abbr ?? m.teamCode} {DID[m.kind]} {p?.name ?? "a player"}
                    {m.salary ? ` · ${millions(m.salary)}/yr × ${m.years}y` : ""}
                  </span>
                </div>
              );
            })}
          </>
        )}

        <Footer>
          <span style={{ flex: 1, fontSize: 11.5, color: "var(--ink-faint)", alignSelf: "center" }}>
            {kind === "adjust" ? "Re-signing opens after this window." : "The rookie draft follows; whoever is unsigned goes to free agency after it."}
          </span>
        </Footer>
        {inspecting && s.players[inspecting] && <PlayerStatsModal player={s.players[inspecting]!} onClose={() => setInspecting(null)} />}
      </Card>
    </DecisionFrame>
  );
}

function TermsForm({
  label,
  salary: asked,
  years: askedYears,
  submit,
  busy,
  onSubmit,
}: {
  label: string;
  salary: number;
  years: number;
  submit: string;
  busy: boolean;
  onSubmit: (salary: number, years: number) => void;
}) {
  const [salary, setSalary] = useState(String(asked));
  const [years, setYears] = useState(String(askedYears));
  const value = Number(salary);
  return (
    <div className="lobby-form inline" role="group" aria-label={label}>
      <label>
        <span>Salary ($M/yr)</span>
        <input type="number" inputMode="decimal" min={0.1} step={0.1} value={salary} onChange={(ev) => setSalary(ev.target.value)} />
      </label>
      <label>
        <span>Years</span>
        <select value={years} onChange={(ev) => setYears(ev.target.value)}>
          {[1, 2, 3, 4, 5].map((y) => (
            <option key={y} value={String(y)}>
              {y}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn-primary"
        disabled={busy || !Number.isFinite(value) || value <= 0}
        onClick={() => onSubmit(Math.round(value * 10) / 10, Number(years))}
      >
        {busy ? "Submitting…" : submit}
      </button>
    </div>
  );
}
