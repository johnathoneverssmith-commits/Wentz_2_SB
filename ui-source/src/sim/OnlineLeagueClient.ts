/**
 * The client's half of an online league.
 *
 * The single-player store computes the next state and keeps it. Online it
 * can't: eight people are changing the same league and only the server knows
 * what it currently is. So every mutating call here is "ask, then take what
 * comes back" — the response *is* the league, and the local copy is replaced
 * rather than reconciled.
 *
 * That's a deliberate choice over optimistic updates. An optimistic apply
 * would need a local rollback for every rule the server might invoke, which
 * means a second implementation of the rules and two chances to disagree.
 * The actions here are all one round trip on a human timescale — signing a
 * player, answering a trade — so the honest, simple thing is to wait.
 *
 * `version` is the concurrency token. It goes out with anything that spends
 * money or moves a player; the server refuses the write if the league has
 * moved on since, and the client is told to reload rather than silently
 * clobbering somebody.
 */
import type { ContractTurnMove } from "@/state/contractEvents";
import { sendOnce } from "@/state/pending";
import { type Playing, type PlayingAnswer, untilPlayed } from "@/state/playing";
import type { ContractOffer, GameBroadcast, LeagueConfig, LeagueState, Position } from "@/domain";
import type { DeadlineMove } from "@/state/tradeDeadline";

export interface OnlineUser {
  id: string;
  name: string;
}

export interface LeagueView {
  league: { id: string; name: string };
  state: LeagueState;
  version: string;
  /** Null until you've claimed a team. */
  you: { teamCode: string; gmId: string } | null;
  isCommissioner: boolean;
  /** The season checkpoint the league is at (`checkpointToken`); null outside the season. */
  checkpoint?: string | null;
  /** The league's invite code — commissioner only, null for everyone else. */
  inviteCode: string | null;
  /** Milliseconds until this phase closes without you, or null if untimed. */
  msLeft: number | null;
  /** Team codes the league is still waiting on. */
  waitingOn: string[];
  /** The commissioner has been gone a week and you may take the role over. */
  canClaimCommissioner?: boolean;
}

export interface InboxItem {
  kind: "draft" | "trade" | "ready" | "roster";
  title: string;
  detail?: string;
  href: string;
  urgency: "now" | "soon" | "whenever";
}

export interface InboxLeague {
  leagueId: string;
  leagueName: string;
  teamCode: string;
  season: number;
  stage: string;
  msLeft: number | null;
  items: InboxItem[];
}

/** One push from the league's stream: what changed, in the league's own words. */
export interface StreamChange {
  version: string;
  events: { id: string; kind: string; summary: string; teamCode: string | null; at: string }[];
}

/** A refusal the server issued, with the sentence it wants shown. */
export class OnlineError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * A hung connection never rejects on its own — no response, no error, just
 * silence — and `fetch` has no default timeout. Finding 17: that's what left
 * the Online Leagues page reading "Looking for the league server…"
 * indefinitely, since `checking` only ever flips to `false` in the request's
 * own `finally`. A free-tier server can genuinely take up to a minute to wake
 * from cold, so this has to be generous rather than snappy.
 */
const REQUEST_TIMEOUT_MS = 45_000;
/**
 * Actions get longer. Readying up at a checkpoint simulates a block of
 * football on the server, which on a free-tier CPU can itself take half a
 * minute — abandoning it at 45s reported a failure for a transition that
 * went on to succeed.
 */
// The check-in that starts a block simulates it inside the request: nine
// weeks took ~15s on a laptop, and a free-tier host has a tenth of a CPU. At
// 100s the client could give up on a move that went on to succeed.
const ACTION_TIMEOUT_MS = 300_000;

/**
 * A request whose outcome is unknown: it timed out or the connection dropped
 * after it was sent, so the server may or may not have acted on it. Distinct
 * from `OnlineError`, which is the server saying no.
 */
