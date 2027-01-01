import { minSalaryM } from "./capEconomy.ts";
import type { LeagueState, Player } from "@/domain";
import { onInjuredReserve } from "./injuries";
import { capUsedOf, releasePenalty, releaseToMarket } from "./seed";
import { chargeRelease, releaseCharge } from "./releaseCost.ts";
import { checkToPracticeSquad, toPracticeSquad } from "./practiceSquad.ts";
import { recordDeparture } from "./departures.ts";
export { recordDeparture, recentReleasesOf } from "./departures.ts";
import { POSITIONS } from "@/domain";
import { ROSTER_TEMPLATE, ROSTER_SIZE } from "@/sim/roster-template";

/**
 * Putting the rules back after free agency.
 *
 * Bidding deliberately ignores the cap, the roster maximum and the positional
 * minimums, so a team can win a player it cannot yet fit. This is where that
 * comes due: nobody advances until they are under the cap, at or below the
 * roster limit, and legal at every position, all three at once.
 *
 * The "all three at once" matters. Fixing the cap by cutting people can break
 * a positional minimum, and filling a position can break the cap — so a
 * screen that reported them one at a time would send a GM round in circles.
 * `reconciliationIssues` returns every violation together.
 */

export interface ReconciliationIssue {
  kind: "cap" | "roster" | "position";
  message: string;
}

/** Players who count against a team's roster and cap. */
export function rosterOf(s: LeagueState, teamCode: string): Player[] {
  return Object.values(s.players).filter(
    (p) => p.nfl_team === teamCode && !p.retired && !p.free_agent,
  );
}

/**
 * What the books hold against the cap: THE authoritative cap figure for legality, signing room and every plan that
 * decides how much to cut. Every roster and practice-squad contract plus this year's dead money, less any event relief.
 * It is `capUsedOf` (the same sum `cap.used` keeps), so a staff plan, a CPU trim, the reconciliation gate and the
 * screens agree on one number; a team whose contracts fit but whose contracts and dead money do not is over the cap.
 * Next year's equivalent is `nextYearCommitments` (it adds `deadLater[0]`); later years add `deadBySeason`.
 */
export function capBooked(s: LeagueState, teamCode: string): number {
  return capUsedOf(s, teamCode);
}

/**
 * The contracts alone this year (roster and practice squad), without dead money: what the screens show as "used" before
 * adding the dead line. Legality is `capBooked`, not this.
 */
export function capUsed(s: LeagueState, teamCode: string): number {
  return Math.round((capBooked(s, teamCode) - (s.teams[teamCode]?.cap.dead ?? 0)) * 10) / 10;
}

/** The minimum this game needs at each position to field a legal lineup. */
export function positionalMinimums(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of ROSTER_TEMPLATE) {
    // starters plus one is the honest floor: enough to field the unit and
    // survive a single injury without the simulation inventing somebody
    out[row.pos] = row.starters > 0 ? row.starters : 0;
  }
  return out;
}

/** Everything wrong with this roster right now, together. */
export function reconciliationIssues(s: LeagueState, teamCode: string): ReconciliationIssue[] {
  const issues: ReconciliationIssue[] = [];
  const everyone = rosterOf(s, teamCode);
  // the cap counts everyone; the roster limit and the minimums don't count IR
  const roster = everyone.filter((p) => !onInjuredReserve(p, s.stage));
  const team = s.teams[teamCode];

  if (team) {
    const used = capBooked(s, teamCode);
    if (used > team.cap.total + 1e-6) {
      const dead = team.cap.dead ?? 0;
      issues.push({
        kind: "cap",
        message: `$${(used - team.cap.total).toFixed(1)}M over the salary cap${dead > 0 ? ` (counting $${dead.toFixed(1)}M of dead money)` : ""}.`,
      });
    }
  }

  if (roster.length > ROSTER_SIZE) {
    issues.push({
      kind: "roster",
      message: `${roster.length} players — ${roster.length - ROSTER_SIZE} over the limit of ${ROSTER_SIZE}.`,
    });
  }

  const mins = positionalMinimums();
  for (const pos of POSITIONS) {
    const need = mins[pos] ?? 0;
    if (need === 0) continue;
    const have = roster.filter((p) => p.position === pos).length;
    if (have < need) {
      issues.push({
        kind: "position",
        message: `${pos}: ${have} of the ${need} needed.`,
      });
    }
  }

  return issues;
}

