import { useCallback, useEffect, useRef, useState } from "react";

import { TEAMS_BY_CODE } from "@/data/teams";
import { GameDayMasthead } from "@/design/GameDayMasthead";
import { GdPage } from "@/design/GdPage";
import "@/design/gameday.css";
import "@/design/gameday-blocks.css";
import "./fortune-shop.css";
import { useMotionLevel } from "@/motion/level";
import type { ShopKind, ShopPurchase, ShopView } from "@/sim/OnlineLeagueClient";
import { eventEffect, eventLine } from "@/state/eventNarrative";
import { openedEvents, revealedEvents, revealKey } from "@/state/eventReveals";
import { SHOP_CLOSED, shopConfirm } from "@/state/fortuneText";
import { FORTUNE, FORTUNE_KINDS, pricesFor, tierOf } from "@/state/fortune";
import { TILT_LIMITS } from "@/state/randomEvents";
import { onlineSession } from "@/state/online";
import { useStore } from "@/state/store";

const label = (c: string) => TEAMS_BY_CODE[c]?.label ?? c;
const WINDOW = { preseason: "end of preseason", deadline: "trade deadline" } as const;
const KIND: Record<ShopKind, { name: string; does: string }> = {
  boost: { name: "Boost", does: "Makes your own team's random events more likely to be good. You can't bet on your team for the block it lands in." },
  jinx: { name: "Jinx", does: "Makes another team's random events more likely to be bad. You can't bet on that team for the rest of the season." },
  protect: { name: "Protect", does: "Makes every one of your team's random events a little more likely to be good. You can't bet on your team for the block it lands in." },
};

const points = (x: number) => Math.round(x * 100);

/** What a price buys, from the one table the server draws with. */
function describe(kind: ShopKind, price: number): string {
  if (kind === "protect") return `adds ${points(FORTUNE.protect.find((p) => p.price === price)!.add)} points to the chance that each of your events is good`;
  const t = tierOf(price)!;
  const side = kind === "boost" ? "good" : "bad";
  const which = t.all ? "every event" : "one event";
  const when = t.windows > 1 ? " at both of this season's rolls" : "";
  return `adds ${points(kind === "boost" ? t.add : t.jinxAdd)} points to the chance that ${which} is ${side}${when}; a ${side} one is minor ${t.sizes.minor}%, moderate ${t.sizes.moderate}%, severe ${t.sizes.major}%`;
}