export interface BettingLegRequest {
  kind: "moneyline" | "spread" | "total" | "division" | "champion";
  game?: string;
  side?: "home" | "away" | "over" | "under";
  team?: string;
}
export interface BettingMarket {
  req: BettingLegRequest;
  text: string;
  odds: number;
  line: number | null;
  /** why this participant may not take it, or null */
  blocked: string | null;
}
export interface BettingBet {
  id: string;
  type: string;
  status: "open" | "won" | "lost" | "push" | "void";
  stake: number;
  odds: number;
  totalReturn: number;
  netProfitIfWon: number;
  capped: boolean;
  legs: { text: string; odds: number; line: number | null; result: string | null }[];
  returned: number | null;
  net: number | null;
  explanation: string;
  placedAt: string;
  settledAt: string | null;
}
export interface BettingQuote {
  type: string;
  stake: number;
  legs: { kind: string; text: string; line: number | null; odds: number; affects: string[] }[];
  odds: number;
  totalReturn: number;
  netProfit: number;
  capped: boolean;
  expiresAt: string;
  window: { weeks: [number, number]; closesAt: string; rule: string } | null;
  settlement: string[];
  token: string;
}
export interface BettingDraft {
  status: "open" | "complete";
  /** the turn number you were shown: send it back with a selection or a pass; a stale one is refused */
  turn: number;
  round: number | null;
  rounds: number;
  onTheClock: { user: string; name: string } | null;
  yourTurn: boolean;
  order: { user: string; name: string; picks: number; passed: boolean; you: boolean }[];
  /** how a finished draft ended: everyone finished, the checkpoint, or the commissioner's close-and-advance */
  closedBy: "complete" | "checkpoint" | "commissioner" | null;
}
/** One thing on the draft's fixed board: a single, a season future, or a predetermined parlay (one selection). */
export interface BettingOffering {
  id: string;
  tier: 75 | 50 | 25;
  tierLabel: string;
  type: "single" | "parlay" | "future";
  /** estimated chance it succeeds, in percent */
  chance: number;
  odds: number;
  legs: { text: string; odds: number }[];
  /** why this participant may not take it (it stays on the board for the others), or null */
  blocked: string | null;
}

export interface BettingFunds {
  timeline: { block: number; weeks: [number, number]; settlesWhen: string; usableFromWindow: number | null }[];
  pending: { settlesWhen: string; usableFromWindow: number | null; stake: number }[];
  allowance: { on: boolean; total: number; windows: number; window: number | null; installment: number };
}
export interface BettingBoard {
  funds?: BettingFunds;
  season: number;
  ownTeam: string;
  balance: { available: number; reserved: number; settledNet: number; recoveryDue: number; maxExposure: number; exposureLeft: number; futuresExposure: number; maxFuturesExposure: number; futuresExposureLeft: number };
  limits: { minStake: number; maxStake: number; maxPayout: number; parlayLegs: [number, number]; startingBalance: number; provisional: boolean };
  window: { weeks: [number, number]; closesAt: string; rule: string; futures: boolean } | null;
  closedReason: string | null;
  /** something about this board every GM should know (a tier with no parlay) */
  boardNote?: string | null;
  /** why some kinds of bet are not offered in this league (Extreme talent: totals only) */
  marketNote?: string | null;
  /** which kinds of market this server has opened (each has its own gate), and whether betting may be activated here at all */
  markets: { enabled: string[] };
  activation: { ok: boolean; missing: string[] };
  /** the betting draft for the open window: whose turn it is, the order, your picks; null when no window is open */
  draft: BettingDraft | null;
  /** what is still unclaimed on the fixed board, the same list for every participant */
  offerings: BettingOffering[];
  /** the book is still replaying this block's games; absent from an older server */
  preparing?: { done: number; total: number; waiting?: boolean } | null;
  games: { game: string; week: number; home: string; away: string; markets: BettingMarket[] }[];
  futures: { division: (BettingMarket & { team: string; division: string })[]; champion: (BettingMarket & { team: string; division: string })[] } | null;
  excludedTeams: { team: string; reason: string }[];
  bets: BettingBet[];
  settlement: string[];
}

