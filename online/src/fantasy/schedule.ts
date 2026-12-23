/**
 * The 10-team weekly schedule and the standings.
 *
 * Schedule: the circle method over 10 team slots gives 9 rounds in which everyone meets
 * everyone exactly once, five matchups a round, nobody paired with themselves. NFL week `w`
 * plays round `(w - 1) mod 9`, so an 18-week season is two full round robins and every pair
 * meets exactly twice; a shorter season meets some pairs once and none more than twice. The
 * difference between any two pairs' meeting counts is never more than one.
 *
 * Standings: win percentage (a tie is half a win), then points scored, then head-to-head
 * where unambiguous (exactly two teams still level, and they have met with different results),
 * then a stable final fallback: the lower team slot (fixed when the draft order is set).
 */
import { FANTASY_TEAMS } from "./rules.js";

export interface Matchup {
  week: number;
  home: number;
  away: number;
}

/** Slots 0..n-1; the ROUNDS of one pass, as [a, b] pairs. */
export function roundRobinRounds(n = FANTASY_TEAMS): [number, number][][] {
  if (n < 2 || n % 2 !== 0) throw new Error("a round robin needs an even number of teams");
  const rounds: [number, number][][] = [];
  const ring = Array.from({ length: n - 1 }, (_, i) => i);
  const fixed = n - 1;
  for (let r = 0; r < n - 1; r++) {
    const pairs: [number, number][] = [];
    const a = ring[0]!;
    pairs.push(r % 2 === 0 ? [a, fixed] : [fixed, a]);
    for (let k = 1; k <= (n - 2) / 2; k++) {
      pairs.push([ring[k]!, ring[n - 1 - k]!]);
    }
    rounds.push(pairs);
    ring.unshift(ring.pop()!); // rotate
  }
  return rounds;
}

/** Every matchup of the season for weeks 1..weeks. Home/away is a label only: it has no scoring effect. */
export function buildSchedule(weeks: number, n = FANTASY_TEAMS): Matchup[] {
  const rounds = roundRobinRounds(n);
  const out: Matchup[] = [];
  for (let w = 1; w <= weeks; w++) {
    const cycle = Math.floor((w - 1) / rounds.length);
    for (const [a, b] of rounds[(w - 1) % rounds.length]!) {
      // second time around, swap the labels so the "home" side alternates
      out.push(cycle % 2 === 0 ? { week: w, home: a, away: b } : { week: w, home: b, away: a });
    }
  }
  return out;
}

export interface WeekResult {
  week: number;
  home: number;
  away: number;
  /** hundredths of a point */
  homeScore: number;
  awayScore: number;
}

export interface StandingRow {
  slot: number;
  wins: number;
  losses: number;
  ties: number;
  pointsFor: number;
  pointsAgainst: number;
  pct: number;
  rank: number;
  /** what separated this team from the one ranked directly above it (rank 1: none) */
  decidedBy: "none" | "win_pct" | "points" | "head_to_head" | "slot";
}

export function computeStandings(slots: readonly number[], results: readonly WeekResult[]): StandingRow[] {
  const rows = new Map<number, StandingRow>();
  for (const s of slots) rows.set(s, { slot: s, wins: 0, losses: 0, ties: 0, pointsFor: 0, pointsAgainst: 0, pct: 0, rank: 0, decidedBy: "none" });
  // head-to-head: wins of a over b
  const h2h = new Map<string, number>();
  const bump = (a: number, b: number, v: number) => h2h.set(`${a}>${b}`, (h2h.get(`${a}>${b}`) ?? 0) + v);
  const met = new Set<string>();
  for (const r of results) {
    const h = rows.get(r.home);
    const a = rows.get(r.away);
    if (!h || !a) continue;
    h.pointsFor += r.homeScore;
    h.pointsAgainst += r.awayScore;
    a.pointsFor += r.awayScore;
    a.pointsAgainst += r.homeScore;
    met.add(`${Math.min(r.home, r.away)}-${Math.max(r.home, r.away)}`);
    if (r.homeScore > r.awayScore) {
      h.wins++;
      a.losses++;
      bump(r.home, r.away, 1);
    } else if (r.homeScore < r.awayScore) {
      a.wins++;
      h.losses++;
      bump(r.away, r.home, 1);
    } else {
      h.ties++;
      a.ties++;
      bump(r.home, r.away, 0.5);
      bump(r.away, r.home, 0.5);
    }
  }
  for (const row of rows.values()) {
    const g = row.wins + row.losses + row.ties;
    row.pct = g === 0 ? 0 : (row.wins + row.ties / 2) / g;
  }
  const h2hPairs = new Set<string>(); // level pairs a decisive head-to-head separated
  const list = [...rows.values()].sort((x, y) => y.pct - x.pct || y.pointsFor - x.pointsFor || x.slot - y.slot);
  // head-to-head only for a level pair (same pct and same points scored) that has met with an unequal result
  for (let i = 0; i + 1 < list.length; ) {
    let j = i;
    while (j + 1 < list.length && list[j + 1]!.pct === list[i]!.pct && list[j + 1]!.pointsFor === list[i]!.pointsFor) j++;
    if (j === i + 1) {
      const a = list[i]!;
      const b = list[j]!;
      const ab = h2h.get(`${a.slot}>${b.slot}`) ?? 0;
      const ba = h2h.get(`${b.slot}>${a.slot}`) ?? 0;
      if (ba !== ab) h2hPairs.add(`${Math.min(a.slot, b.slot)}-${Math.max(a.slot, b.slot)}`);
      if (ba > ab) [list[i], list[j]] = [b, a];
    }
    i = j + 1;
  }
  list.forEach((r, i) => {
    r.rank = i + 1;
    const above = list[i - 1];
    r.decidedBy = !above ? "none" : above.pct !== r.pct ? "win_pct" : above.pointsFor !== r.pointsFor ? "points" : h2hPairs.has(`${Math.min(above.slot, r.slot)}-${Math.max(above.slot, r.slot)}`) ? "head_to_head" : "slot";
  });
  return list;
}
