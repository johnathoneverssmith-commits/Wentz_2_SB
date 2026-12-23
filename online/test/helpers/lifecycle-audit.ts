import type { LeagueState, Player } from "@/domain";

/**
 * Independent bookkeeping for a league that is being driven through its seasons.
 *
 * Nothing here calls the function it is checking: the cap, the release rule, a contract year passing and roster
 * legality are written out again from the published rules (`howItWorks.ts` "Trades", `docs/ROSTER_REPAIR_AND_CONTRACTS.md`),
 * so a mistake in the game's helper and a mistake here have to agree before one goes unnoticed.
 *
 * Two traps that made an earlier audit report 65,000 violations that were not real (docs/AUDIT_multiseason_2026-10.md):
 * a practice-squad player's owner is `PS:<team>`, and a team's cap counts its practice squad and its dead money.
 */
export type Contract = NonNullable<Player["contract"]>;

interface Held {
  owner: string;
  fa: boolean;
  retired: boolean;
  age: number;
  overall: number;
  yearsPro: number;
  contract: Contract | null;
}
interface TeamBooks {
  dead: number;
  later: number[];
}
export interface Books {
  season: number;
  stage: string;
  players: Map<string, Held>;
  teams: Map<string, TeamBooks>;
  historyRows: number;
  /** cap news held back for the next league year, $M owed by team (costs only) */
  heldCosts: Map<string, number>;
}

export interface Violation {
  code: string;
  where: string;
  detail: string;
}

const r1 = (n: number): number => Math.round(n * 10) / 10;
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const clubOf = (owner: string): string => (owner.startsWith("PS:") ? owner.slice(3) : owner);

/** Its own copy: several contract moves edit the arrays in place. */
function copyDeal(c: Contract): Contract {
  return {
    ...c,
    cap_hit_by_year: [...c.cap_hit_by_year],
    ...(c.salary_by_year ? { salary_by_year: [...c.salary_by_year] } : {}),
    ...(c.guaranteed_by_year ? { guaranteed_by_year: [...c.guaranteed_by_year] } : {}),
  };
}

export function readBooks(s: LeagueState): Books {
  const players = new Map<string, Held>();
  for (const [id, p] of Object.entries(s.players)) {
    players.set(id, {
      owner: p.nfl_team,
      fa: !!p.free_agent,
      retired: !!p.retired,
      age: p.age,
      overall: p.overall,
      yearsPro: p.years_pro,
      contract: p.contract ? copyDeal(p.contract) : null,
    });
  }
  const teams = new Map<string, TeamBooks>();
  for (const [code, t] of Object.entries(s.teams)) teams.set(code, { dead: t.cap.dead ?? 0, later: [...(t.cap.deadLater ?? [])] });
  const heldCosts = new Map<string, number>();
  for (const e of s.randomEvents?.capEntries ?? [])
    if (e.status === "pending" && e.amount < 0) heldCosts.set(e.teamCode, (heldCosts.get(e.teamCode) ?? 0) - e.amount);
  return { season: s.season, stage: s.stage, players, teams, historyRows: s.history.filter((h) => h.season === s.season).length, heldCosts };
}

/** The bonus still unspent on a deal: its own split where that adds up, otherwise what a restructure left on each year. */
function bonusLeft(c: Contract): { split: boolean; bonus: number } {
  const n = c.cap_hit_by_year.length;
  const split = !!c.salary_by_year && !!c.guaranteed_by_year && c.guaranteed_by_year.length === n && c.salary_by_year.length === n &&
    c.cap_hit_by_year.every((h, i) => Math.abs(c.salary_by_year![i]! + c.guaranteed_by_year![i]! - h) <= 0.06);
  return { split, bonus: split ? sum(c.guaranteed_by_year!) : (c.prorated_per_year ?? 0) * c.years_remaining };
}

/**
 * What ending a contract early owes in all, this year and later, from the published rule: the usual penalty (22% of the
 * yearly hit for each year left, at most 75% of one year, on a shaped deal's average hit), or the unamortized bonus if
 * that is more; and on top the unpaid guarantee beyond it, up to what the deal had left to pay.
 */
export function owedOnRelease(c: Contract): number {
  const years = c.years_remaining;
  const hits = c.cap_hit_by_year.slice(0, Math.max(1, years));
  const { split, bonus } = bonusLeft(c);
  const yearly = split ? sum(hits) / hits.length : (hits[0] ?? 0);
  const price = Math.max(Math.min(yearly * 0.22 * years, yearly * 0.75), bonus);
  return price + Math.min(Math.max(0, (c.guaranteed ?? 0) - price), sum(hits));
}
/** A demotion owes the same, except that a deal with no guarantee and no bonus owes nothing. */
export function owedOnDemotion(c: Contract): number {
  return (c.guaranteed ?? 0) <= 0 && bonusLeft(c).bonus <= 0 ? 0 : owedOnRelease(c);
}