export type SideGameKind = "fantasy" | "betting" | "fortune";

export type ShopKind = "boost" | "jinx" | "protect";
export type ShopWindow = "preseason" | "deadline";
export interface ShopPurchase {
  id: string;
  season: number;
  window: ShopWindow;
  kind: ShopKind;
  target: string;
  price: number;
  /** "sealed" until the roll has been revealed to this GM */
  status: "sealed" | "revealed" | "refunded";
}
export interface ShopView {
  on: boolean;
  /** why a switched-on shop is not open, or null */
  why?: string | null;
  window: ShopWindow | null;
  season: number;
  ownTeam: string;
  teams: string[];
  /** null before the first purchase of a GM with no wallet yet */
  balance: number | null;
  purchases: ShopPurchase[];
}
/** `on`: the league's own switch. `available`: this server can run it now. `fixed`: why the switch can't move, or null. */
export interface SideGamesView {
  isCommissioner: boolean;
  fantasy: { on: boolean; available: boolean; status: "enrollment" | "drafting" | "active" | "closed" | null; again?: boolean; fixed: string | null };
  betting: { on: boolean; available: boolean; why: string | null; page: boolean; fixed: string | null };
  /** absent from a server older than the shop */
  fortune?: { on: boolean; available: boolean; page: boolean; fixed: string | null };
}

export class OnlineUnansweredError extends Error {}

export class OnlineLeagueClient {
  constructor(private readonly baseUrl = import.meta.env.VITE_LEAGUE_API ?? "http://localhost:8788") {}

  private call<T>(path: string, body?: unknown, quiet = false): Promise<T> {
    if (body === undefined) return this.send<T>(path);
    // a second click on a press still out joins it
    return sendOnce(`${this.baseUrl}${path}`, JSON.stringify(body), () => this.send<T>(path, body), quiet);
  }

