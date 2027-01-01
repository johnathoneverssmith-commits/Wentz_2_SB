import type { GameResult, LeagueState } from "@/domain";
import { TEAMS_BY_CODE } from "@/data/teams";
import { ordinal, posLabel, weeksOut } from "@/util/format";

import { isHumansOnly } from "./leagueFormat";
import { authoritativeStandings } from "./standings";

/**
 * Where a team stands in its division (or, in a humans-only league, the one table), in plain words, and what a week
 * did to it.
 *
 * Everything here is worked out from the games it is handed, never from the records stored on the teams: a screen
 * passes the games this GM has seen, so nothing can give away a result they haven't watched. It says how many games
 * apart two teams are and how many are left. It never says who needs what: that is a playoff scenario, and there are none.
 */
type RaceState = Pick<LeagueState, "teams" | "games" | "config" | "schedule">;
interface Rec { w: number; l: number; t: number; diff: number }

const label = (code: string): string => TEAMS_BY_CODE[code]?.label ?? code;

export const recordText = (r: { w: number; l: number; t: number }): string => (r.t ? `${r.w}-${r.l}-${r.t}` : `${r.w}-${r.l}`);

const regular = (games: readonly GameResult[]): GameResult[] => games.filter((g) => g.phase === "REG" && g.played);

function recordsOf(codes: readonly string[], games: readonly GameResult[]): Record<string, Rec> {
  const out: Record<string, Rec> = Object.fromEntries(codes.map((c) => [c, { w: 0, l: 0, t: 0, diff: 0 }]));
  for (const g of games) {
    for (const [team, us, them] of [[g.homeTeam, g.homeScore, g.awayScore], [g.awayTeam, g.awayScore, g.homeScore]] as const) {
      const r = out[team];
      if (!r) continue;
      r.diff += us - them;
      if (us > them) r.w++;
      else if (us < them) r.l++;
      else r.t++;
    }
  }
  return out;
}

/** The team's last five regular-season results, oldest first: "W L L W T". Empty before its first game. */
export function lastFive(code: string, seen: readonly GameResult[]): string {
  return regular(seen)
    .filter((g) => g.homeTeam === code || g.awayTeam === code)
    .sort((a, b) => a.week - b.week)
    .slice(-5)
    .map((g) => {
      const margin = (g.homeScore - g.awayScore) * (g.homeTeam === code ? 1 : -1);
      return margin > 0 ? "W" : margin < 0 ? "L" : "T";
    })
    .join(" ");
}

const pct = (r: Rec): number => (r.w + r.l + r.t ? (r.w + r.t / 2) / (r.w + r.l + r.t) : 0);

export interface Race {
  /** 1 is first. */
  place: number;
  of: number;
  record: Rec;
  /** "AFC North", or null where the league is one table. */
  division: string | null;
  /** The team being chased, or, for the leader, the team chasing. */
  rival: string;
  /** Games between them: 0 is level. */
  games: number;
  /** Regular-season games this team still has to play. */
  left: number;
}

/** Null before any game of the season has been seen, and for a team not in the league. */
export function raceIn(s: RaceState, code: string, seen: readonly GameResult[]): Race | null {
  const games = regular(seen);
  const meta = TEAMS_BY_CODE[code];
  if (!s.teams[code] || !meta || games.length === 0) return null;
  const single = isHumansOnly(s);
  const field = Object.keys(s.teams).filter(
    (c) => single || (TEAMS_BY_CODE[c]?.conference === meta.conference && TEAMS_BY_CODE[c]?.division === meta.division),
  );
  if (field.length < 2) return null;
  const rec = recordsOf(field, games);
  const rank = authoritativeStandings({ ...s, games })?.divisionRank;
  field.sort((a, b) => (rank ? rank[a]! - rank[b]! : 0) || pct(rec[b]!) - pct(rec[a]!) || rec[b]!.diff - rec[a]!.diff);
  const at = field.indexOf(code);
  const rival = field[at === 0 ? 1 : 0]!;
  const [top, under] = at === 0 ? [rec[code]!, rec[rival]!] : [rec[rival]!, rec[code]!];
  const played = games.filter((g) => g.homeTeam === code || g.awayTeam === code).length;
  const total = s.schedule.filter((g) => g.phase === "REG" && (g.homeTeam === code || g.awayTeam === code)).length;
  return {
    place: at + 1,
    of: field.length,
    record: rec[code]!,
    division: single ? null : `${meta.conference} ${meta.division}`,
    rival,
    // with a bye between them a team can lead on percentage from half a game down; that reads as level
    games: Math.max(0, (top.w - under.w + (under.l - top.l)) / 2),
    left: Math.max(0, total - played),
  };
}

