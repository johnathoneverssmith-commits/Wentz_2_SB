import { clearSkips, isSkipping } from "./skips.ts";
import type { LeagueState, TradeAsset } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { cpuToCpuOffer, generateAiTradeOffers } from "./aiTrades";
import { tradeAccepts } from "./tradeModel.ts";

import { applyTrade } from "./rules";
import { seasonShape } from "./leagueFormat";
import { pickKey, pickLabel } from "./draftPicks";
import { TEAMS_BY_CODE } from "@/data/teams";

/**
 * The trade deadline, as three rounds of turns rather than an open market.
 *
 * A live deadline does not work in a league played asynchronously: every team
 * negotiating at once means a player can be promised twice, and the answer to
 * "is he still available" depends on whose browser you ask. So the deadline
 * becomes what the fantasy draft already is — an order, a turn, and exactly
 * one thing happening at a time.
 *
 * The serialization is the whole design. One unresolved negotiation, ever.
 * Every proposal is built from the rosters as they stand at that moment, so
 * an asset traded in round one is simply not on the board in round two, and
 * no screen has to explain why the thing it is showing cannot be had.
 *
 * Three constraints run through all of it:
 *
 *   - the order is computed once, from the standings after week 9, and never
 *     recomputed. Worst team first. A team that improves itself by trading
 *     does not thereby lose its place in line;
 *   - one modification per negotiation. A counter to a counter is how a
 *     deadline becomes a chat client;
 *   - nothing is validated against the cap, the roster limit, or positional
 *     minimums. Those are deliberately allowed to break here and reconciled
 *     afterwards, because a deadline where the last legal move is blocked by
 *     arithmetic is a deadline nobody uses.
 */

export const TRADE_DEADLINE_ROUNDS = 3;

/**
 * One turn, as it crosses the wire.
 *
 * Assets travel as id strings (a draft pick is `pick:<year>-<round>-<team>`)
 * rather than as resolved objects, so the server looks every one of them up
 * in its own saved state. A client that sent whole assets could describe a
 * pick it no longer owns.
 *
 * A counter always states the package in the original orientation —
 * `proposerGives` is what the team that opened the negotiation sends,
 * whichever side is countering.
 */
export type DeadlineMove =
  | { kind: "propose"; toTeam: string; give: string[]; get: string[]; turn?: string }
  | { kind: "skip"; turn?: string }
  | { kind: "accept"; turn?: string }
  | { kind: "deny"; turn?: string }
  | { kind: "modify"; proposerGives: string[]; proposerGets: string[]; turn?: string };

export interface DeadlineOffer {
  id: string;
  fromTeam: string;
  toTeam: string;
  fromAssets: TradeAsset[];
  toAssets: TradeAsset[];
  /**
   * Whose decision the negotiation is waiting on.
   *
   * "recipient" is the opening offer. "proposer" is the state after the
   * recipient countered — the original proposer now accepts or denies, and
   * that is the end of it either way.
   */
  awaiting: "recipient" | "proposer";
  modified: boolean;
  round: number;
}

export interface ResolvedOffer extends DeadlineOffer {
  outcome: "accepted" | "denied";
  /** Set when both sides said yes and the league vote stopped it. */
  blocked?: string;
}

export interface TradeDeadlineState {
  /** 32 team codes, worst-ranked first, fixed for the whole event. */
  order: string[];
  round: number;
  /** Index into `order` — whose proposing turn it is. */
  index: number;
  /** The one live negotiation, or null when the turn is still to be used. */
  active: DeadlineOffer | null;
  /** Every negotiation that finished, in the order they finished. */
  resolved: ResolvedOffer[];
  /** Per-team saved drafts, so a disconnected GM comes back to their work. */
  drafts: Record<string, { toTeam: string; fromAssets: TradeAsset[]; toAssets: TradeAsset[] }>;
  done: boolean;
}

/**
 * Worst first, by the standings as they stood after week 9.
 *
 * Read off the saved games rather than off `team.wins`, which the block's
 * `recomputeStandings` already wrote — same numbers, but this way the order
 * cannot be perturbed by anything that happens during the deadline itself.
 */
