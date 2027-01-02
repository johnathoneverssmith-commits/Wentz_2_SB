/**
 * What a person's staff advises at the trade deadline: up to three offers, each put forward by a different
 * staff member with their own reason, or plainly no trade when there is nothing worth doing.
 */
import type { LeagueState, TradeAsset } from "@/domain";
import { TEAMS_BY_CODE } from "@/data/teams";
import { cpuToCpuOffer } from "./aiTrades";
import { pickLabel } from "./draftPicks";
import { capUsedOf } from "./seed";

/** The front office. Names only: nothing here changes what is advised. */
export const DEADLINE_STAFF: readonly { name: string; title: string }[] = [
  { name: "Chip Overbudget", title: "Director of Impulse Buys" },
  { name: "Agnes Picksworth", title: "Keeper of the Draft Picks" },
  { name: "Buck Noodleman", title: "Assistant to the Assistant Coach" },
  { name: "Dr. Penny Capspace", title: "Vice President of Spreadsheets" },
  { name: "Walt \"Film Room\" Pruitt", title: "Senior Rewinder" },
  { name: "Lou Gatorbath", title: "Director of Morale and Coolers" },
];

export interface DeadlineOption {
  staff: string;
  toTeam: string;
  give: TradeAsset[];
  get: TradeAsset[];
  /** the offer in a line */
  offer: string;
  why: string;
  /** what it does to the cap; `over` when it ends above the limit */
  cap: string;
  over: boolean;
}

const staffAt = (s: LeagueState, teamCode: string, i: number): string => {
  let h = s.season * 31 + (s.tradeDeadline?.round ?? 0) * 7;
  for (const c of teamCode) h = (h * 31 + c.charCodeAt(0)) | 0;
  const p = DEADLINE_STAFF[(Math.abs(h) + i) % DEADLINE_STAFF.length]!;
  return `${p.name}, ${p.title}`;
};

const hit = (s: LeagueState, a: TradeAsset): number => (a.kind === "player" && a.playerId ? (s.players[a.playerId]?.contract?.cap_hit_by_year[0] ?? 0) : 0);
const named = (s: LeagueState, a: TradeAsset): string => (a.kind === "pick" && a.pick ? pickLabel(a.pick) : (s.players[a.playerId ?? ""]?.name ?? "a player"));

/** Why a staff would make no offer at all, for the screen to say. */
export function noTradeReason(s: LeagueState, teamCode: string): string {
  const t = s.teams[teamCode]!;
  return t.wins <= t.losses
    ? `At ${t.wins}-${t.losses}, this isn't the year to spend picks or depth on a rental. Keep them.`
    : "Nothing on the market improves the starting lineup enough to be worth its price.";
}

export function deadlineOptions(s: LeagueState, teamCode: string, count = 3): DeadlineOption[] {
  const d = s.tradeDeadline;
  const team = s.teams[teamCode];
  if (!d || !team) return [];
  const out: DeadlineOption[] = [];
  const skip = new Set<string>();
  while (out.length < count) {
    const o = cpuToCpuOffer(s, teamCode, d.round * 1000 + d.index, true, skip);
    if (!o) break;
    const p = s.players[o.toAssets[0]!.playerId!]!;
    skip.add(p.id);
    const best = Object.values(s.players)
      .filter((x) => x.nfl_team === teamCode && !x.retired && !x.free_agent && x.position === p.position)
      .reduce((n, x) => Math.max(n, x.overall), 0);
    const years = p.contract?.years_remaining ?? 0;
    const delta = o.toAssets.reduce((n, a) => n + hit(s, a), 0) - o.fromAssets.reduce((n, a) => n + hit(s, a), 0);
    const room = team.cap.total - capUsedOf(s, teamCode) - delta;
    const upgrade = best === 0 ? `We have nobody at ${p.position}.` : p.overall > best ? `${p.overall} beats our best ${p.position} (${best}).` : `Strengthens ${p.position} behind our ${best}.`;
    const term = years <= 1 ? `A ${p.age}-year-old rental: we only pay for this season.` : `${p.age} years old with ${years} years on the deal.`;
    const picks = o.fromAssets.filter((a) => a.kind === "pick").length;
    const price = picks === 0 ? "No draft picks leave the building." : `It costs ${picks} pick${picks === 1 ? "" : "s"}.`;
    out.push({
      staff: staffAt(s, teamCode, out.length),
      toTeam: o.toTeam,
      give: o.fromAssets,
      get: o.toAssets,
      offer: `${o.fromAssets.map((a) => named(s, a)).join(", ")} to ${TEAMS_BY_CODE[o.toTeam]?.label ?? o.toTeam} for ${p.name} (${p.position} ${p.overall})`,
      why: `${upgrade} ${term} ${price}`,
      cap: room >= 0 ? `Leaves $${room.toFixed(1)}M of cap room.` : `Exceeds the cap limit by $${(-room).toFixed(1)}M.`,
      over: room < 0,
    });
  }
  return out;
}

/** The staff member who speaks on an offer somebody else made. */
export const deadlineAdviser = (s: LeagueState, teamCode: string): string => staffAt(s, teamCode, 0);
