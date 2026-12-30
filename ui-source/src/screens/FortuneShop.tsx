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
import { FORTUNE, FORTUNE_KINDS, FORTUNE_SLOT, pricesFor } from "@/state/fortune";
import { onlineSession } from "@/state/online";
import { useStore } from "@/state/store";

const label = (c: string) => TEAMS_BY_CODE[c]?.label ?? c;
const WINDOW = { preseason: "end of preseason", deadline: "trade deadline" } as const;
const KIND: Record<ShopKind, { name: string; does: string }> = {
  boost: { name: "Boost", does: "Better odds of good luck for your own team." },
  jinx: { name: "Jinx", does: "Better odds of bad luck for another team. You can't bet on that team for the rest of the season." },
  protect: { name: "Protect", does: "Lower odds of bad luck for your own team." },
  raise: { name: "Raise the stakes", does: "Makes a severe result more likely, good or bad." },
};

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** What a price buys, from the one table the server rolls with. */
function describe(kind: ShopKind, price: number): string {
  if (kind === "protect") {
    const f = FORTUNE.protect.find((p) => p.price === price)!.factor;
    return `${f === 0.5 ? "halves" : "quarters"} your bad-luck chance`;
  }
  if (kind === "raise") return `moves ${FORTUNE.raise.points} points of size odds to severe`;
  const t = FORTUNE.ladder.find((x) => x.price === price)!;
  return `${t.rolls > 1 ? `${t.rolls} rolls at ` : ""}${pct(t.chance)} chance: minor ${t.sizes.minor}%, moderate ${t.sizes.moderate}%, severe ${t.sizes.major}%`;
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
  const aim = ownOnly ? own : kind === "jinx" ? (others.includes(target) ? target : (others[0] ?? "")) : target || own;

  const pick = (k: ShopKind) => {
    setKind(k);
    setPrice(pricesFor(k)[0]!);
    setTarget("");
  };

  const buy = async () => {
    if (!view?.window) return;
    if (!confirm(`Spend ${price} points on ${KIND[kind].name} (${label(aim)})? There is no refund if the roll misses.`)) return;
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
    const events = (state.randomEvents?.rolls[k]?.[p.target]?.events ?? []).filter((e) => e.slot >= FORTUNE_SLOT.good);
    return events.length ? events.map((e) => `${eventLine(state, e)} (${eventEffect(e)})`).join(" ") : "Nothing happened.";
  };
  const aimedAtMe = Object.entries(state.randomEvents?.fortune ?? {}).flatMap(([k, teams]) =>
    (teams[own]?.applied ?? []).filter((a) => a.kind === "jinx" || (a.kind === "raise" && a.buyer !== own)).map((a) => ({ k, ...a })),
  );

  const sealed = view?.purchases.filter((p) => p.status === "sealed") ?? [];
  const done = view?.purchases.filter((p) => p.status !== "sealed") ?? [];

  return (
    <GdPage code={own} className="fortune-shop">
      <GameDayMasthead code={own} title="Fortune shop" heading="Fortune Shop" sub="Points only. You buy odds, never a result." compact />
      {error && <p role="alert" className="shop-error">{error}</p>}
      {view && !view.on && <p className="shop-note">The fortune shop is not open in this league.</p>}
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
                    {(kind === "raise" ? view.teams : others).map((t) => <option key={t} value={t}>{label(t)}</option>)}
                  </select>
                </label>
              )}
              <p className="shop-prices">
                {pricesFor(kind).map((n) => (
                  <button key={n} type="button" className="gd-btn" aria-pressed={price === n} onClick={() => setPrice(n)}>{n} points</button>
                ))}
              </p>
              <p className="shop-note">{describe(kind, price)}. Without a purchase each roll is {pct(FORTUNE.base.chance)} good and {pct(FORTUNE.base.chance)} bad; no chance ever passes {pct(FORTUNE.cap)}.</p>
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