export function deadlineOrder(s: LeagueState): string[] {
  const rows = Object.keys(s.teams).map((code) => {
    let wins = 0;
    let losses = 0;
    let diff = 0;
    for (const g of s.games) {
      if (g.phase !== "REG" || !g.played) continue;
      const home = g.homeTeam === code;
      if (!home && g.awayTeam !== code) continue;
      const us = home ? g.homeScore : g.awayScore;
      const them = home ? g.awayScore : g.homeScore;
      if (us > them) wins++;
      else if (them > us) losses++;
      diff += us - them;
    }
    const played = wins + losses;
    return { code, pct: played ? wins / played : 0, diff };
  });
  // worst record first; point differential breaks it, then the code, so the
  // order is identical on every machine that computes it
  rows.sort((a, b) => a.pct - b.pct || a.diff - b.diff || a.code.localeCompare(b.code));
  return rows.map((r) => r.code);
}

export function beginTradeDeadline(s: LeagueState): void {
  if (s.tradeDeadline) return;
  // like free agency's skip, this one is for this deadline only
  clearSkips(s, "tradeDeadline");
  s.tradeDeadline = {
    order: deadlineOrder(s),
    round: 1,
    index: 0,
    active: null,
    resolved: [],
    drafts: {},
    done: false,
  };
}

/** The team whose proposing turn it is, or null once the event is over. */
export function onTheClock(s: LeagueState): string | null {
  const d = s.tradeDeadline;
  if (!d || d.done) return null;
  return d.order[d.index] ?? null;
}

/**
 * Names the point a deadline move was made at: the round, the seat on the clock, and the open negotiation with whose
 * answer it awaits. A repeat of an answered move names a point that has passed and is refused instead of replayed.
 */
export function deadlineTurnToken(s: LeagueState): string {
  const d = s.tradeDeadline;
  if (!d) return "";
  const a = d.active;
  return `td${s.season}.${d.round}.${d.index}.${a ? `${a.id}.${a.awaiting}.${a.modified ? 1 : 0}` : "-"}`;
}

/** Whether a human has something to do right now, and what. */
export function pendingFor(
  s: LeagueState,
  teamCode: string,
): "propose" | "respond" | "final" | null {
  const d = s.tradeDeadline;
  if (!d || d.done) return null;
  if (d.active) {
    if (d.active.awaiting === "recipient" && d.active.toTeam === teamCode) return "respond";
    if (d.active.awaiting === "proposer" && d.active.fromTeam === teamCode) return "final";
    return null;
  }
  return onTheClock(s) === teamCode ? "propose" : null;
}

function isHuman(s: LeagueState, teamCode: string): boolean {
  return s.gms.some((g) => g.isHuman && g.teamCode === teamCode);
}

/**
 * Move to the next proposing turn, ending the event after round three.
 *
 * Only ever called with no live negotiation: the rule that there is exactly
 * one at a time is enforced by there being exactly one place that advances
 * the clock.
 */
function nextTurn(s: LeagueState): void {
  const d = s.tradeDeadline!;
  d.active = null;
  d.index++;
  if (d.index < d.order.length) return;
  d.index = 0;
  d.round++;
  if (d.round > TRADE_DEADLINE_ROUNDS) d.done = true;
}

/** Submit the turn's one proposal. */
export function proposeAtDeadline(
  s: LeagueState,
  fromTeam: string,
  toTeam: string,
  fromAssets: TradeAsset[],
  toAssets: TradeAsset[],
): { ok: boolean; reason?: string } {
  const d = s.tradeDeadline;
  if (!d || d.done) return { ok: false, reason: "The deadline has passed." };
  // whose turn first: a team that isn't on the clock was told to finish a
  // negotiation that wasn't theirs
  if (onTheClock(s) !== fromTeam) return { ok: false, reason: "It isn't your turn." };
  if (d.active) return { ok: false, reason: "Finish the open negotiation first." };
  if (toTeam === fromTeam) return { ok: false, reason: "You can't trade with yourself." };
  if (fromAssets.length === 0 && toAssets.length === 0) {
    return { ok: false, reason: "An offer has to contain something." };
  }
  const check = assetsStillOwned(s, fromTeam, fromAssets) && assetsStillOwned(s, toTeam, toAssets);
  if (!check) return { ok: false, reason: "Something in that offer has already moved." };

  d.active = {
    id: `td_${s.season}_${d.round}_${d.index}`,
    fromTeam,
    toTeam,
    fromAssets,
    toAssets,
    awaiting: "recipient",
    modified: false,
    round: d.round,
  };
  delete d.drafts[fromTeam];
  return { ok: true };
}

/** Give the turn up, irreversibly. */
export function skipTurn(s: LeagueState, teamCode: string): { ok: boolean; reason?: string } {
  const d = s.tradeDeadline;
  if (!d || d.done) return { ok: false, reason: "The deadline has passed." };
  if (onTheClock(s) !== teamCode) return { ok: false, reason: "It isn't your turn." };
  if (d.active) return { ok: false, reason: "Finish the open negotiation first." };
  delete d.drafts[teamCode];
  nextTurn(s);
  return { ok: true };
}

