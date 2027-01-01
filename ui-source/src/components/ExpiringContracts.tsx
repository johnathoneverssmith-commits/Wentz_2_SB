import { useMemo, useState } from "react";
import { useLeagueActions } from "@/state/useLeagueActions";

import { OvrPill } from "@/components/bits";
import { extensionAsk } from "@/state/contracts";
import { useStore } from "@/state/store";
import { marketScale } from "@/state/capEconomy";
import { millions, posLabel } from "@/util/format";

/**
 * Who walks at the end of this season unless the GM acts.
 *
 * A deal that runs out leaves the player unsigned the moment the season is
 * finalized, and nothing said so. He can be re-signed in the off-season
 * window (`state/contractEvents.ts`); this is the list, with what each would
 * ask. A holdout can be paid from here in the off-season, not during one.
 */
const IN_SEASON = new Set(["preseason", "regularSeason", "tradeDeadline", "tradeDeadlineSummary", "midseasonFreeAgency", "midseasonFreeAgencySummary", "midseasonDepthChart", "playoffs"]);

export function ExpiringContracts({ teamCode }: { teamCode: string }) {
  const actions = useLeagueActions();
  const [note, setNote] = useState<Record<string, string>>({});
  // an extended player stops expiring, so his row disappeared the moment it
  // worked — with nothing to say it had
  const [done, setDone] = useState<string[]>([]);
  const players = useStore((s) => s.players);
  const scale = marketScale({ capScale: useStore((s) => s.capScale) });
  const expiring = useMemo(
    () =>
      Object.values(players)
        .filter(
          (p) =>
            p.nfl_team === teamCode &&
            !p.retired &&
            !p.free_agent &&
            p.contract &&
            p.contract.years_remaining <= 1 &&
            p.overall >= 70,
        )
        .sort((a, b) => b.overall - a.overall),
    [players, teamCode],
  );
  // a star staying away from the team until he is paid: CPU teams pay theirs
  // as the contract window opens (`startHoldouts`); a person sees it here
  const holdouts = useMemo(
    () => Object.values(players).filter((p) => p.holdout === teamCode && p.nfl_team === teamCode && !p.retired),
    [players, teamCode],
  );
  const stage = useStore((s) => s.stage);
  if (expiring.length === 0 && done.length === 0 && holdouts.length === 0) return null;
  const shown = expiring.slice(0, 5);

  return (
    <div className="notice" role="status" style={{ marginBottom: 16 }}>
      {done.map((line) => (
        <p key={line} style={{ margin: "0 0 8px", fontSize: 12, color: "var(--good)" }}>
          {line}
        </p>
      ))}
      {holdouts.map((p) => {
        const ask = extensionAsk(p, scale);
        return (
          <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, marginBottom: 10 }}>
            <OvrPill value={p.overall} />
            <span>
              <strong>{p.name}</strong> ({posLabel(p.position)}) is holding out and won&rsquo;t play until he&rsquo;s traded or reports at the trade deadline. He wants{" "}
              {millions(ask.baseSalary)}/yr × {ask.years}.
            </span>
            {IN_SEASON.has(stage) ? null : note[p.id] ? (
              <span style={{ color: "var(--ink-dim)" }}>{note[p.id]}</span>
            ) : (
              <button
                type="button"
                className="btn-ghost"
                style={{ fontSize: 11, padding: "3px 8px", marginLeft: "auto" }}
                aria-label={`Pay ${p.name} his ask`}
                onClick={() => {
                  if (!confirm(`Extend ${p.name} for ${ask.years} more year${ask.years === 1 ? "" : "s"} at ${millions(ask.baseSalary)}/yr to end the holdout?`)) return;
                  setNote((n) => ({ ...n, [p.id]: "Extending…" }));
                  void actions.extend(p.id, ask).then((r) => {
                    setNote((n) => ({ ...n, [p.id]: r.ok ? "Signed; he reports" : (r.reason ?? "He turned it down.") }));
                    if (r.ok) setDone((d) => [...d, `${p.name} signed and ended his holdout.`]);
                  });
                }}
              >
                Pay him
              </button>
            )}
          </div>
        );
      })}
      {expiring.length > 0 && (
        <>
          <strong>
            {expiring.length === 1 ? "1 contract expires" : `${expiring.length} contracts expire`} after this season.
          </strong>{" "}
          You get the first chance to re-sign {expiring.length === 1 ? "him" : "them"} in the off-season, before anyone else can bid.
          <div style={{ display: "grid", gap: 6, marginTop: 10 }}>
            {shown.map((p) => (
              <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12 }}>
                <OvrPill value={p.overall} />
                <span style={{ fontWeight: 600 }}>{p.name}</span>
                <span style={{ color: "var(--ink-faint)" }}>
                  {posLabel(p.position)} · age {p.age} · would ask about {millions(extensionAsk(p, scale).baseSalary)}/yr
                </span>
              </div>
            ))}
            {expiring.length > shown.length && (
              <span style={{ fontSize: 11, color: "var(--ink-faint)" }}>and {expiring.length - shown.length} more</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