/** The state on its own: ownership, contracts, books, and one row a season in every ledger that has rows. */
export function checkState(s: LeagueState, where: string): Violation[] {
  const out: Violation[] = [];
  const bad = (code: string, detail: string): void => void out.push({ code, where, detail });
  const unowned = s.stage === "setup" || s.stage === "fantasyDraft";
  const payroll = new Map<string, number>();
  const squadSize = new Map<string, number>();
  const market = new Set(s.standingFreeAgents ?? []);
  if (market.size !== (s.standingFreeAgents ?? []).length) bad("market-duplicate", "a player is listed twice in standingFreeAgents");
  for (const [id, p] of Object.entries(s.players)) {
    if (p.id !== id) bad("player-id", `${id} holds ${p.id}`);
    const c = p.contract;
    // (`standingFreeAgents` is not the market: it is only ever added to and filtered, and keeps signed and retired ids until
    // the next prune. Every reader of the market asks the player himself, `free_agent && !retired`, and so does this.)
    if (p.retired) continue;
    if (!Number.isFinite(p.overall) || !Number.isFinite(p.age)) bad("player-number", id);
    if (p.free_agent) {
      if (!unowned && p.nfl_team !== "FA") bad("free-agent-owner", `${id} is a free agent owned by ${p.nfl_team}`);
      if (c) bad("free-agent-contract", `${id} is a free agent with a contract`);
      continue;
    }
    const club = clubOf(p.nfl_team);
    if (!s.teams[club]) {
      bad("unknown-owner", `${id} belongs to ${p.nfl_team}`);
      continue;
    }
    if (p.nfl_team !== club) squadSize.set(club, (squadSize.get(club) ?? 0) + 1);
    if (!c) {
      if (!unowned) bad("rostered-no-contract", `${id} of ${p.nfl_team}`);
      continue;
    }
    payroll.set(club, (payroll.get(club) ?? 0) + (c.cap_hit_by_year[0] ?? 0));
    if (c.team_id !== club) bad("contract-team", `${id}: contract names ${c.team_id}, owner is ${p.nfl_team}`);
    if (c.years_remaining < 1 || c.cap_hit_by_year.length !== c.years_remaining)
      bad("contract-years", `${id}: ${c.years_remaining} years left, ${c.cap_hit_by_year.length} hits`);
    if (c.cap_hit_by_year.some((h) => !Number.isFinite(h) || h < 0)) bad("contract-hit", `${id}: ${c.cap_hit_by_year.join("/")}`);
    if (!Number.isFinite(c.guaranteed) || c.guaranteed < 0) bad("contract-guarantee", `${id}: ${c.guaranteed}`);
    if (!!c.salary_by_year !== !!c.guaranteed_by_year) bad("contract-split", `${id}: half a split`);
    if (c.salary_by_year && c.guaranteed_by_year) {
      if (!bonusLeft(c).split) bad("contract-split", `${id}: ${c.salary_by_year.join("/")} + ${c.guaranteed_by_year.join("/")} is not ${c.cap_hit_by_year.join("/")}`);
      if (c.guaranteed_by_year.some((x) => x < -0.001)) bad("contract-split", `${id}: negative bonus year`);
    }
  }
  for (const [code, n] of squadSize) if (n > 16) bad("squad-size", `${code} keeps ${n} on its practice squad`);
  for (const [code, t] of Object.entries(s.teams)) {
    if (!Number.isFinite(t.cap.used) || !Number.isFinite(t.cap.total)) bad("cap-number", code);
    if ((t.cap.dead ?? 0) < -0.001 || (t.cap.deadLater ?? []).some((x) => !(x >= -0.001))) bad("dead-negative", `${code}: ${t.cap.dead} then ${t.cap.deadLater?.join("/")}`);
    const relief = sum((s.randomEvents?.capEntries ?? []).filter((e) => e.teamCode === code && e.status === "active" && e.amount > 0).map((e) => e.amount));
    const booked = (payroll.get(code) ?? 0) + (t.cap.dead ?? 0) - relief;
    if (!unowned && Math.abs(booked - t.cap.used) > 0.11) bad("cap-used", `${code}: books say ${booked.toFixed(2)}, cap.used says ${t.cap.used}`);
  }
  for (const [code, chart] of Object.entries(s.depthChart ?? {}))
    for (const [pos, ids] of Object.entries((chart ?? {}) as Record<string, string[]>))
      if (new Set(ids).size !== ids.length) bad("depth-duplicate", `${code} ${pos}`);
  const once = (code: string, keys: string[]): void => {
    const seen = new Set<string>();
    for (const k of keys) {
      if (seen.has(k)) bad(code, k);
      seen.add(k);
    }
  };
  once("history-duplicate", s.history.map((h) => `${h.gmId}|${h.season}`));
  once("team-season-duplicate", (s.teamSeasons ?? []).map((r) => `${r.team}|${r.season}`));
  once("award-duplicate", (s.awards ?? []).map((a) => JSON.stringify(a)));
  once("hall-duplicate", (s.hallOfFame ?? []).map((h) => JSON.stringify((h as unknown as { playerId?: string }).playerId ?? h)));
  return out;
}