/**
 * Everything in the package still belongs to the side offering it.
 *
 * The deadline runs on saved rosters that change under it, so this is the
 * check that stops a stale screen from trading a player who left two turns
 * ago — which would otherwise silently move somebody else's player.
 */
function assetsStillOwned(s: LeagueState, teamCode: string, assets: TradeAsset[]): boolean {
  return assets.every((a) => {
    if (a.kind === "player") {
      const p = s.players[a.playerId ?? ""];
      return !!p && p.nfl_team === teamCode && !p.retired && !p.free_agent;
    }
    if (!a.pick) return false;
    const key = `${a.pick.year}-${a.pick.round}-${a.pick.originalTeam}`;
    const held = s.draftPicks?.[key];
    return !!held && held.ownedBy === teamCode;
  });
}

/** Accept, deny, or counter once. */
/**
 * The league vote on a deal between two GMs: one involving a 90-plus player
 * that the league's value chart reads as a fleecing either way is blocked.
 *
 * It guarded ordinary trades only. At the deadline two GMs could move a
 * 97-rated tackle for a seventh-round pick and it went straight through —
 * the exact collusion the vote exists to stop, in the one window where the
 * pressure to make a deal is highest.
 */
export function leagueVoteBlock(
  s: LeagueState,
  fromTeam: string,
  toTeam: string,
  fromAssets: TradeAsset[],
  toAssets: TradeAsset[],
): string | null {
  const bothHuman = [fromTeam, toTeam].every((c) => isHuman(s, c));
  if (!bothHuman) return null;
  const involves90 = [...fromAssets, ...toAssets].some(
    (a) => a.kind === "player" && (s.players[a.playerId ?? ""]?.overall ?? 0) >= 90,
  );
  if (!involves90) return null;
  const read = new MockSimulationService().evaluateTrade(s, fromTeam, toTeam, fromAssets, toAssets);
  return read.acceptLikelihood >= 0.82 || read.acceptLikelihood <= 0.18
    ? "The league blocked it: a trade this one-sided, with a 90-plus player in it, reads as collusion."
    : null;
}

export function respondAtDeadline(
  s: LeagueState,
  teamCode: string,
  response:
    | { kind: "accept" }
    | { kind: "deny" }
    | { kind: "modify"; fromAssets: TradeAsset[]; toAssets: TradeAsset[] },
): { ok: boolean; reason?: string; blocked?: string } {
  const d = s.tradeDeadline;
  const offer = d?.active;
  if (!d || !offer) return { ok: false, reason: "There's nothing to respond to." };

  const mine =
    offer.awaiting === "recipient" ? offer.toTeam === teamCode : offer.fromTeam === teamCode;
  if (!mine) return { ok: false, reason: "That negotiation isn't yours." };

  if (response.kind === "modify") {
    if (offer.awaiting !== "recipient" || offer.modified) {
      // one counter, and then a yes or a no. A counter to a counter is how a
      // deadline turns into a conversation with no end state.
      return { ok: false, reason: "This offer has already been countered once." };
    }
    offer.fromAssets = response.fromAssets;
    offer.toAssets = response.toAssets;
    offer.modified = true;
    offer.awaiting = "proposer";
    return { ok: true };
  }

  if (response.kind === "accept") {
    if (
      !assetsStillOwned(s, offer.fromTeam, offer.fromAssets) ||
      !assetsStillOwned(s, offer.toTeam, offer.toAssets)
    ) {
      // it cannot happen while one negotiation runs at a time, but accepting
      // a trade of somebody else's player is bad enough to be worth refusing
      // rather than trusting the invariant
      finish(s, "denied");
      return { ok: false, reason: "Something in that offer had already moved." };
    }
    const blocked = leagueVoteBlock(s, offer.fromTeam, offer.toTeam, offer.fromAssets, offer.toAssets);
    if (blocked) {
      // the negotiation is over either way; it just ends without a deal
      finish(s, "denied", blocked);
      return { ok: true, blocked };
    }
    // deliberately no cap, roster-size or positional check: the deadline is
    // allowed to break all three, and reconciliation cleans up afterwards
    applyTrade(s, {
      id: offer.id,
      fromTeam: offer.fromTeam,
      toTeam: offer.toTeam,
      fromAssets: offer.fromAssets,
      toAssets: offer.toAssets,
      aiValueDelta: 0,
      aiAcceptLikelihood: 0,
      status: "accepted",
    });
    finish(s, "accepted");
    return { ok: true };
  }

  finish(s, "denied");
  return { ok: true };
}

