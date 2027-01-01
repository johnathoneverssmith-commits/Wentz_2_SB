import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Panel, Tabs, Ticker, useTabs } from "@/components/primitives";
import { TEAMS_BY_CODE } from "@/data/teams";
import { SideGamesPanel } from "@/components/SideGamesPanel";
import { GameDayMasthead } from "@/design/GameDayMasthead";
import { GdPage } from "@/design/GdPage";
import "@/design/gameday.css";
import "@/design/gameday-blocks.css";
import "./betting-gameday.css";
import { OnlineError, onlineSession } from "@/state/online";
import { useStore } from "@/state/store";
import type { BettingBet, BettingBoard, BettingOffering, BettingQuote } from "@/sim/OnlineLeagueClient";

const label = (c: string) => TEAMS_BY_CODE[c]?.label ?? c;
const pts = (n: number) => `${n.toLocaleString()} pts`;

/**
 * Points betting. Points only: nothing here can be bought, redeemed or transferred. Every price, limit and reason on
 * this screen comes from the server; this file decides nothing about eligibility or odds.
 */
export function Betting() {
  const session = onlineSession();
  const [board, setBoard] = useState<BettingBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<BettingOffering | null>(null);
  const [stake, setStake] = useState(25);
  const [quote, setQuote] = useState<BettingQuote | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const placeKey = useRef<string | null>(null);
  const tabs = useTabs("games");

  const load = useCallback(async () => {
    if (!session) return;
    try {
      setBoard(await session.client.betting(session.leagueId));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the betting board.");
    }
  }, [session]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 20_000);
    return () => clearInterval(t);
  }, [load]);

  // any change to the slip or stake voids the quote and the key that went with it
  useEffect(() => {
    setQuote(null);
    placeKey.current = null;
  }, [chosen, stake]);

  if (!session) {
    return (
      <GdPage code="" className="betting">
        <p className="bet-note">Betting is part of online leagues. Open an online league to use it.</p>
      </GdPage>
    );
  }

  const choose = (o: BettingOffering) => {
    setNotice(null);
    setChosen((cur) => (cur?.id === o.id ? null : o));
  };

  const getQuote = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const q = await session.client.bettingQuote(session.leagueId, chosen!.id, stake);
      placeKey.current = crypto.randomUUID();
      setQuote(q);
    } catch (e) {
      setQuote(null);
      setNotice(e instanceof OnlineError || e instanceof Error ? e.message : "No quote.");
    } finally {
      setBusy(false);
    }
  };

  const place = async () => {
    if (!quote || !placeKey.current) return;
    setBusy(true);
    try {
      // the same key on a retry is the same bet: a dropped answer can never place it twice
      if (!board?.draft) throw new Error("The betting draft isn't open.");
      await session.client.bettingPlace(session.leagueId, quote.token, placeKey.current, board.draft.turn);
      setNotice("Bet accepted. Its odds are fixed.");
      setChosen(null);
      await load();
      tabs.setActive("bets");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "The bet was not placed.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  const team = board?.ownTeam ?? session.teamCode;
  const open = board?.bets.filter((b) => b.status === "open") ?? [];
  const settled = board?.bets.filter((b) => b.status !== "open") ?? [];
  const pass = async () => {
    if (!board?.draft) return;
    setBusy(true);
    try {
      await session.client.bettingPass(session.leagueId, board.draft.turn);
      setNotice("You passed. You take no more turns in this betting draft.");
      setChosen(null);
      setQuote(null);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "The pass was not recorded.");
    } finally {
      await load();
      setBusy(false);
    }
  };
  const draft = board?.draft ?? null;
  const closeAndAdvance = async () => {
    if (!session.isCommissioner || !draft) return;
    const who = draft.onTheClock?.name ?? "the GM on the clock";
    if (!confirm(`Close the betting draft and advance the league?\n\nSelections already made stand. ${who} and anyone who has not finished lose their remaining turns, and nothing is bet for them. This cannot be undone.`)) return;
    setBusy(true);
    try {
      await session.client.forceAdvance(session.leagueId, useStore.getState().stage, session.checkpoint ?? undefined, { closeBetting: true });
      setNotice("Betting closed and the league advanced.");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "The league did not advance.");
    } finally {
      await load();
      setBusy(false);
    }
  };

  return (
    <GdPage code={team} className="betting">
      <GameDayMasthead code={team} title="Points betting" heading="Betting" sub="Points only. No cash value, no purchases, no transfers." compact />
      {error && <p role="alert" className="bet-error">{error}</p>}
      {/* the commissioner's switch, only while there is no draft here to be playing (it is fixed once one begins) */}
      {board && !draft && <SideGamesPanel kinds={["betting"]} onChanged={() => void load()} />}
      {board && (
        <>
          <Ticker
            stats={[
              { label: "Available", value: pts(board.balance.available) },
              { label: "Reserved on open bets", value: pts(board.balance.reserved) },
              { label: "Most you can have at risk", value: `${pts(board.balance.maxExposure)} (${pts(board.balance.exposureLeft)} left)` },
              { label: "Season futures at risk, at most", value: `${pts(board.balance.maxFuturesExposure)} (${pts(board.balance.futuresExposureLeft)} left)` },
              { label: "Net on settled bets", value: pts(board.balance.settledNet) },
              ...(board.balance.recoveryDue > 0 ? [{ label: "Owed back from a correction", value: `${pts(board.balance.recoveryDue)} (collected as half of each block allowance and fantasy reward you earn; wager winnings never repay it)` }] : []),
            ]}
          />
          <section className="ui-surface bet-lock" aria-label="When betting closes">
            {board.window ? (
              <p>
                <strong>Open: weeks {board.window.weeks[0]}–{board.window.weeks[1]}.</strong> {board.window.rule}
              </p>
            ) : (
              <p>{board.closedReason}</p>
            )}
            {board.marketNote && <p className="bet-note" data-testid="bet-market-note">{board.marketNote}</p>}
            {board.funds && (
              <div className="bet-note" data-testid="bet-funds">
                {board.funds.allowance.on && board.funds.allowance.window !== null && (
                  <p>
                    Your allowance: {pts(board.funds.allowance.total)} a season, credited in {board.funds.allowance.windows} instalments as each window opens (this window's: {pts(board.funds.allowance.installment)}).
                  </p>
                )}
                {board.funds.pending.length > 0 && (
                  <ul>
                    {board.funds.pending.map((p, i) => (
                      <li key={i}>
                        {pts(p.stake)} is waiting on a bet that settles {p.settlesWhen}. Settlement releases it to you right then, with no need to watch anything.{" "}
                        {p.usableFromWindow === null ? "A window that closes at that same checkpoint cannot use it; stake it from the next window that opens after that." : `It can be staked in window ${p.usableFromWindow}, from that checkpoint on, and in any later window.`}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <p className="bet-note">
              Limits (provisional): stake {board.limits.minStake}–{board.limits.maxStake} pts, parlays {board.limits.parlayLegs[0]}–{board.limits.parlayLegs[1]} legs, no bet pays more than {pts(board.limits.maxPayout)}.
            </p>
            {board.excludedTeams.length > 0 && (
              <ul className="bet-note">
                {board.excludedTeams.map((e) => (
                  <li key={e.team}>{e.reason} You can't bet on anything that depends on {label(e.team)} until the season ends.</li>
                ))}
              </ul>
            )}
          </section>

          {draft && (
            <section className="ui-surface bet-draft" aria-label="Betting draft" data-testid="bet-draft">
              <h2>Betting draft</h2>
              {draft.status === "open" && draft.onTheClock ? (
                <p className="bet-note" data-testid="bet-turn">
                  {draft.yourTurn ? "It's your turn." : `${draft.onTheClock.name} is on the clock.`} Round {draft.round} of {draft.rounds}. Take one selection from the board and choose your stake, or pass. A selection you take leaves the board for everyone else, and a pass ends your turns for this block. There is no timer: the league waits for each turn.
                </p>
              ) : (
                <p className="bet-note">The betting draft for this block is over{draft.closedBy === "commissioner" ? " (the commissioner closed it)" : ""}. What is left on the board is not available to anyone.</p>
              )}
              <ol className="bet-order">
                {draft.order.map((o) => (
                  <li key={o.user}>
                    {o.name}{o.you ? " (you)" : ""}: {o.picks} of {draft.rounds} selections{o.passed ? ", passed" : ""}
                  </li>
                ))}
              </ol>
              {draft.status === "open" && draft.yourTurn && (
                <button type="button" className="gd-btn" disabled={busy} onClick={() => void pass()}>
                  Pass (no more turns this block)
                </button>
              )}
              {draft.status === "open" && session.isCommissioner && (
                <button type="button" className="gd-btn gd-cut" disabled={busy} data-testid="bet-close" onClick={() => void closeAndAdvance()}>
                  Commissioner: close betting and advance
                </button>
              )}
              <p className="bet-note">The league's checkpoint button waits for this draft. Only the commissioner's close-and-advance moves the league on before everyone has finished.</p>
            </section>
          )}

          <div className="bet-layout">
            <div>
              <Tabs
                tabs={[
                  { id: "games", label: "Board" },
                  { id: "bets", label: `My bets${open.length ? ` (${open.length} open)` : ""}` },
                ]}
                active={tabs.active}
                onChange={tabs.setActive}
                label="Betting sections"
              />
              <Panel open={tabs.active === "games"} id="games">
                {board.boardNote && draft?.status === "open" && <p className="bet-note">{board.boardNote}</p>}
                {board.offerings.length === 0 && <p className="bet-note">{draft?.status === "complete" ? "Nothing is left on the board for this block." : (board.preparing?.waiting ? "The odds are shown once every GM has watched the games already played. The league waits for them before the next block (the commissioner can skip)." : board.preparing ? `The odds for this block are still being worked out (${board.preparing.done} of ${board.preparing.total} replays). The draft opens when they are ready, and the league waits for it (the commissioner can skip).` : (board.closedReason ?? "The board opens with the betting draft."))}</p>}
                {([75, 50, 25] as const).map((tier) => {
                  const rows = board.offerings.filter((o) => o.tier === tier);
                  if (rows.length === 0) return null;
                  return (
                    <section key={tier} className="ui-surface bet-game" aria-label={rows[0]!.tierLabel}>
                      <h3>{rows[0]!.tierLabel}</h3>
                      <div className="bet-markets">
                        {rows.map((o) => (
                          <OfferingButton key={o.id} o={o} on={chosen?.id === o.id} onPick={choose} />
                        ))}
                      </div>
                    </section>
                  );
                })}
              </Panel>
              <Panel open={tabs.active === "bets"} id="bets">
                <h3>Open</h3>
                {open.length === 0 && <p className="bet-note">No open bets.</p>}
                {open.map((b) => (
                  <BetCard key={b.id} b={b} />
                ))}
                <h3>Settled</h3>
                {settled.length === 0 && <p className="bet-note">Nothing is shown as settled yet. Bets settle at the league's checkpoints; a block's results are disclosed to everyone when the next window opens, and the payout is spendable then; no watching needed.</p>}
                {settled.map((b) => (
                  <BetCard key={b.id} b={b} />
                ))}
              </Panel>
            </div>

            <aside className="ui-surface bet-slip" aria-label="Bet slip">
              <h2>Bet slip</h2>
              {!chosen && <p className="bet-note">Pick one offering from the board. A parlay on the board is one selection.</p>}
              {chosen && (
                <ul>
                  {chosen.legs.map((l) => (
                    <li key={l.text}>
                      {l.text} <span className="bet-odds">{l.odds.toFixed(2)}</span>
                    </li>
                  ))}
                  <li>
                    <button type="button" className="gd-btn" onClick={() => setChosen(null)} aria-label="Remove the selection">
                      Remove
                    </button>
                  </li>
                </ul>
              )}
              <label>
                Stake (points)
                <input type="number" min={board.limits.minStake} max={board.limits.maxStake} step={1} value={stake} onChange={(e) => setStake(Math.trunc(Number(e.target.value)))} />
              </label>
              <button type="button" className="gd-btn" disabled={busy || !chosen} onClick={() => void getQuote()}>
                Get quote
              </button>
              {quote && (
                <div className="bet-quote" aria-live="polite">
                  <dl>
                    <dt>Type</dt>
                    <dd>{quote.type}</dd>
                    <dt>Odds (decimal)</dt>
                    <dd>{quote.odds.toFixed(2)}</dd>
                    <dt>Stake</dt>
                    <dd>{pts(quote.stake)}</dd>
                    <dt>Total return if it wins</dt>
                    <dd>
                      {pts(quote.totalReturn)}
                      {quote.capped ? ` (capped at ${pts(board.limits.maxPayout)})` : ""}
                    </dd>
                    <dt>Net profit if it wins</dt>
                    <dd>{pts(quote.netProfit)}</dd>
                    <dt>Closes</dt>
                    <dd>{quote.window?.rule}</dd>
                  </dl>
                  <details>
                    <summary>How it settles</summary>
                    <ul>
                      {quote.settlement.map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ul>
                  </details>
                  <button type="button" className="gd-btn gd-go" disabled={busy || !draft?.yourTurn} title={draft?.yourTurn ? undefined : "You can take a selection only on your turn."} onClick={() => void place()}>
                    Take this selection
                  </button>
                </div>
              )}
              <p role="status" className="bet-note">{notice}</p>
            </aside>
          </div>
        </>
      )}
    </GdPage>
  );
}

function OfferingButton({ o, on, onPick }: { o: BettingOffering; on: boolean; onPick: (o: BettingOffering) => void }) {
  const why = o.blocked;
  return (
    <div className="bet-market" data-testid="bet-offering" data-offering={o.id}>
      <button type="button" className="gd-btn" aria-pressed={on} disabled={!!why} aria-describedby={why ? `why-${o.id}` : undefined} onClick={() => onPick(o)}>
        <span>
          {o.type === "parlay" ? "Parlay (one selection): " : o.type === "future" ? "Season future: " : ""}
          {o.legs.map((l) => l.text).join(" + ")}
        </span>{" "}
        <span className="bet-odds">{o.odds.toFixed(2)}</span> <span className="bet-note">about {o.chance}%</span>
      </button>
      {why && (
        <p id={`why-${o.id}`} className="bet-why">
          {why}
        </p>
      )}
    </div>
  );
}

function BetCard({ b }: { b: BettingBet }) {
  const label = useMemo(() => (b.type === "parlay" ? `${b.legs.length}-leg parlay` : b.type === "future" ? "Future" : "Single"), [b]);
  return (
    <article className="ui-surface bet-card" data-status={b.status}>
      <h4>
        {label}: {b.stake} pts at {b.odds.toFixed(2)} <span className="bet-status">{b.status}</span>
      </h4>
      <ul>
        {b.legs.map((l, i) => (
          <li key={i}>
            {l.text} ({l.odds.toFixed(2)}){l.result ? `: ${l.result}` : ""}
          </li>
        ))}
      </ul>
      <p>{b.explanation}</p>
    </article>
  );
}