  private async send<T>(path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      body === undefined ? REQUEST_TIMEOUT_MS : ACTION_TIMEOUT_MS,
    );
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        // the session is an HttpOnly cookie, so it rides along rather than
        // being read and re-sent by script
        credentials: "include",
        headers: body === undefined ? {} : { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new OnlineUnansweredError("The league server didn't answer in time.");
      }
      // a dropped connection: same uncertainty as a timeout
      throw new OnlineUnansweredError("Lost the connection to the league server.");
    } finally {
      clearTimeout(timeout);
    }
    const text = await res.text();
    let payload: { error?: string };
    try {
      payload = text ? (JSON.parse(text) as { error?: string }) : {};
    } catch {
      // Not our JSON: the host's own error page — a 502 while the server
      // restarts for a deploy, or wakes from sleep. Whether an action got
      // through is unknown, which is exactly what "unanswered" means.
      // A free-tier host asleep answers 200 with its own "waking up" page —
      // which read as "something unexpected" to a GM back from a break.
      throw new OnlineUnansweredError(
        res.status >= 500
          ? "The league server is restarting. Give it a moment and try again."
          : text.trimStart().startsWith("<")
            ? "The league server is waking up — that can take up to a minute. Try again shortly."
            : "The league server sent back something unexpected.",
      );
    }
    if (!res.ok) {
      throw new OnlineError(payload.error ?? `Request failed (${res.status}).`, res.status);
    }
    return payload as T;
  }

  /* ---- accounts ------------------------------------------------------ */

  register = (name: string, password: string) =>
    this.call<{ user: OnlineUser }>("/auth/register", { name, password });
  login = (name: string, password: string) =>
    this.call<{ user: OnlineUser }>("/auth/login", { name, password });
  logout = () => this.call<{ ok: true }>("/auth/logout", {});
  /** Signs out every other device this account is signed in on. */
  changePassword = (current: string, password: string) =>
    this.call<{ ok: true }>("/auth/password", { current, password });
  /** A one-time code from the commissioner, for a GM who can't sign in. */
  resetPassword = (name: string, code: string, password: string) =>
    this.call<{ user: OnlineUser }>("/auth/reset", { name, code, password });
  /** Commissioner only: a reset code for the GM holding this team. */
  issueResetCode = (leagueId: string, teamCode: string) =>
    this.call<{ name: string; code: string }>(`/leagues/${leagueId}/admin/reset-code`, { teamCode });
  me = () => this.call<{ user: OnlineUser | null }>("/auth/me");

  /* ---- leagues ------------------------------------------------------- */

  myLeagues = () =>
    this.call<{
      leagues: {
        id: string;
        name: string;
        teamCode: string | null;
        stage: string;
        season: number;
        isCommissioner: boolean;
        /** Only ever set for the commissioner; it is the league's only door. */
        inviteCode: string | null;
      }[];
    }>("/leagues");

  createLeague = (input: {
    name: string;
    humanSlots?: number;
    phaseTimeoutHours?: number;
    /** The per-turn clock: a pick, a hire, a bid, a trade. */
    pickTimeoutHours?: number;
    /** League rules. The server merges these over its defaults. */
    config?: Partial<LeagueConfig>;
    /** Fantasy football and points betting: both on unless sent as false. */
    sideGames?: { fantasy?: boolean; betting?: boolean };
  }) => this.call<{ leagueId: string; inviteCode: string }>("/leagues", input);

  lookUpInvite = (code: string) =>
    this.call<{ league: { id: string; name: string; season?: number; stage?: string }; openTeams: string[] }>(
      `/invites/${encodeURIComponent(code)}`,
    );

  /** Teams still free in a league you're already in (the invite lookup's twin). */
  openTeams = (leagueId: string) => this.call<{ openTeams: string[] }>(`/leagues/${leagueId}/teams`);

  settleRookie = (leagueId: string, prospectId: string, released: boolean, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/rookie`, {
      prospectId,
      released,
      version,
    });

  revealThrough = (leagueId: string, through: number, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/reveal`, {
      through,
      version,
    });

  /** Commissioner only, before the league starts. */
  updateConfig = (leagueId: string, patch: Partial<LeagueConfig>) =>
    this.call<{ ok: true }>(`/leagues/${leagueId}/admin/config`, { patch });

  toggleDraftTarget = (leagueId: string, prospectId: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/draft-target`, { prospectId });

  /** What the server offers a new league (a switch that is off is false). */
  features = () => this.call<{ scouting: boolean; betting?: boolean; fantasy?: boolean }>("/features");

  /** This league's fantasy football and betting switches, and (commissioner only) changing them. */
  sideGames = (leagueId: string) => this.call<SideGamesView>(`/leagues/${leagueId}/side-games`);
  setSideGames = (leagueId: string, patch: Partial<Record<SideGameKind, boolean>>) => this.call<SideGamesView>(`/leagues/${leagueId}/side-games`, patch);

  /** The fortune shop. `key` makes a repeat of one purchase the same purchase. */
  fortune = (leagueId: string) => this.call<ShopView>(`/leagues/${leagueId}/fortune`);
  fortuneBuy = (leagueId: string, request: { kind: ShopKind; price: number; target: string; key: string; window: ShopWindow }) =>
    this.call<{ balance: number; replay: boolean }>(`/leagues/${leagueId}/fortune/buy`, request);

  /** Buy scouting reports: a list of prospect ids, or `needs` for the server's own suggestions. */
  scout = (leagueId: string, request: { prospectIds: string[] } | { needs: true }) =>
    this.call<{
      ok: true;
      version: string;
      purchased: { id: string }[];
      owned: { id: string }[];
      refused: { id: string; reason: string }[];
      left: number;
    }>(`/leagues/${leagueId}/actions/scout`, request);

  stepForward = (leagueId: string, step: string, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/step`, {
      step,
      version,
    });

  revealRound = (leagueId: string, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/reveal-round`, {
      version,
    });

  deadlineTurn = (leagueId: string, move: DeadlineMove, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/deadline`, {
      move,
      version,
    });

  submitTrainingCamp = (leagueId: string, plan: unknown, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/training-camp`, {
      plan,
      version,
    });

  submitHoodedFigurePayment = (leagueId: string, payment: number, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/hooded-figure`, {
      payment,
      version,
    });

  freeAgencyTurn = (
    leagueId: string,
    move: { playerId?: string; salary?: number; years?: number; structure?: "even" | "backloaded" | "frontloaded"; pass?: boolean; turn?: string },
    version: string,
  ) => this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/fa-turn`, {
    ...move,
    version,
  });

  contractTurn = (
    leagueId: string,
    move: (ContractTurnMove | { kind: "finish" | "delegate"; letWalk?: boolean }) & { turn?: string },
    version: string,
  ) => this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/contract-turn`, { move, version });

  setSkip = (leagueId: string, kind: "freeAgency" | "tradeDeadline", on: boolean, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/skip`, { kind, on, version });

  draftCoach = (leagueId: string, coachId: string, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/coach-draft`, {
      coachId,
      version,
    });

  delegateCoaching = (leagueId: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/coach-draft/delegate`, {});

  delegateMarket = (leagueId: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/coaching-market/delegate`, {});

  resumeMarket = (leagueId: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/coaching-market/resume`, {});

  coachingMarketTurn = (leagueId: string, move: { coachId?: string; pass?: boolean; turn?: string }, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/coaching-market`, { ...move, version });

  hireCoach = (leagueId: string, coachId: string, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/coach`, {
      coachId,
      version,
    });

  /** Joining takes the league's invite code; the commissioner needs none. */
  claimTeam = (leagueId: string, teamCode: string, inviteCode?: string) =>
    this.call<{ teamCode: string; gmId: string }>(`/leagues/${leagueId}/claim`, { teamCode, ...(inviteCode ? { inviteCode } : {}) });

  /** The whole league, as the server has it. This is the source of truth. */
  load = (leagueId: string) => this.call<LeagueView>(`/leagues/${leagueId}`);

  /** The league, or just "unchanged" when `have` is still the current version. */
  loadIfChanged = (leagueId: string, have: string) =>
    this.call<LeagueView | { unchanged: true; version: string; msLeft: number | null }>(
      `/leagues/${leagueId}?have=${encodeURIComponent(have)}`,
    );

  /**
   * The play-by-play for one revealed game, rebuilt server-side.
   *
   * Fetched on demand rather than carried in the league document: a
   * broadcast is ~44KB and the document travels whole on every pull, so
   * shipping them all would cost every GM six megabytes per request for
   * something opened a handful of times a season.
   */
  broadcast = (leagueId: string, gameId: string) =>
    this.call<{ broadcast: GameBroadcast }>(
      `/leagues/${leagueId}/games/${encodeURIComponent(gameId)}/broadcast`,
    );

  /* ---- points betting (online/src/betting) -------------------------- */

  betting = (leagueId: string) => this.call<BettingBoard>(`/leagues/${leagueId}/betting`);
  bettingQuote = (leagueId: string, offering: string, stake: number) =>
    this.call<BettingQuote>(`/leagues/${leagueId}/betting/quote`, { offering, stake });
  /** `key` makes a retry the same bet: send the same one again after a dropped answer, a new one for a new bet. */
  /** The owner reveals their own sealed bets (a past season's results they had not watched). */
  bettingPlace = (leagueId: string, token: string, key: string, turn: number) =>
    this.call<{ bet: BettingBet; replay: boolean }>(`/leagues/${leagueId}/betting/place`, { token, key, turn });
  /** what the next block is waiting for, when betting holds it */
  bettingWait = (leagueId: string) => this.call<{ wait: string | null }>(`/leagues/${leagueId}/betting/wait`);
  bettingPass = (leagueId: string, turn: number) => this.call<{ draft: { turn: number; status: string } }>(`/leagues/${leagueId}/betting/pass`, { turn });

  /** What's waiting on you, across every league you're in. */
  inbox = () => this.call<{ leagues: InboxLeague[] }>("/inbox");

  /** What happened while you were away. */
  feed = (leagueId: string, since = 0) =>
    this.call<{ events: { id: string; at: string; kind: string; summary: string; teamCode: string | null }[] }>(
      `/leagues/${leagueId}/feed?since=${since}`,
    );

  /* ---- actions ------------------------------------------------------- */

  signFreeAgent = (leagueId: string, playerId: string, offer: Omit<ContractOffer, "teamCode">, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/sign`, {
      playerId,
      offer,
      version,
    });

  placeBid = (
    leagueId: string,
    targetId: string,
    offer: Omit<ContractOffer, "teamCode">,
    version: string,
    subject: "players" | "coaches" = "players",
  ) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/bid`, {
      subject,
      targetId,
      offer,
      version,
    });

  proposeTrade = (leagueId: string, toTeam: string, give: string[], get: string[], version: string) =>
    this.call<{ ok: true; version: string; tradeId: string }>(
      `/leagues/${leagueId}/actions/trade/propose`,
      { toTeam, give, get, version },
    );

  withdrawTrade = (leagueId: string, tradeId: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/trade/withdraw`, { tradeId });

  respondToTrade = (leagueId: string, tradeId: string, accept: boolean, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/trade/respond`, {
      tradeId,
      accept,
      version,
    });

  makeDraftPick = (leagueId: string, selectedId: string, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/draft/pick`, {
      selectedId,
      version,
    });

  setDepthOrder = (leagueId: string, position: Position, playerIds: string[]) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/depth`, {
      position,
      playerIds,
    });

  releasePlayer = (leagueId: string, playerId: string, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/release`, {
      playerId,
      version,
    });

  /**
   * The batch forms, one commit each. A server older than this client has
   * no batch route (a 404): fall back to one request per item.
   */
  private async batch(path: string, body: unknown, each: () => Promise<unknown>): Promise<void> {
    try {
      await this.call<{ ok: true; version: string }>(path, body);
    } catch (err) {
      if (err instanceof OnlineError && err.status === 404 && /route|not found/i.test(err.message)) await each();
      else throw err;
    }
  }

  settleRookies = (leagueId: string, prospectIds: string[], released: boolean) =>
    this.batch(`/leagues/${leagueId}/actions/rookies`, { prospectIds, released }, async () => {
      for (const id of prospectIds) await this.settleRookie(leagueId, id, released, "");
    });

  /** The staff makes the roster legal: cuts, and fills empty positions. */
  staffFix = (leagueId: string) => this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/staff-fix`, {});

  releasePlayers = (leagueId: string, playerIds: string[]) =>
    this.batch(`/leagues/${leagueId}/actions/releases`, { playerIds }, async () => {
      for (const id of playerIds) await this.releasePlayer(leagueId, id, "");
    });

  setDepthOrders = (leagueId: string, orders: { position: Position; playerIds: string[] }[]) =>
    this.batch(`/leagues/${leagueId}/actions/depths`, { orders }, async () => {
      for (const o of orders) await this.setDepthOrder(leagueId, o.position, o.playerIds);
    });

  contractMove = (
    leagueId: string,
    playerId: string,
    move:
      | { kind: "restructure" }
      | { kind: "tag" }
      | { kind: "option" }
      | { kind: "practiceSquad" }
      | { kind: "promote" }
      | { kind: "extend"; baseSalary: number; years: number; guaranteed: number; structure?: "even" | "backloaded" | "frontloaded" },
    version: string,
  ) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/contract`, {
      playerId,
      move,
      version,
    });

  /** `stage` is the one on screen: the server ignores a ready for a stage the league has left. */
  /** Save this GM's game plan; the server clamps every dial. */
  setStrategy = (leagueId: string, strategy: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/strategy`, { strategy });
  /** The preseason lab: what this plan does to the next game's chance. Reads only. */
  /** `quiet`: the screen asked by itself, so no "Working on it" is shown. */
  previewPlan = (leagueId: string, plan: unknown, quiet = false) =>
    this.call<{ preview: import("@/state/planPreview").PlanPreviewAnswer }>(`/leagues/${leagueId}/plan-preview`, { plan }, quiet);
  saveGamePlan = (leagueId: string, plan: unknown) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/gameplan`, { plan });

  /** A fired GM takes a new team. */
  chooseJob = (leagueId: string, teamCode: string, version: string) =>
    this.call<{ ok: true; version: string }>(`/leagues/${leagueId}/actions/job`, { teamCode, version });

  /** The server's VAPID public key, for `PushManager.subscribe`. */
  pushKey = () => this.call<{ publicKey: string }>("/push/key");
  // registered by the page as it loads, not by a press that waits for it
  pushSubscribe = (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    this.call<{ ok: true }>("/push/subscribe", sub, true);
  pushUnsubscribe = (endpoint: string) => this.call<{ ok: true }>("/push/unsubscribe", { endpoint });

  readyUp = (leagueId: string, ready = true, stage?: string, checkpoint?: string | null) =>
    this.press(leagueId, `/leagues/${leagueId}/actions/ready`, { ready, stage, ...(checkpoint ? { checkpoint } : {}) });

  /**
   * A press that may need a block of games played. The server answers a long one early, with how far along it is; this then
   * waits until the league has moved (or says why it did not), so a caller sees one press with one outcome either way.
   */
  private async press(leagueId: string, path: string, body: unknown): Promise<{ moved: boolean; stage: string | null; autopiloted: string[] }> {
    const res = await this.call<{ moved: boolean; stage: string | null; autopiloted: string[]; playing?: Playing }>(path, body);
    if (!res.playing) return res;
    const { failed } = await untilPlayed(res.playing, () => this.call<PlayingAnswer>(`/leagues/${leagueId}/playing`));
    if (failed) throw new OnlineError(failed, 503);
    return { moved: true, stage: null, autopiloted: [] };
  }

  simulateWeek = (leagueId: string) =>
    this.call<{ played: boolean; reason: string | null; week: number; results: number }>(
      `/leagues/${leagueId}/actions/simulate-week`,
      {},
    );

  /**
   * Hold the league's stream open and hear about changes as they land.
   *
   * The frames are small — a version and the one-line summaries of what
   * happened — so this is a notification channel, not a replication one. Act
   * on a change by calling `load` again; the point of the stream is that you
   * only do that when there's something to load.
   *
   * `EventSource` reconnects on its own, which is most of why it's worth
   * using over a socket for something this one-directional. Returns a close
   * function; environments without `EventSource` (a test, a server render)
   * get a no-op rather than an exception, and fall back to whatever polling
   * the caller already does.
   */
  watch(
    leagueId: string,
    on: {
      change?: (news: StreamChange) => void;
      /** games are being played (null: they no longer are) */
      playing?: (playing: Playing | null) => void;
      open?: (version: string) => void;
      /** `closed`: an error response ended the stream, rather than a dropped connection. */
      error?: (closed: boolean) => void;
    },
  ): () => void {
    if (typeof EventSource === "undefined") return () => {};
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let wait = 2_000;
    const parse =
      (fn: ((news: never) => void) | undefined) =>
      (ev: MessageEvent<string>): void => {
        if (!fn) return;
        try {
          fn(JSON.parse(ev.data) as never);
        } catch {
          // a malformed frame is not worth tearing the stream down for
        }
      };
    const connect = (): void => {
      if (closed) return;
      const s = new EventSource(`${this.baseUrl}/leagues/${leagueId}/stream`, { withCredentials: true });
      source = s;
      s.addEventListener("change", parse(on.change) as EventListener);
      s.addEventListener("playing", parse(((m: { playing: Playing | null }) => on.playing?.(m.playing)) as never) as EventListener);
      s.addEventListener(
        "hello",
        parse(((h: { version: string }) => {
          wait = 2_000;
          on.open?.(h.version);
        }) as never) as EventListener,
      );
      s.addEventListener("error", () => {
        on.error?.(s.readyState === EventSource.CLOSED);
        // A dropped connection retries by itself. An error *response* — a
        // proxy's 502 while the server restarts for a deploy — closes the
        // stream for good, and the league would go quiet until a reload.
        if (s.readyState === EventSource.CLOSED && !closed) {
          retry = setTimeout(connect, wait);
          wait = Math.min(wait * 2, 60_000);
        }
      });
    };
    connect();
    // A phone that locks with the league open freezes the connection, and on
    // waking it can still read as open while nothing arrives — the server's
    // keep-alives are comments, which never reach a listener. So a tab that
    // was away for a while starts a fresh stream; its `hello` carries the
    // version, and anything missed gets pulled.
    let hiddenAt: number | null = null;
    const onVisibility = (): void => {
      if (typeof document === "undefined") return;
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt == null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      if (closed || away < 20_000) return;
      if (retry) clearTimeout(retry);
      retry = null;
      source?.close();
      wait = 2_000;
      connect();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      source?.close();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }

  /** Give up your seat: the CPU runs the team until someone claims it. */
  leaveLeague = (leagueId: string) => this.call<{ ok: true }>(`/leagues/${leagueId}/leave`, {});
  /** Commissioner only: the league leaves every lobby. */
  archiveLeague = (leagueId: string) => this.call<{ ok: true }>(`/leagues/${leagueId}/admin/archive`, {});

  /** Commissioner only: who holds which seat. */
  leagueGms = (leagueId: string) =>
    this.call<{ gms: { teamCode: string; name: string; you: boolean }[]; removed?: { userId: string; name: string; teamCode: string | null; removedAt: string; readmitted: boolean }[]; turnHours?: number }>(`/leagues/${leagueId}/gms`);

  /** Commissioner only: the per-turn clock, from the next turn. */
  setTurnHours = (leagueId: string, hours: number) =>
    this.call<{ ok: true }>(`/leagues/${leagueId}/admin/turn-hours`, { hours });

  /** Commissioner only: hand the role to the GM holding `teamCode`. */
  transferCommissioner = (leagueId: string, teamCode: string) =>
    this.call<{ ok: true }>(`/leagues/${leagueId}/admin/commissioner`, { teamCode });
  /** Take the commissioner's role from one who has been gone a week. */
  claimCommissioner = (leagueId: string) => this.call<{ ok: true }>(`/leagues/${leagueId}/claim-commissioner`, {});

  /** Commissioner only: the CPU takes this GM's team and the seat reopens. */
  vacateSeat = (leagueId: string, teamCode: string) =>
    this.call<{ ok: true }>(`/leagues/${leagueId}/admin/vacate`, { teamCode });

  /** Let a removed member rejoin (they still need the invite code and an open seat). */
  readmitMember = (leagueId: string, userId: string) =>
    this.call<{ ok: true }>(`/leagues/${leagueId}/admin/readmit`, { userId });

  /** Commissioner only: stop the clock and every league-moving request until `resumeLeague`. */
  pauseLeague = (leagueId: string) => this.call<{ ok: true }>(`/leagues/${leagueId}/admin/pause`, {});
  /** Commissioner only: lift a pause; the clock restarts with what was left on it. */
  resumeLeague = (leagueId: string) => this.call<{ ok: true }>(`/leagues/${leagueId}/admin/resume`, {});

  /** Commissioner only: the absent GM on the clock has their staff take the turn. */
  takeTurnForAbsent = (leagueId: string, team?: string) =>
    this.call<{ played: string[] }>(`/leagues/${leagueId}/admin/take-turn`, team ? { team } : {});

  /**
   * Commissioner only: move the league on now. `stage` is the stage on the
   * commissioner's screen; the server refuses (409) if the league has left it,
   * so a double press cannot skip one.
   */
  forceAdvance = (leagueId: string, stage: string, checkpoint?: string, opts: { closeBetting?: boolean } = {}) =>
    this.press(leagueId, `/leagues/${leagueId}/admin/advance`, {
      stage,
      ...(checkpoint ? { checkpoint } : {}),
      ...(opts.closeBetting ? { closeBetting: true } : {}),
    });
}