function finish(s: LeagueState, outcome: "accepted" | "denied", blocked?: string): void {
  const d = s.tradeDeadline!;
  if (d.active) d.resolved.push({ ...d.active, outcome, ...(blocked ? { blocked } : {}) });
  nextTurn(s);
}

/**
 * Run the event forward until a human has to do something.
 *
 * Everything a CPU does happens here, in one pass, and the loop stops the
 * moment a human is on the clock or owes a response. That is what makes the
 * deadline feel like a turn order rather than a queue: a GM opens the screen
 * and it is either their move or it is finished.
 *
 * The bound is belt and braces. Each iteration either resolves a negotiation
 * or advances a turn, so 32 × 3 × 2 is already more than enough; a loop that
 * could spin here would hang the server rather than the tab.
 */
export function runCpuTurns(s: LeagueState): void {
  const d = s.tradeDeadline;
  if (!d) return;
  const sim = new MockSimulationService();

  for (let guard = 0; guard < TRADE_DEADLINE_ROUNDS * 64 + 8; guard++) {
    if (d.done) return;

    if (d.active) {
      const decider = d.active.awaiting === "recipient" ? d.active.toTeam : d.active.fromTeam;
      if (isHuman(s, decider)) return;
      cpuRespond(s, sim, decider);
      continue;
    }

    const up = onTheClock(s);
    if (!up) return;
    if (isHuman(s, up)) {
      // a GM who chose to skip the deadline passes their own turns. Offers
      // made to them are a different branch (above) and still wait for them.
      if (!isSkipping(s, up, "tradeDeadline")) return;
      skipTurn(s, up);
      continue;
    }
    cpuPropose(s, up);
  }
}

/**
 * A CPU's turn.
 *
 * Contenders buy, sellers sell, and the split is the record: a team above
 * .500 is trying to win this year and will pay future capital for a current
 * upgrade; a team below it would rather have the capital. That is the whole
 * strategy for now, and it is deliberately simple and deterministic — the
 * change log has this marked for calibration once there is a season of
 * results to calibrate against.
 */
function cpuPropose(s: LeagueState, teamCode: string): void {
  const d = s.tradeDeadline!;
  const offers = generateAiTradeOffers(s, d.round * 1000 + d.index, 1);
  // an offer to a human first, as before; otherwise a contender shops the
  // CPU teams that are out of it
  // …but not the same ask twice: a GM who turned a team down for a player
  // was asked for him again next round (Tennessee, Bowers, rounds 1 and 3),
  // and that reads as the CPU not listening
  const refused = new Set(
    d.resolved
      .filter((r) => r.outcome === "denied" && r.fromTeam === teamCode)
      .flatMap((r) => r.toAssets.map((a) => `${r.toTeam}|${assetKey(a)}`)),
  );
  // …and one unsolicited offer per GM per round is plenty: the same few teams
  // used to take turns asking the same human for the same star
  const askedThisRound = new Set<string>(
    [...d.resolved, ...(d.active ? [d.active] : [])]
      .filter((r) => r.round === d.round && isHuman(s, r.toTeam) && !isHuman(s, r.fromTeam))
      .map((r) => r.toTeam),
  );
  const fresh = offers.filter(
    (o) =>
      o.fromTeam === teamCode &&
      !askedThisRound.has(o.toTeam) &&
      !o.toAssets.some((a) => refused.has(`${o.toTeam}|${assetKey(a)}`)),
  );
  const mine = fresh[0] ?? cpuToCpuOffer(s, teamCode, d.round * 1000 + d.index);
  if (!mine) {
    skipTurn(s, teamCode);
    return;
  }
  const res = proposeAtDeadline(s, teamCode, mine.toTeam, mine.fromAssets, mine.toAssets);
  if (!res.ok) skipTurn(s, teamCode);
}

function cpuRespond(s: LeagueState, sim: MockSimulationService, teamCode: string): void {
  const d = s.tradeDeadline!;
  const offer = d.active!;
  const evaluation = sim.evaluateTrade(
    s,
    offer.fromTeam,
    offer.toTeam,
    offer.fromAssets,
    offer.toAssets,
  );
  // `acceptLikelihood` is the recipient's willingness, so the proposer
  // looking at a counter reads it the other way round
  const forMe =
    offer.awaiting === "recipient" ? evaluation.acceptLikelihood : 1 - evaluation.acceptLikelihood;

  // the same decision every other channel makes (`tradeAccepts`): deterministic, so the same league, offer and turn give the same
  // answer on every machine, including a retry after a failed save
  respondAtDeadline(s, teamCode, { kind: tradeAccepts(forMe) ? "accept" : "deny" });
}

