import { useStore } from "@/state/store";
import { injuryDuration, onInjuredReserve } from "@/state/injuries";
import type { LeagueState, Player } from "@/domain";
import { posLabel } from "@/util/format";

const hurt = (s: LeagueState, team: string): Player[] =>
  Object.values(s.players)
    .filter((p) => p.nfl_team === team && !p.retired && !p.free_agent && !!p.injury_status)
    .sort((a, b) => b.overall - a.overall);

export const injuriesLabel = (s: LeagueState, team: string | null | undefined): string => {
  const n = team ? hurt(s, team).length : 0;
  return n ? `Injuries (${n})` : "Injuries";
};

/**
 * This GM's own injured, and who is left at each position: what a GM in the market needs to know to decide whether to
 * replace somebody. The league it reads is the one this GM has watched (online, the server sends nothing later).
 */
export function YourInjuries({ team }: { team: string }) {
  const s = useStore();
  const injured = hurt(s, team);
  if (injured.length === 0) return <div className="emptystate">Nobody on your roster is injured.</div>;
  const order = (position: Player["position"]) => s.depthChart?.[team]?.[position] ?? [];
  const cover = (position: Player["position"]): Player[] => {
    const rank = new Map(order(position).map((id, i) => [id, i]));
    return Object.values(s.players)
      .filter((p) => p.nfl_team === team && p.position === position && !p.retired && !p.free_agent && !p.injury_status)
      .sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER) || b.overall - a.overall);
  };
  return (
    <div>
      {injured.map((p) => {
        const inj = p.injury_status!;
        const healthy = cover(p.position);
        return (
          <div key={p.id} className="neg-row" data-injured={p.id} style={{ flexWrap: "wrap" }}>
            <span className="pname">
              {p.name} <span className="ppos">{posLabel(p.position)}</span> {p.overall}
            </span>
            <span style={{ fontSize: 12.5, fontWeight: 600, color: inj.status === "out" ? "var(--bad)" : "var(--notice)" }}>
              {inj.status === "out" ? "Out" : `${inj.status.charAt(0).toUpperCase()}${inj.status.slice(1)} (still plays)`} ·{" "}
              {injuryDuration(inj)}
              {onInjuredReserve(p, s.stage) ? " · injured reserve" : ""}
            </span>
            <p style={{ flexBasis: "100%", margin: "3px 0 0", fontSize: 11.5, color: "var(--ink-dim)" }}>
              {inj.description}. {healthy.length === 0
                ? `No healthy ${posLabel(p.position)} left: you need to replace him.`
                : `${healthy.length} healthy at ${posLabel(p.position)}: ${healthy.slice(0, 2).map((h) => `${h.name} (${h.overall})`).join(", ")}${healthy.length > 2 ? ", …" : ""}.`}
            </p>
          </div>
        );
      })}
    </div>
  );
}