export function isReconciled(s: LeagueState, teamCode: string): boolean {
  return reconciliationIssues(s, teamCode).length === 0;
}

// `releasePenalty` lives with `releaseToMarket` (seed.ts), so a CPU team's cut is charged by the same rule as a GM's.
export { releasePenalty };

export interface ReleaseCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Whether this player can be let go.
 *
 * Somebody signed in the free agency that just happened is locked for the
 * season. Signing a player and cutting him ten minutes later to clear his own
 * cap hit would make every offer costless, which would empty the market of
 * meaning — an offer has to be a commitment for a bidding war to mean
 * anything.
 */
export function checkRelease(s: LeagueState, teamCode: string, playerId: string): ReleaseCheck {
  const p = s.players[playerId];
  if (!p) return { ok: false, reason: "No such player." };
  if (p.nfl_team !== teamCode) return { ok: false, reason: "He isn't on your roster." };
  // The staff fill any positional hole from the street at the minimum (the summary staff-fix, the checkpoint repair).
  // A GM must not dig that hole on purpose, in single-player or online, at any stage: releasing a star and letting the
  // staff re-sign someone rewrites a contract outside the bidding rounds and the cap rules. A hole that opens by
  // itself (a contract running out, a retirement, a trade) is the staff's to fill; a cut that would open one is not.
  const need = opensHole(s, teamCode, p);
  if (need !== null) {
    return {
      ok: false,
      reason: `Releasing him would leave you below the ${need}-player minimum at ${p.position}, and your staff only fills a gap that opens by itself.`,
    };
  }
  const justSigned = (s.freeAgencyEvent?.signed ?? []).some((x) => x.playerId === playerId);
  if (justSigned) {
    // mid-season free agency runs through here too, where "this off-season" was wrong
    const when = s.stage.startsWith("midseason") ? "in this free agency" : "this off-season";
    return { ok: false, reason: `You signed him ${when} — he's locked for the year.` };
  }
  return { ok: true };
}

/** The positional minimum that losing this active player would break, or null. */
function opensHole(s: LeagueState, teamCode: string, p: Player): number | null {
  const need = positionalMinimums()[p.position] ?? 0;
  if (need === 0 || onInjuredReserve(p, s.stage)) return null;
  const have = rosterOf(s, teamCode).filter((x) => x.position === p.position && !onInjuredReserve(x, s.stage)).length;
  return have - 1 < need ? need : null;
}

/**
 * Whether a GM may send this player to the practice squad: the squad's own rules, plus the one a release has. A squad
 * player fills no position, so demoting the last men at one opened a hole the staff then filled from the street, a star
 * at the minimum. (The CPU's own cut-down calls `toPracticeSquad` directly: it refills by the ordinary rules.)
 */
export function checkDemotion(s: LeagueState, teamCode: string, p: Player): ReleaseCheck {
  const squad = checkToPracticeSquad(s, p);
  if (!squad.ok) return squad.reason === undefined ? { ok: false } : { ok: false, reason: squad.reason };
  const need = opensHole(s, teamCode, p);
  if (need !== null) {
    return {
      ok: false,
      reason: `Sending him down would leave you below the ${need}-player minimum at ${p.position}, and your staff only fills a gap that opens by itself.`,
    };
  }
  return { ok: true };
}

/** A GM's demotion, checked by `checkDemotion`: the one entry both the solo store and the league server use. */
export function demotePlayer(s: LeagueState, teamCode: string, p: Player): ReleaseCheck {
  const check = checkDemotion(s, teamCode, p);
  return check.ok ? toPracticeSquad(s, p) : check;
}