export interface Flow {
  released: number;
  demoted: number;
  promoted: number;
  traded: number;
  expired: number;
  retired: number;
  /** $M of unpaid guarantee on the deals of players who retired: voided, not charged */
  retiredOwed: number;
  deleted: number;
  signed: number;
  rewritten: number;
  /** $M of dead money booked, this year and later */
  charged: number;
  /** $M of unpaid guarantee a rewritten contract no longer carries, with nothing charged for it */
  guaranteeErased: number;
  erasedBy: string[];
  /** players a club cut and signed back inside one step */
  recut: string[];
  /** $M a CPU club spent at the rollover on men it signed and cut again within that one step (no snapshot has the deal) */
  churn: number;
}
export const emptyFlow = (): Flow => ({ released: 0, demoted: 0, promoted: 0, traded: 0, expired: 0, retired: 0, retiredOwed: 0, deleted: 0, signed: 0, rewritten: 0, charged: 0, guaranteeErased: 0, erasedBy: [], recut: [], churn: 0 });

/**
 * One step of the league, before and after: every dollar of dead money has a contract it came from, and every contract
 * that ended early has its dollars. `otherDead` is dead money the caller knows the step booked for something else (a
 * Hooded Figure payment), $M by team.
 */
export function checkStep(before: Books, s: LeagueState, where: string, flow: Flow, otherDead: Record<string, number> = {}): Violation[] {
  const out: Violation[] = [];
  const bad = (code: string, detail: string): void => void out.push({ code, where, detail });
  const after = readBooks(s);
  const aged = after.season !== before.season;
  if (after.season - before.season > 1) bad("season-jump", `${before.season} to ${after.season}`);
  // the league year turns where the season is scored: its history rows appear, once
  const yearTurned = !aged && after.historyRows > 0 && before.historyRows === 0;
  const owed = new Map<string, number>();
  const count = new Map<string, number>();
  const left = new Map<string, string[]>();
  const charge = (team: string, amount: number, who = ""): void => {
    left.set(team, [...(left.get(team) ?? []), `${who} ${amount.toFixed(2)}`]);
    owed.set(team, (owed.get(team) ?? 0) + amount);
    count.set(team, (count.get(team) ?? 0) + 1);
  };
  const erased = (amount: number, what: string): void => {
    flow.guaranteeErased = r1(flow.guaranteeErased + amount);
    flow.erasedBy.push(`${where}: ${what}`);
  };
  for (const [id, a] of before.players) {
    const b = after.players.get(id);
    if (a.retired) {
      if (b && !b.retired) bad("unretired", id);
      continue;
    }
    const onTeam = !a.fa && before.teams.has(clubOf(a.owner));
    const c = a.contract;
    if (!b) {
      flow.deleted++;
      // only a player invented to fill a spot may vanish, and never one who was owed anything. (A 0-rated `emg_` stand-in
      // goes the moment a real man can be signed, whatever was done to his deal.)
      if (id.startsWith("emg_")) continue;
      if (!id.startsWith("p_depth_")) bad("player-vanished", `${id} (${a.owner})`);
      else if (onTeam && c && owedOnDemotion(c) > 0.05) bad("deleted-owing", `${id} of ${a.owner} was owed ${owedOnRelease(c).toFixed(1)}`);
      continue;
    }
    if (id.startsWith("emg_")) continue; // the id is used again for the next stand-in at his position
    if (!b.retired && b.age !== a.age + (aged ? 1 : 0)) bad("age", `${id}: ${a.age} to ${b.age} (${aged ? "rollover" : "no rollover"})`);
    if (b.yearsPro !== a.yearsPro && !(yearTurned && b.yearsPro === a.yearsPro + 1)) bad("years-pro", `${id}: ${a.yearsPro} to ${b.yearsPro}`);
    if (b.retired) {
      flow.retired++;
      if (onTeam && c) flow.retiredOwed = r1(flow.retiredOwed + owedOnDemotion(c));
      continue;
    }
    if (!onTeam) {
      if (!b.fa) flow.signed++;
      continue;
    }
    if (!c) continue;
    const from = clubOf(a.owner);
    if (yearTurned) {
      if (b.fa) {
        flow.expired++;
        if (c.years_remaining !== 1) bad("expired-early", `${id} had ${c.years_remaining} years left`);
        if (c.franchise_tag_price) bad("tag-lost", `${id} of ${a.owner} carried a franchise tag (season ${c.franchise_tag_season}, year turned ${before.season}) and is a free agent`);
        continue;
      }
      if (b.owner !== a.owner) bad("owner-at-year-turn", `${id}: ${a.owner} to ${b.owner}`);
      const now = b.contract!;
      if (c.franchise_tag_season === before.season && c.franchise_tag_price && c.years_remaining === 1) {
        if (now.years_remaining !== 1 || Math.abs((now.cap_hit_by_year[0] ?? 0) - c.franchise_tag_price) > 0.001) bad("tag-price", `${id}: ${now.cap_hit_by_year[0]} for a tag at ${c.franchise_tag_price}`);
        continue;
      }
      if (now.years_remaining !== c.years_remaining - 1) {
        // a CPU club extends, tags and takes up options in this same step; nobody else's deal may be rewritten here
        flow.rewritten++;
        if (s.teams[from]?.controlledBy.kind !== "ai") bad("human-deal-rewritten", `${id} of ${from}: ${c.years_remaining} years became ${now.years_remaining}`);
        continue;
      }
      const ticked = c.cap_hit_by_year.slice(1);
      if (ticked.some((h, i) => Math.abs(h - (now.cap_hit_by_year[i] ?? -1)) > 0.001)) bad("year-tick", `${id}: ${c.cap_hit_by_year.join("/")} became ${now.cap_hit_by_year.join("/")}`);
      const paid = Math.max(0, r1(c.guaranteed - (c.cap_hit_by_year[0] ?? 0)));
      if (Math.abs(paid - now.guaranteed) > 0.051) bad("guarantee-tick", `${id}: ${c.guaranteed} less ${c.cap_hit_by_year[0]} is ${paid}, not ${now.guaranteed}`);
      continue;
    }
    const n = b.contract;
    const sameDeal = !!n && n.years_remaining === c.years_remaining && n.guaranteed === c.guaranteed && n.cap_hit_by_year.every((h, i) => h === c.cap_hit_by_year[i]);
    const to = clubOf(b.owner);
    if (!b.fa && to === from) {
      if (a.owner === from && b.owner !== from) {
        flow.demoted++;
        charge(from, owedOnDemotion(c), `${id} ${a.owner}>${b.owner}`);
      } else if (a.owner !== from && b.owner === from) {
        flow.promoted++;
        if (owedOnDemotion(c) > 0.05) erased(owedOnDemotion(c), `promoting ${id} dropped a squad deal still owing ${owedOnDemotion(c).toFixed(1)}`);
      } else if (n && !sameDeal && !n.franchise_tag_price) {
        const restructured = n.years_remaining === c.years_remaining && n.restructured_season === after.season && c.restructured_season !== after.season;
        if (restructured) {
          if (Math.abs(sum(n.cap_hit_by_year) - sum(c.cap_hit_by_year)) > 0.051) bad("restructure-total", `${id}: ${sum(c.cap_hit_by_year).toFixed(2)} to ${sum(n.cap_hit_by_year).toFixed(2)}`);
        } else if (Math.abs((n.cap_hit_by_year[0] ?? 0) - (c.cap_hit_by_year[0] ?? 0)) > 0.001) {
          // this year's pay changed: only a new signing does that. The one step cut him, charged for it, and signed him again
          flow.recut.push(`${where}: ${from} let ${id} go at ${c.cap_hit_by_year[0]} and signed him back at ${n.cap_hit_by_year[0]}`);
          charge(from, owedOnRelease(c), `${id} ${a.owner}>${b.owner}`);
        } else {
          // an extension or an option keeps this year and rewrites what follows
          flow.rewritten++;
          if (c.guaranteed - (c.cap_hit_by_year[0] ?? 0) > 0.05 && n.guaranteed < c.guaranteed - 0.05) erased(c.guaranteed - n.guaranteed, `extending ${id} took his unpaid guarantee from ${c.guaranteed} to ${n.guaranteed}`);
        }
      }
      continue;
    }
    if (!b.fa && sameDeal) {
      flow.traded++; // the deal went with him, and so did what it owes
      continue;
    }
    flow.released++;
    charge(from, owedOnRelease(c), `${id} ${a.owner}>${b.owner}`);
  }
  for (const [code, was] of before.teams) {
    const now = after.teams.get(code);
    if (!now) {
      if (before.stage !== "setup") bad("team-vanished", code);
      continue;
    }
    if (yearTurned) {
      const expected = (was.later[0] ?? 0) + (before.heldCosts.get(code) ?? 0) + (otherDead[code] ?? 0);
      if (Math.abs(now.dead - expected) > 0.051) bad("dead-at-year-turn", `${code}: ${was.dead} then ${was.later.join("/") || "nothing"} became ${now.dead} (expected ${expected.toFixed(1)})`);
      if (now.later.length !== Math.max(0, was.later.length - 1) || now.later.some((x, i) => Math.abs(x - was.later[i + 1]!) > 0.001)) bad("dead-later-shift", `${code}: ${was.later.join("/")} became ${now.later.join("/")}`);
      continue;
    }
    const moved = now.dead + sum(now.later) - was.dead - sum(was.later);
    const want = (owed.get(code) ?? 0) + (otherDead[code] ?? 0);
    flow.charged = r1(flow.charged + moved);
    if (aged && moved - want > 0.05 && s.teams[code]!.controlledBy.kind === "ai") {
      flow.churn = r1(flow.churn + moved - want);
      continue;
    }
    if (Math.abs(moved - want) > 0.051 + 0.11 * (count.get(code) ?? 0)) bad("dead-conservation", `${code}: contracts that ended owed ${want.toFixed(2)}, dead money moved ${moved.toFixed(2)}: ${(left.get(code) ?? []).join(", ")}`);
  }
  return out;
}