/** A die that tumbles and lands on a sealed card. It is theatre: nothing has been drawn when it plays, and it never shows a result. */
function Die({ onDone }: { onDone: () => void }) {
  const [face, setFace] = useState(0);
  useEffect(() => {
    const spin = setInterval(() => setFace((f) => (f + 1) % 6), 110);
    const stop = setTimeout(onDone, 1600);
    return () => {
      clearInterval(spin);
      clearTimeout(stop);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <p className="shop-die" aria-label="Rolling">
      {String.fromCodePoint(0x2680 + face)}
    </p>
  );
}

export function FortuneShop() {
  const session = onlineSession();
  const state = useStore();
  const motion = useMotionLevel();
  const [view, setView] = useState<ShopView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<ShopKind>("boost");
  const [price, setPrice] = useState<number>(pricesFor("boost")[0]!);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [rolling, setRolling] = useState(false);
  /** one key per intended purchase: a retry after a lost answer is the same purchase */
  const key = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!session) return;
    try {
      setView(await session.client.fortune(session.leagueId));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the shop.");
    }
  }, [session?.leagueId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void load();
  }, [load, state.stage]);
  useEffect(() => {
    key.current = null;
    setError(null);
  }, [kind, price, target]);

  if (!session) {
    return (
      <GdPage code="" className="fortune-shop">
        <p className="shop-note">The fortune shop is part of online leagues.</p>
      </GdPage>
    );
  }

  const own = view?.ownTeam ?? session.teamCode;
  const ownOnly = kind === "boost" || kind === "protect";
  const others = (view?.teams ?? []).filter((t) => t !== own);
  const aim = ownOnly ? own : others.includes(target) ? target : (others[0] ?? "");

  const pick = (k: ShopKind) => {
    setKind(k);
    setPrice(pricesFor(k)[0]!);
    setTarget("");
  };

  const buy = async () => {
    if (!view?.window) return;
    if (!confirm(shopConfirm(kind, KIND[kind].name, price, label(aim), kind === "boost" && tierOf(price)!.windows > 1))) return;
    setBusy(true);
    setError(null);
    key.current ??= crypto.randomUUID();
    try {
      await session.client.fortuneBuy(session.leagueId, { kind, price, target: aim, key: key.current, window: view.window });
      key.current = null;
      if ((kind === "boost" || kind === "jinx") && motion !== "off") setRolling(true);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nothing was bought.");
      await load();
    } finally {
      setBusy(false);
    }
  };

  /** what a revealed roll did to a team, and who tilted it: read from the league document, which holds only what has been revealed */
  const outcome = (p: ShopPurchase) => {
    const k = `${p.season}|${p.window}`;
    const events = state.randomEvents?.rolls[k]?.[p.target]?.events ?? [];
    if (!events.length) return "No events.";
    // nothing a card on the events screen still hides is said here: the GM turns it over there first
    const { shown, faceDown } = openedEvents(state, k, events, revealedEvents(revealKey(session.leagueId, own)));
    const where = p.target === own ? "on the Random events screen" : "on the Random events screen, under Around the league";
    if (!shown.length) return `Their events at that roll are still face down. Click their cards open ${where}.`;
    return `Their events at that roll: ${shown.map((e) => `${eventLine(state, e)} (${eventEffect(e)})`).join(" ")}${faceDown ? ` Others are still face down: click their cards open ${where}.` : ""}`;
  };
  const aimedAtMe = Object.entries(state.randomEvents?.fortune ?? {}).flatMap(([k, teams]) =>
    (teams[own]?.applied ?? []).filter((a) => a.kind === "jinx").map((a) => ({ k, ...a })),
  );

  // the games can be watched before the league has moved on to the roll itself: until then there is nothing to reveal
  // rolls are pruned after a couple of seasons, so only a recent purchase can still be waiting for one
  const waiting = (p: ShopPurchase) =>
    p.status === "sealed" || (p.status === "revealed" && p.season >= state.season - 1 && !state.randomEvents?.rolls[`${p.season}|${p.window}`]);
  const sealed = view?.purchases.filter(waiting) ?? [];
  const done = view?.purchases.filter((p) => !waiting(p)) ?? [];

  return (
    <GdPage code={own} className="fortune-shop">
      <GameDayMasthead code={own} title="Fortune shop" heading="Fortune Shop" sub="Points only. You buy odds, never a result." compact />
      {error && <p role="alert" className="shop-error">{error}</p>}
      {view && !view.on && <p className="shop-note">{view.why ?? SHOP_CLOSED}</p>}
      {view?.on && (
        <>
          <p><strong>Points:</strong> {view.balance ?? "your starting balance"} · {view.window ? `Open for the ${WINDOW[view.window]} roll.` : "Closed until the next fortune roll opens."}</p>
          {rolling && <Die onDone={() => setRolling(false)} />}
          {view.window && !rolling && (
            <section className="ui-surface shop-item" aria-label="Buy">
              <p className="shop-prices">
                {FORTUNE_KINDS.map((k) => (
                  <button key={k} type="button" className="gd-btn" aria-pressed={kind === k} onClick={() => pick(k)}>{KIND[k].name}</button>
                ))}
              </p>
              <p>{KIND[kind].does}</p>
              {!ownOnly && (
                <label>
                  Team{" "}
                  <select value={aim} onChange={(e) => setTarget(e.target.value)}>
                    {others.map((t) => <option key={t} value={t}>{label(t)}</option>)}
                  </select>
                </label>
              )}
              <p className="shop-prices">
                {pricesFor(kind).map((n) => (
                  <button key={n} type="button" className="gd-btn" aria-pressed={price === n} onClick={() => setPrice(n)}>{n} points</button>
                ))}
              </p>
              <p className="shop-note">This {describe(kind, price)}. It tilts the events the league draws anyway and never adds one; no chance goes below {points(TILT_LIMITS.floor)}% or above {points(TILT_LIMITS.cap)}%.</p>
              <button type="button" className="gd-btn gd-go" disabled={busy || !aim || (view.balance !== null && view.balance < price)} onClick={() => void buy()}>
                Buy for {price} points
              </button>
            </section>
          )}
          {sealed.length > 0 && !rolling && (
            <section aria-label="Sealed">
              <h3>Sealed until the roll is revealed</h3>
              {sealed.map((p) => (
                <div key={p.id} className="shop-item shop-sealed">
                  <strong>{KIND[p.kind].name}</strong> · {label(p.target)} · {p.price} points · {WINDOW[p.window]} {p.season}
                </div>
              ))}
            </section>
          )}
          {done.length > 0 && (
            <section aria-label="Revealed">
              <h3>Revealed</h3>
              {done.map((p) => (
                <div key={p.id} className="ui-surface shop-item">
                  <strong>{KIND[p.kind].name}</strong> · {label(p.target)} · {p.season} {WINDOW[p.window]}
                  <div>{p.status === "refunded" ? `Not used: your ${p.price} points were returned.` : outcome(p)}</div>
                </div>
              ))}
            </section>
          )}
          {aimedAtMe.length > 0 && (
            <section aria-label="Aimed at you">
              <h3>Aimed at your team</h3>
              {aimedAtMe.map((a) => (
                <p key={a.id}>{label(a.buyer)}: {KIND[a.kind].name} ({a.k.replace("|", " ")})</p>
              ))}
            </section>
          )}
        </>
      )}
    </GdPage>
  );
}