/** Release a player: he goes to the pool and his penalty lands on the cap. */
export function applyRelease(s: LeagueState, teamCode: string, playerId: string): void {
  const p = s.players[playerId];
  const team = s.teams[teamCode];
  if (!p || !team) return;
  const charge = releaseCharge(p);
  const penalty = charge.now;
  recordDeparture(s, teamCode, playerId);
  // onto the open market (a cut used to vanish from it)
  releaseToMarket(s, p);
  // dead money: the cost of the release stays on this year's books
  chargeRelease(team, charge);
  team.cap.used = Math.round((team.cap.used + penalty) * 10) / 10;
}

/**
 * Fill a positional hole nobody in the league can fill.
 *
 * A last resort, and deliberately unattractive: a 0-overall player on a
 * one-year deal at nothing. He exists so the simulation always has eleven
 * bodies to put on the field, not as a way out of managing a roster — a team
 * that fills its secondary this way will be visibly terrible at it.
 */
export function makeEmergencyPlayer(
  s: Pick<LeagueState, "season">,
  teamCode: string,
  position: string,
  index: number,
): Player {
  const id = `emg_${teamCode}_${position}_${s.season}_${index}`;
  return {
    id,
    name: `Replacement ${position} ${index + 1}`,
    position: position as Player["position"],
    age: 24,
    nfl_team: teamCode,
    years_pro: 0,
    overall: 0,
    attributes: {},
    scheme_tags: [],
    dev_age_threshold: 26,
    decline_age_threshold: 30,
    injury_history: [],
    contract: {
      team_id: teamCode,
      years_remaining: 1,
      total_value: 0,
      guaranteed: 0,
      cap_hit_by_year: [0],
      signing_bonus: 0,
    },
    free_agent: false,
    injury_status: null,
    retired: false,
  } as Player;
}


/**
 * Fill every positional hole — from the real market first.
 *
 * This used to go straight to `makeEmergencyPlayer`, on the assumption that
 * by reconciliation "anybody available has been available to everybody".
 * But a CPU team that never bid on a kicker (the Master AI, correctly,
 * values one at almost nothing) or that had just cut its only one was left
 * with a 0-rated "Replacement K" while sixteen real kickers rated 72-78 sat
 * unsigned — and a 0-rated kicker misses everything. So a hole is filled by
 * the best free agent at the position on a one-year minimum deal, the way a
 * real team signs a street free agent, and only a hole nobody real can fill
 * (or that the cap cannot absorb even at the minimum) gets a placeholder.
 */
export function fillPositionalGaps(s: LeagueState, teamCode: string): number {
  const mins = positionalMinimums();
  const team = s.teams[teamCode];
  let made = 0;
  // A placeholder from an earlier reconciliation — or from a save made before
  // the market was tried first — gives way to a real player the moment one
  // can be signed, so a league that was already kicking with a 0-rated
  // "Replacement K" heals itself here rather than carrying him all year.
  for (const ph of rosterOf(s, teamCode).filter((p) => p.id.startsWith("emg_"))) {
    delete s.players[ph.id];
  }
  // one read of the roster, not one per position: this runs for every CPU
  // team on the way out of each market and the deadline, and sixteen scans of
  // the whole league per team were ~0.5s of every one of those transitions
  const counts = new Map<string, number>();
  for (const p of rosterOf(s, teamCode)) {
    if (onInjuredReserve(p, s.stage)) continue; // IR doesn't fill a position
    counts.set(p.position, (counts.get(p.position) ?? 0) + 1);
  }
  for (const pos of POSITIONS) {
    const need = mins[pos] ?? 0;
    if (need === 0) continue;
    let have = counts.get(pos) ?? 0;
    while (have < need) {
      const MIN_SALARY_M = minSalaryM(s);
      const room = team ? team.cap.total - capBooked(s, teamCode) : 0;
      const street =
        room >= MIN_SALARY_M
          ? Object.values(s.players)
              .filter((p) => p.free_agent && !p.retired && p.position === pos && p.nfl_team === "FA")
              .sort((a, b) => b.overall - a.overall)[0]
          : undefined;
      if (street) {
        street.free_agent = false;
        street.nfl_team = teamCode;
        street.contract = {
          team_id: teamCode,
          years_remaining: 1,
          total_value: MIN_SALARY_M,
          guaranteed: 0,
          cap_hit_by_year: [MIN_SALARY_M],
          signing_bonus: 0,
        };
        if (s.standingFreeAgents) s.standingFreeAgents = s.standingFreeAgents.filter((id) => id !== street.id);
      } else {
        const p = makeEmergencyPlayer(s, teamCode, pos, have);
        s.players[p.id] = p;
      }
      have++;
      made++;
    }
  }
  return made;
}