function assetKey(a: TradeAsset): string {
  return a.kind === "pick" && a.pick ? `pick:${a.pick.year}:${a.pick.round}:${a.pick.originalTeam}` : `player:${a.playerId ?? ""}`;
}

/** What a person's staff would do with their turn at the deadline. */
export type StaffDeadlineMove = DeadlineMove & { summary: string };

/**
 * The staff's move for a GM's turn, without making it: shop for an upgrade
 * (when the team is a contender) and offer picks for it, or sit out; and answer
 * an offer by the same read of the trade a CPU team uses, accepting what is
 * worth taking. Led by the GM's identity, shown first, done only on a yes.
 */
export function staffDeadlineMove(s: LeagueState, teamCode: string): StaffDeadlineMove | null {
  const d = s.tradeDeadline;
  const duty = pendingFor(s, teamCode);
  if (!d || !duty) return null;
  const name = (a: TradeAsset): string =>
    a.kind === "pick" && a.pick ? pickLabel(a.pick) : `${s.players[a.playerId ?? ""]?.name ?? "a player"}`;
  const list = (assets: TradeAsset[]): string => assets.map(name).join(", ") || "nothing";
  if (duty === "propose") {
    const o = cpuToCpuOffer(s, teamCode, d.round * 1000 + d.index, true);
    if (!o) return { kind: "skip", summary: "sit this round out: nothing worth shopping for" };
    return {
      kind: "propose",
      toTeam: o.toTeam,
      give: idsOfAssets(o.fromAssets),
      get: idsOfAssets(o.toAssets),
      summary: `offer ${list(o.fromAssets)} to ${TEAMS_BY_CODE[o.toTeam]?.label ?? o.toTeam} for ${list(o.toAssets)}`,
    };
  }
  const offer = d.active!;
  const ev = new MockSimulationService().evaluateTrade(s, offer.fromTeam, offer.toTeam, offer.fromAssets, offer.toAssets);
  const forMe = offer.awaiting === "recipient" ? ev.acceptLikelihood : 1 - ev.acceptLikelihood;
  const give = offer.awaiting === "recipient" ? offer.toAssets : offer.fromAssets;
  const get = offer.awaiting === "recipient" ? offer.fromAssets : offer.toAssets;
  return tradeAccepts(forMe)
    ? { kind: "accept", summary: `accept: send ${list(give)} and get ${list(get)}` }
    : { kind: "deny", summary: `turn it down: send ${list(give)} and get ${list(get)}` };
}

export function idsOfAssets(assets: TradeAsset[]): string[] {
  return assets.flatMap((a) => (a.kind === "pick" && a.pick ? [`pick:${pickKey(a.pick.year, a.pick.round, a.pick.originalTeam)}`] : a.playerId ? [a.playerId] : []));
}

/** Everything that finished, from the viewing GM's side. */
export function tradesFor(s: LeagueState, teamCode: string) {
  const d = s.tradeDeadline;
  if (!d) return { mine: [], league: [], rejected: [] };
  const involvesMe = (o: ResolvedOffer) => o.fromTeam === teamCode || o.toTeam === teamCode;
  return {
    mine: d.resolved.filter((o) => o.outcome === "accepted" && involvesMe(o)),
    league: d.resolved.filter((o) => o.outcome === "accepted"),
    rejected: d.resolved.filter((o) => o.outcome === "denied" && involvesMe(o)),
  };
}

/** The stages after this season's deadline and before the offseason. */
const POST_DEADLINE_STAGES = new Set<string>([
  "tradeDeadlineSummary",
  "midseasonFreeAgency",
  "midseasonFreeAgencySummary",
  "midseasonDepthChart",
  "playoffs",
]);

/**
 * Whether this season's trade deadline has passed. Trading stayed open
 * straight through the midseason stages and the playoffs, which made the
 * deadline a suggestion; it reopens with the offseason.
 */
export function pastTradeDeadline(s: Pick<LeagueState, "stage" | "week" | "config" | "teams">): boolean {
  if (POST_DEADLINE_STAGES.has(s.stage)) return true;
  return s.stage === "regularSeason" && s.week > seasonShape(s).deadlineWeek;
}

export const PAST_DEADLINE_MESSAGE = "The trade deadline has passed — trading reopens in the offseason.";