/** Legal to play: at most 53 men not on injured reserve, every lineup position covered, under the cap. */
export function checkRosters(s: LeagueState, lineup: Record<string, number>, where: string): Violation[] {
  const out: Violation[] = [];
  const human = new Set(s.gms.filter((g) => g.isHuman).map((g) => g.teamCode));
  for (const [code, t] of Object.entries(s.teams)) {
    const who = human.has(code) ? "human" : "cpu";
    const roster = Object.values(s.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent);
    // four weeks or more is injured reserve during the season: off the 53, and off the lineup minimums
    const active = roster.filter((p) => s.stage === "offseasonDepthChart" || (p.injury_status?.weeks_out_est?.[0] ?? 0) < 4);
    if (active.length > 53) out.push({ code: `roster-size-${who}`, where, detail: `${code} has ${active.length} active` });
    for (const [pos, need] of Object.entries(lineup)) {
      const men = active.filter((p) => p.position === pos);
      if (men.length < need) out.push({ code: roster.filter((p) => p.position === pos).length >= need ? `position-hurt-${who}` : `position-${who}`, where, detail: `${code} has ${men.length} of ${need} ${pos}` });
      if (men.some((p) => p.overall === 0)) out.push({ code: `placeholder-${who}`, where, detail: `${code} carries an invented 0-rated ${pos}` });
    }
    if (t.cap.used > t.cap.total + 0.051) out.push({ code: `over-cap-${who}`, where, detail: `${code} is ${(t.cap.used - t.cap.total).toFixed(1)} over ${t.cap.total} (${t.cap.dead} dead)` });
  }
  return out;
}

/** Development, once a league year: a rating moves in camp or at the rollover, never both, and nowhere else. */
export class DevelopmentLedger {
  private moved = new Map<string, string>();
  note(before: Books, s: LeagueState, where: string, exempt = false): Violation[] {
    const out: Violation[] = [];
    const rolled = s.season !== before.season;
    const camp = before.stage === "trainingCamp" || s.stage === "trainingCamp" || s.stage === "trainingCampResults";
    if (!exempt)
      for (const [id, a] of before.players) {
        const p = s.players[id];
        if (!p || p.retired || p.overall === a.overall) continue;
        if (!rolled && !camp) out.push({ code: "development-outside-camp", where, detail: `${id}: ${a.overall} to ${p.overall}` });
        const first = this.moved.get(id);
        if (first) out.push({ code: "development-twice", where, detail: `${id} moved at ${first} and again here` });
        this.moved.set(id, where);
      }
    if (rolled) this.moved.clear();
    return out;
  }
}