/**
 * Bring a CPU team into compliance.
 *
 * Cheapest-first by cap hit among players it is allowed to move, which is a
 * crude proxy for "least valuable" but an honest one: the expensive players
 * are expensive because they are good. It stops as soon as it is legal rather
 * than optimising, because a CPU team that gutted itself to be maximally
 * under the cap would be worse, not better.
 */
/**
 * Every cut the staff would make to get this team legal, worked out on a
 * copy — the league itself is untouched. Online the button used to cut one,
 * download the whole league, and look again, a minute of waiting on a slow
 * host; this plans the lot so they can go out in one go.
 */
export function planStaffTrim(s: LeagueState, teamCode: string, includeStars = false): Player[] {
  const team = s.teams[teamCode];
  if (!team) return [];
  // copy-on-write: only what a release touches is cloned
  const sim: LeagueState = {
    ...s,
    players: { ...s.players },
    // (deadLater is an array a release appends to in place: copy it too, or the plan would charge the real league)
    teams: { ...s.teams, [teamCode]: { ...team, cap: { ...team.cap, ...(team.cap.deadLater ? { deadLater: [...team.cap.deadLater] } : {}) } } },
    standingFreeAgents: [...(s.standingFreeAgents ?? [])],
  };
  const cuts: Player[] = [];
  for (let i = 0; i < 25; i++) {
    const issues = reconciliationIssues(sim, teamCode);
    const overCap = issues.some((x) => x.kind === "cap");
    const overSize = issues.some((x) => x.kind === "roster");
    if (!overCap && !overSize) break;
    const cut = nextReconcileCut(sim, teamCode, overCap, overSize, includeStars);
    if (!cut) break;
    cuts.push(s.players[cut.id]!);
    sim.players[cut.id] = { ...cut };
    applyRelease(sim, teamCode, cut.id);
  }
  return cuts;
}

/** Rating from which a person's player is never released without being asked. */
export const STAR_OVERALL = 80;
/** Whether releasing him takes his GM's say-so: no staff, fill or repair does it for them. CPU clubs decide for themselves. */
export function needsConsent(s: LeagueState, teamCode: string, p: Player): boolean {
  const team = s.teams[teamCode];
  return !!team && team.controlledBy.kind !== "ai" && p.overall >= STAR_OVERALL;
}

/**
 * Who a team over the limit should let go next: surplus bodies first, then
 * the lowest rating when crowded; the dearest non-starter when broke. The
 * CPU teams trim with it, and so does a GM's "Let my staff trim" button.
 */