const gamesWord = (n: number): string => (n === 0.5 ? "half a game" : n === 1 ? "1 game" : `${n} games`);

/** "1.5 games behind Pittsburgh in the AFC North, 2 to play." */
export function raceLine(r: Race): string {
  const where = r.division ? `the ${r.division}` : "the league";
  const gap =
    r.games === 0
      ? r.place <= 2
        ? `Level with ${label(r.rival)} at the top of ${where}`
        : `Level on games with ${label(r.rival)}, first in ${where}`
      : r.place === 1
        ? `Leading ${where} by ${gamesWord(r.games)} over ${label(r.rival)}`
        : `${gamesWord(r.games)} behind ${label(r.rival)}${r.division ? ` in ${where}` : ""}`;
  const text = `${gap}${r.left > 0 ? `, ${r.left} to play` : ""}.`;
  return text[0]!.toUpperCase() + text.slice(1);
}

export interface Change {
  key: "record" | "place" | "race" | "injuries";
  text: string;
}

/**
 * What a regular-season week changed for a team: its record, its place, the race, and who got hurt. `seen` must hold
 * only games the GM may know about, and the week is described only once their own result is among them (or on a bye).
 */
export function whatItChanged(s: RaceState, code: string, seen: readonly GameResult[], week: number): Change[] {
  const upTo = regular(seen).filter((g) => g.week <= week);
  const now = raceIn(s, code, upTo);
  if (!now) return [];
  const was = raceIn(s, code, upTo.filter((g) => g.week < week));
  const slate = upTo.filter((g) => g.week === week);
  const gameOf = (c: string) => slate.find((g) => g.homeTeam === c || g.awayTeam === c);
  const mine = gameOf(code);
  const out: Change[] = [];

  if (mine) {
    const before = was ? recordText(was.record) : "0-0";
    out.push({ key: "record", text: `Your record goes from ${before} to ${recordText(now.record)}.` });
  }
  const where = now.division ? `in the ${now.division}` : `of ${now.of} in the league`;
  const place =
    !was || was.place === now.place
      ? `${was ? "Still " : ""}${ordinal(now.place)} ${where}`
      : `${was.place > now.place ? "Up" : "Down"} from ${ordinal(was.place)} to ${ordinal(now.place)} ${where}`;
  out.push({ key: "place", text: `${place}.` });

  // the other team in the race, and how it got on; not when it was your own opponent, which you have just watched
  const theirs = gameOf(now.rival);
  let news = "";
  if (theirs && theirs !== mine) {
    const home = theirs.homeTeam === now.rival;
    const [us, them] = home ? [theirs.homeScore, theirs.awayScore] : [theirs.awayScore, theirs.homeScore];
    const other = label(home ? theirs.awayTeam : theirs.homeTeam);
    news = ` ${label(now.rival)} ${us > them ? "beat" : us < them ? "lost to" : "tied"} ${other} ${Math.max(us, them)}–${Math.min(us, them)}.`;
  }
  out.push({ key: "race", text: raceLine(now) + news });

  if (mine) out.push({ key: "injuries", text: injuryLine(mine, code) });
  return out;
}

/** "One new injury: Name (CB), 3–5 weeks." The longest first; the report below has them all. */
export function injuryLine(g: GameResult, code: string): string {
  const hurt = (g.injuries ?? [])
    .filter((e) => e.team === code)
    .sort((a, b) => (b.projectedWeeks[1] ?? 0) - (a.projectedWeeks[1] ?? 0));
  const first = hurt[0];
  if (!first) return "No new injuries.";
  const who = `${first.player} (${posLabel(first.position)}), ${weeksOut(first.projectedWeeks)}`;
  return hurt.length === 1 ? `One new injury: ${who}.` : `${hurt.length} new injuries, the longest ${who}.`;
}