export function nextReconcileCut(
  s: LeagueState,
  teamCode: string,
  overCap: boolean,
  overSize: boolean,
  /** only for a plan put to the GM: nothing carries out a star's release without his say-so */
  includeStars = false,
): Player | null {
  // never the last man a positional minimum depends on: the cheapest
  // player on a roster is usually the kicker or the punter, and cutting
  // the only one just opened a hole this same loop then had to fill
  const mins = positionalMinimums();
  const roster = rosterOf(s, teamCode);
  const countAt = (pos: string) => roster.filter((x) => x.position === pos).length;
  const cuttable = roster
    .filter((p) => checkRelease(s, teamCode, p.id).ok && p.overall > 0)
    .filter((p) => includeStars || !needsConsent(s, teamCode, p))
    .filter((p) => countAt(p.position) > (mins[p.position] ?? 0));
  const capHit = (p: Player) => p.contract?.cap_hit_by_year[0] ?? 0;
  // what he's worth keeping: his rating, plus half of any room a young
  // player still has to grow — the trim used to cut rookies signed that
  // same week for a 29-year-old one point better — plus a point for each
  // $1M of dead money letting him go would leave behind, capped at three so
  // a scrub on a big deal never outranks a clearly better player
  const keepValue = (p: Player) =>
    p.overall +
    (p.age <= 25 ? Math.max(0, (p.potential ?? p.overall) - p.overall) * 0.5 : 0) +
    Math.min(3, releasePenalty(p));
  // Where each player stands at his position: a starter is inside the
  // template's starter count by rating; the surplus body past its full count
  // (a second kicker, a seventh corner) is the one least worth keeping — by
  // rating alone it was always the newest rookie, cut the week he signed with
  // his bonus left on the cap, ahead of a 30-year-old on a minimum deal.
  const rankAt = new Map<string, number>();
  const keepRankAt = new Map<string, number>();
  for (const pos of new Set(roster.map((p) => p.position))) {
    const at = roster.filter((p) => p.position === pos);
    [...at].sort((a, b) => b.overall - a.overall).forEach((p, i) => rankAt.set(p.id, i));
    [...at].sort((a, b) => keepValue(b) - keepValue(a)).forEach((p, i) => keepRankAt.set(p.id, i));
  }
  const slot = (pos: string) => ROSTER_TEMPLATE.find((r) => r.pos === pos);
  const surplus = (p: Player) => (keepRankAt.get(p.id) ?? 0) >= (slot(p.position)?.count ?? 0);
  const starter = (p: Player) => (rankAt.get(p.id) ?? 0) < (slot(p.position)?.starters ?? 0);
  // Crowded: the least useful body — surplus positions first (a team
  // that upgraded its kicker used to keep both and cut its cheapest
  // linebacker), then the lowest rating. Broke: the dearest player who
  // isn't starting — it used to be the dearest player, full stop, which
  // is how a CPU team over the cap cut its quarterback.
  // Broke, only a cut that opens real room is a cut worth making, the rule the roster fill's own cap pass has
  // (`trimToLegalRoster`): a guaranteed deal can cost as much to end as to keep, and going for the dearest hit
  // regardless released 32 men for $0.3M of room. Small change (minimum deals) counts only when it can add up to the
  // shortfall. A starter goes only when the bench cannot cover it. When nothing left can help, the staff stop.
  const opens = (p: Player) => capHit(p) - releasePenalty(p);
  const worthwhile = cuttable.filter((p) => opens(p) > minSalaryM(s));
  const scraps = cuttable.filter((p) => opens(p) > 0.05);
  const short = capBooked(s, teamCode) - (s.teams[teamCode]?.cap.total ?? 0);
  const addsUp = (pool: Player[]) => pool.reduce((n, p) => n + opens(p), 0) >= short;
  const bench = scraps.filter((p) => !starter(p));
  const mostRoom = (pool: Player[]) => [...pool].sort((a, b) => opens(b) - opens(a))[0];
  const victim = overCap && !overSize
    ? (mostRoom(worthwhile.filter((p) => !starter(p))) ??
      (addsUp(bench) ? mostRoom(bench) : undefined) ??
      mostRoom(worthwhile) ??
      (addsUp(scraps) ? mostRoom(scraps) : undefined))
    : [...cuttable].sort(
        (a, b) =>
          Number(surplus(b)) - Number(surplus(a)) || keepValue(a) - keepValue(b) || capHit(a) - capHit(b),
      )[0];
  return victim ?? null;
}

export function reconcileCpuTeam(s: LeagueState, teamCode: string): void {
  let guard = 0;
  while (guard++ < 120) {
    const issues = reconciliationIssues(s, teamCode);
    if (issues.length === 0) return;

    const overCap = issues.some((i) => i.kind === "cap");
    const overSize = issues.some((i) => i.kind === "roster");

    if (overCap || overSize) {
      const victim = nextReconcileCut(s, teamCode, overCap, overSize);
      if (!victim) break;
      applyRelease(s, teamCode, victim.id);
      continue;
    }

    // only positional holes left, which cutting cannot fix
    if (fillPositionalGaps(s, teamCode) === 0) break;
  }
  // whatever is left, the simulation still needs bodies
  fillPositionalGaps(s, teamCode);
}
