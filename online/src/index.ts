/**
 * The online league server.
 *
 * Distinct from `server/index.ts`, which stays what it always was: a
 * stateless dev adapter that exposes the engine as pure functions, with
 * permissive CORS and no auth, for a single-player client on the same
 * machine. This one owns leagues — it has a database, accounts, and the
 * authority to say no.
 *
 * Run it with `npm run online` (and `npm run online:migrate` once).
 */
import { bettingWait } from "./betting/gate.js";
import { redactTrainingCamp } from "./campView.js";
import { maskUnsettledProspects, stripOthersGamePlans, stripReplayInputs, stripPrivatePlayerFields } from "./privacyView.js";
import { applyScoutingView, onlineScoutingAllowed } from "./scouting.js";
import { deferBlockJobs } from "./blockJobs.js";
import { referencePoolInfo } from "../../src/engine/roster.js";
import { stopGracefully } from "./lifecycle.js";
import { noteOpened, scanForCandidates, startPreparation } from "./prepare.js";
import { createServer } from "node:http";

import {
  actorFor,
  chooseJob,
  saveGamePlan,
  setStrategy,
  contractMove,
  draftCoach,
  freeAgencyTurn,
  contractTurn,
  setSkipPreference,
  submitHoodedFigurePayment,
  submitTrainingCamp,
  revealThrough,
  hireCoach,
  coachingMarketTurn,
  settleRookie,
  settleRookies,
  makeDraftPick,
  placeBid,
  proposeTrade,
  releasePlayer,
  releasePlayers,
  staffFix,
  respondToTrade,
  withdrawTrade,
  setDepthOrder,
  setDepthOrders,
  signFreeAgent,
  delegateCoaching,
  delegateMarket,
  resumeMarket,
  deadlineTurn,
  revealRound,
  stepForward,
  toggleDraftTarget,
  scoutProspects,
} from "./actions.js";
import {
  changePassword,
  franchiseOf,
  isCommissioner,
  issueResetCode,
  login,
  redeemResetCode,
  register,
  revokeSession,
  signSession,
} from "./auth.js";
import { regenerateBroadcast, replayUnavailableReason } from "./blocks.js";
import { readHiddenKey, withHiddenDraws } from "./hiddenDraws.js";
import { previewInput } from "./planPreview.js";
import { withPreviewSlot } from "./previewGate.js";
import { runPreviewJob } from "./simPool.js";
import { ActionError, migrate, pool, readLeague, simulationLimitAsActionError, withLeague } from "./db.js";
import {
  clearSessionCookie,
  get,
  handle,
  post,
  requireUser,
  setSessionCookie,
  setDeviceCookie,
  isKnownDeviceFor,
  type Ctx,
} from "./http.js";
import { feed, inboxFor } from "./inbox.js";
import {
  claimTeam,
  createOnlineLeague,
  leagueByInvite,
  leaguesFor,
  archiveLeague,
  leaveLeague,
  openTeams,
  transferCommissioner,
  setTurnHours,
  vacateSeat,
  readmitMember,
  removedMembers,
  pauseLeague,
  resumeLeague,
  claimCommissioner,
  commissionerAway,
  touchSeen,
} from "./leagues.js";
import { checkpointToken } from "@/state/seasonSegments.ts";
import { forceAdvance, readyUp, requireStage, sweep, takeTurnForAbsent, timeLeft, waitingOn, pressAgain, playsSeasonBlock } from "./phases.js";
import { loadProgress, noteFailure, playingAnywhere, playingNow, resumePresses, saveProgress, startStepping, steppingOn } from "./stepRunner.js";
import { admitNameAttempt, clearAttempts, clientAddressOf, refundNameAttempt, retryAfterSeconds, tooManyAttempts } from "./throttle.js";
import { simulateWeekForLeague } from "./simulate.js";
import type { LeagueState } from "@/domain";
import { cleanConfigPatch, isInSeason } from "@/state/rules.ts";
import { applyDraftSetting } from "@/state/seed.ts";
import { visibleArchive } from "@/state/gameHistory.ts";
import { redactedGames, revealedWeek, visibleBracket, visibleGames } from "@/state/reveal.ts";
import { redactHoodedFigureFor } from "@/state/hoodedFigure.ts";
import { redactRandomEventsFor } from "@/state/randomEvents.ts";
import { recomputeStandings, rewindSeasonStats } from "@/state/standings.ts";
import { rewindInjuries } from "@/state/injuries.ts";
import { closeWatchersOf, closeWatchersOfSession, openStream, pruneWatchers } from "./stream.js";
import { registerFortuneRoutes } from "./fortune/service.js";
import { registerBettingRoutes } from "./betting/routes.js";
import { bettingOnServer, registerSideGameRoutes, sideGamesPatch } from "./sideGamesService.js";
import { fantasyEnabled } from "./sideGames.js";
import { isPushService, vapidKeys } from "./push.js";
import { startRewardsRunner } from "./economy/rewardsRunner.js";
import { startBookRunner } from "./betting/book.js";
import { bettingEnabled } from "./betting/config.js";
import { keepAwake } from "./keepAwake.js";
import { bettingAvailability } from "./betting/service.js";
import "./fantasy/routes.js"; // optional fantasy football (prototype); a no-op for a league that has not switched it on

const serverStartedAt = new Date().toISOString();

/* ---- deployment identity --------------------------------------------- */

/**
 * Public and deliberately free of secrets. This is the authoritative answer
 * to "which commit is Render actually running?" and lets the release verifier
 * catch a stale API independently of the static UI.
 */
/** What this server offers a new league. Public; a switch that is off is simply absent from the form. */
registerFortuneRoutes();
registerBettingRoutes();
registerSideGameRoutes();

get("/features", async () => ({ scouting: onlineScoutingAllowed(), betting: await bettingOnServer(), fantasy: fantasyEnabled() }));

// what the server asks of itself to stay awake while a betting book is being worked out (keepAwake.ts): no database
get("/ping", async () => ({ ok: true }));

get("/version", async () => ({
  service: "online-api",
  commit: process.env.RENDER_GIT_COMMIT ?? process.env.GIT_COMMIT ?? "unknown",
  branch: process.env.RENDER_GIT_BRANCH ?? process.env.GIT_BRANCH ?? "unknown",
  serviceId: process.env.RENDER_SERVICE_ID ?? null,
  startedAt: serverStartedAt,
  // how many players the engine centres its ratings on. A full league is some two thousand; 8 is the sample file, and
  // means this server was never given a reference pool (`warnOfSamplePool`)
  referencePlayers: referencePoolInfo().players,
}));

/**
 * With no `NFL_POOL_PATH` and no local pool the engine centres its ratings on the eight-player sample. It has no line and
 * no linebackers, so every completion and sack adjustment comes out undefined and is dropped: games play, but rosters
 * hardly matter. Nothing said so.
 */
function warnOfSamplePool(): void {
  const { players, path } = referencePoolInfo();
  if (players >= 1000) return;
  // eslint-disable-next-line no-console
  console.warn(`server-config: the engine's reference pool is ${path ?? "a supplied pool"} with only ${players} players, so ratings barely affect results. Set NFL_POOL_PATH to a full league's pool (online/DEPLOY.md).`);
}

/** Body fields, checked at the door so a handler can trust what it reads. */
function field<T>(ctx: Ctx, name: string, kind: "string" | "number" | "boolean" | "object"): T {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  const v = body[name];
  if (typeof v !== kind || v === null) {
    // a GM sees this when a page left open across a deploy sends an older
    // shape of request: say what to do, and still name the field
    throw new ActionError(`That request was missing something (${name}, a ${kind}) — reload the page and try again.`);
  }
  return v as T;
}
function optional<T>(ctx: Ctx, name: string): T | undefined {
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  return body[name] as T | undefined;
}

/** "a little while" left a locked-out GM guessing; the server knows how long. */
function tooManyMessage(seconds: number): string {
  const mins = Math.max(1, Math.ceil(seconds / 60));
  return `Too many attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`;
}

/* ---- accounts -------------------------------------------------------- */

/**
 * Who is making this attempt, for throttling purposes.
 *
 * Address *and* name together. Only attempts that FAIL count against it, and
 * the guess budget across addresses (throttle.ts, admitNameAttempt) slows
 * rather than blocks and never touches a known device: anyone could otherwise
 * lock a GM out of their own account by failing under their name.
 */
function clientAddress(ctx: Ctx): string {
  return clientAddressOf(ctx.req.headers["x-forwarded-for"], ctx.req.socket.remoteAddress);
}

function attemptKey(ctx: Ctx, name: string): string {
  return `${clientAddress(ctx)}|${name.trim().toLowerCase()}`;
}

/** A known device may fumble more before its own address is slowed; it is still bounded. */
const KNOWN_DEVICE_MAX_ATTEMPTS = 60;

/**
 * Admit one attempt or throw 429. Returns a `settle` to call with whether the
 * password was right (refunds the budget and clears this address's counter).
 * `guessing` is false for flows that are not a password guess against the name
 * budget (registering, a signed-in password change, a reset code).
 */
function admit(ctx: Ctx, name: string, guessing: boolean): (ok: boolean) => void {
  const key = attemptKey(ctx, name);
  const known = guessing && isKnownDeviceFor(ctx.req, name);
  const addrLimited = tooManyAttempts(key, Date.now(), known ? KNOWN_DEVICE_MAX_ATTEMPTS : undefined);
  let slotWait = 0;
  if (!addrLimited && guessing && !known) slotWait = admitNameAttempt(name);
  if (addrLimited || slotWait > 0) {
    const wait = addrLimited ? retryAfterSeconds(key) : slotWait;
    ctx.res.setHeader("Retry-After", String(wait));
    throw new ActionError(tooManyMessage(wait), 429);
  }
  const spentName = guessing && !known;
  return (ok) => {
    if (!ok) return;
    clearAttempts(key);
    if (spentName) refundNameAttempt(name);
  };
}

post("/auth/register", async (ctx) => {
  const name = field<string>(ctx, "name", "string");
  const settle = admit(ctx, name, false);
  const user = await register(name, field(ctx, "password", "string"));
  settle(true);
  closeWatchersOf(user.id);
  setSessionCookie(ctx.res, signSession(user.id));
  setDeviceCookie(ctx.res, user.name);
  return { user };
});

post("/auth/login", async (ctx) => {
  const name = field<string>(ctx, "name", "string");
  const settle = admit(ctx, name, true);
  const user = await login(name, field(ctx, "password", "string"));
  if (!user) throw new ActionError("That name and password don't match.", 401);
  // a correct password means this was never an attack
  settle(true);
  setSessionCookie(ctx.res, signSession(user.id));
  setDeviceCookie(ctx.res, user.name);
  return { user };
});

// Every session issued before the change is signed out; this one gets a
// fresh cookie so the GM changing it stays signed in here.
post("/auth/password", async (ctx) => {
  const user = requireUser(ctx);
  const settle = admit(ctx, user.name, false);
  await changePassword(user, field(ctx, "current", "string"), field(ctx, "password", "string"));
  settle(true);
  closeWatchersOf(user.id); // streams opened on the old cookies end now; the client reconnects on the fresh one below
  setSessionCookie(ctx.res, signSession(user.id));
  return { ok: true };
});

// A code from the commissioner, for a GM who can't sign in. Throttled like a
// login: the code is the password until it's spent.
post("/auth/reset", async (ctx) => {
  const name = field<string>(ctx, "name", "string");
  const settle = admit(ctx, name, false);
  const user = await redeemResetCode(name, field(ctx, "code", "string"), field(ctx, "password", "string"));
  if (!user) throw new ActionError("That name and reset code don't match, or the code has expired.", 401);
  settle(true);
  setSessionCookie(ctx.res, signSession(user.id));
  setDeviceCookie(ctx.res, user.name);
  return { user };
});

// Logging out revokes THIS session server-side (its token id goes in
// `revoked_sessions`), so a copied cookie is dead everywhere and this session's
// open streams end now. The user's other sessions are untouched. A token from
// before ids existed has none: it is cleared from the browser but cannot be
// revoked individually until it expires or the password changes.
post("/auth/logout", async (ctx) => {
  if (ctx.user && ctx.session?.jti) {
    await revokeSession(ctx.user.id, ctx.session.jti, ctx.session.issuedAt);
    closeWatchersOfSession(ctx.session.jti);
  }
  clearSessionCookie(ctx.res);
  return { ok: true };
});

get("/auth/me", async (ctx) => ({ user: ctx.user }));

/* ---- push notifications (push.ts) ------------------------------------- */

get("/push/key", async () => ({ publicKey: (await vapidKeys(pool)).publicKey }));

post("/push/subscribe", async (ctx) => {
  const user = requireUser(ctx);
  const endpoint = field<string>(ctx, "endpoint", "string");
  const keys = field<{ p256dh?: unknown; auth?: unknown }>(ctx, "keys", "object");
  if (!isPushService(endpoint)) throw new ActionError("That isn't a push endpoint.");
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") throw new ActionError("Missing subscription keys.");
  await pool.query(
    `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth) VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    [endpoint, user.id, keys.p256dh, keys.auth],
  );
  return { ok: true };
});

post("/push/unsubscribe", async (ctx) => {
  const user = requireUser(ctx);
  await pool.query("DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2", [
    field<string>(ctx, "endpoint", "string"),
    user.id,
  ]);
  return { ok: true };
});

/* ---- leagues --------------------------------------------------------- */

get("/leagues", async (ctx) => ({ leagues: await leaguesFor(requireUser(ctx).id) }));

post("/leagues", async (ctx) => {
  const user = requireUser(ctx);
  return createOnlineLeague(user.id, {
    name: field(ctx, "name", "string"),
    humanSlots: optional<number>(ctx, "humanSlots"),
    config: optional(ctx, "config"),
    phaseTimeoutHours: optional<number>(ctx, "phaseTimeoutHours"),
    pickTimeoutHours: optional<number>(ctx, "pickTimeoutHours"),
    sideGames: sideGamesPatch(optional<unknown>(ctx, "sideGames")),
  });
});

get("/invites/:code", async (ctx) => {
  const league = await leagueByInvite(ctx.params.code!);
  if (!league) throw new ActionError("That invite code doesn't match a league.", 404);
  return { league, openTeams: await openTeams(league.id) };
});

/**
 * Which teams are still free in a league you're already in.
 *
 * The invite lookup answers this for someone joining from outside. A
 * commissioner who just created a league is *inside* it with no team yet, and
 * had no way to ask.
 */
get("/leagues/:id/teams", async (ctx) => {
  const user = requireUser(ctx);
  // A franchise row is the usual proof of membership, but the commissioner
  // who has not claimed yet has no such row — and they are the exact case
  // this route was added for, so asking only about franchises answered 403
  // to the one person it was meant to serve.
  const member =
    (await franchiseOf(ctx.params.id!, user.id)) !== null ||
    (await isCommissioner(ctx.params.id!, user.id));
  if (!member) {
    throw new ActionError("You're not in that league.", 403);
  }
  return { openTeams: await openTeams(ctx.params.id!) };
});

post("/leagues/:id/claim", async (ctx) => {
  const user = requireUser(ctx);
  return claimTeam(ctx.params.id!, user.id, field(ctx, "teamCode", "string"), {
    inviteCode: optional<string>(ctx, "inviteCode"),
  });
});

/**
 * The whole league, for a client that wants to render it.
 *
 * Handing over the entire `LeagueState` is the deliberate choice: the client
 * already knows how to render exactly this object, and hiding parts of it
 * would mean inventing a second, smaller shape and keeping the two in step.
 * The only thing genuinely secret in a league is a sealed free-agency bid,
 * and those are stripped below.
 */
get("/leagues/:id", async (ctx) => {
  const user = requireUser(ctx);
  // A poll that already holds the current version: say so from one row,
  // rather than loading, redacting and sending the whole league again.
  const have = ctx.url.searchParams.get("have");
  if (have) {
    const row = await pool.query<{ version: string; phase_ends_at: Date | null }>(
      `SELECT version, phase_ends_at FROM league_state WHERE league_id = $1`,
      [ctx.params.id!],
    );
    const current = row.rows[0];
    if (
      current &&
      current.version === have &&
      ((await franchiseOf(ctx.params.id!, user.id)) || (await isCommissioner(ctx.params.id!, user.id)))
    ) {
      // an open tab is a GM who is around, even when nothing has changed
      void touchSeen(ctx.params.id!, user.id).catch(() => undefined);
      noteOpened(ctx.params.id!);
      return {
        unchanged: true,
        version: current.version,
        msLeft: current.phase_ends_at ? Math.max(0, current.phase_ends_at.getTime() - Date.now()) : null,
      };
    }
  }
  const loaded = await readLeague(ctx.params.id!);
  if (!loaded) throw new ActionError("No such league.", 404);
  const franchise = await franchiseOf(ctx.params.id!, user.id);
  const commissioner = await isCommissioner(ctx.params.id!, user.id);
  // `/leagues/:id/stream` and `/leagues/:id/teams` already refuse a
  // non-member; this route — the one that hands back the whole document —
  // did not, and had no test to notice. The league id is an unguessable
  // UUID today, which is the only thing that made that safe in practice
  // rather than in principle: anyone who ever saw one (a pasted link, a
  // support request, a referrer header) could otherwise read a league they
  // have never been invited to for as long as it exists.
  if (!franchise && !commissioner) {
    throw new ActionError("You're not in that league.", 403);
  }
  void touchSeen(ctx.params.id!, user.id).catch(() => undefined);
  noteOpened(ctx.params.id!);
  // whether this GM may take over from a commissioner who has gone quiet
  const canClaimCommissioner =
    !commissioner && !!franchise && !franchise.teamCode.startsWith("unclaimed:")
      ? await commissionerAway(ctx.params.id!)
      : false;

  // Redacted in place: `readLeague` parsed this copy for this request alone.
  // A deep clone of it was the single slowest step of every pull — longer
  // than reading the league, ~150-300ms here and far more on a free-tier
  // CPU — and the only thing it protected is read here, first.
  const waiting = waitingOn(loaded.state);
  // Which checkpoint the league is at, for the same reason: from the full document. The redaction below hides the
  // bracket's decided matchups (an NFL bracket opens with two byes), and a token read off that is one the server refuses.
  const checkpoint = checkpointToken(loaded.state);
  const state = loaded.state;
  // clients merge what they receive into their copy: say "running" explicitly or a lifted pause lingers on screen
  state.pause = state.pause ?? null;
  // A live window's bids are sealed until the day resolves; showing another
  // team's offer would turn an auction into a staring contest.
  for (const fa of [state.freeAgency, state.coachingHire]) {
    if (!fa) continue;
    for (const [id, bids] of Object.entries(fa.bids)) {
      fa.bids[id] = bids.filter((b) => b.teamCode === franchise?.teamCode);
    }
  }

  // Change 12: draft stars are private. They live on the shared draft object
  // because the board reads them there, but the league document goes to
  // everybody — so another GM's targets are stripped on the way out rather
  // than merely not rendered.
  if (state.draftTargets) {
    state.draftTargets =
      franchise && state.draftTargets[franchise.gmId]
        ? { [franchise.gmId]: state.draftTargets[franchise.gmId]! }
        : {};
  }
  // the figure's hidden price points, and other GMs' bargains before the reveal
  redactHoodedFigureFor(state, franchise?.teamCode ?? null);
  // (a commissioner who holds no team has no stars of their own: they get none, not everyone's)
  if (state.draft?.targetsByGm) {
    state.draft.targetsByGm = Object.fromEntries(
      Object.entries(state.draft.targetsByGm).filter(([gmId]) => gmId === franchise?.gmId),
    );
  }

  // A block is simulated once, for every game at once, the moment the
  // checkpoint runs — every result already sits in `state.games` (and, in
  // the postseason, `state.bracket`) whether or not anyone has watched that
  // far. The league as read holds all of it, so without
  // this every GM's own client request was the spoiler: next week's scores
  // and the eventual champion were sitting in the JSON the moment the page
  // loaded, regardless of what the UI chose to render from it. A
  // commissioner who has not claimed a team yet has no `gmId` of their own
  // to reveal against, so they see nothing revealed either — the same as
  // anyone else who has not watched it.
  // the injury report as of this GM's watched week — replayed from the full
  // games, so before they're redacted
  if (state.injuryLedger) {
    rewindInjuries(state, revealedWeek(state, franchise?.gmId ?? "", state.injuryLedger.phase));
  }
  delete state.injuryLedger;
  state.games = redactedGames(state, franchise?.gmId ?? "");
  // past seasons' games, only the ones this GM had revealed (`visibleArchive`)
  if (state.gameArchive) state.gameArchive = visibleArchive(state.gameArchive, franchise?.gmId ?? "");
  stripReplayInputs(state);
  stripOthersGamePlans(state); // after the archive is filtered: archive entries carry plans too
  // events: only the checkpoints this GM has watched up to, and only what they may read
  redactRandomEventsFor(state, franchise?.gmId ?? "", franchise?.teamCode ?? null, (phase) => revealedWeek(state, franchise?.gmId ?? "", phase));
  if (state.bracket) state.bracket = visibleBracket(state.bracket, state, franchise?.gmId ?? "");
  // Standings and stats as of what this GM has watched. Team records and
  // season stats are written when a block is simulated, whole, before anyone
  // watches it — so the standings, the leaderboards and the MVP race used to
  // show results from weeks this GM had not reached.
  if (isInSeason(state.stage) || state.stage === "tradeDeadline" || state.stage.startsWith("midseason")) {
    recomputeStandings(state);
    rewindSeasonStats(state, revealedWeek(state, franchise?.gmId ?? "", "REG"));
  }
  delete state.statLedger;
  // An offer still waiting on an answer is between the two teams in it; once
  // it's answered it's league news. Every GM's pending offers used to ride
  // along in every download.
  {
    const mine = franchise?.teamCode;
    state.trades = state.trades.filter((t) => t.status !== "offered" || t.fromTeam === mine || t.toTeam === mine);
  }
  // Camp: each GM reads their own plan and results. Everyone's went out to
  // everyone — ~120KB a pull, and another GM's camp focus with it.
  if (state.trainingCamp) {
    state.trainingCamp = redactTrainingCamp(state.trainingCamp, franchise?.teamCode);
  }
  // Players who retired in an earlier season are only history now — a name,
  // a career, a place in the records. Their ratings, contract and injury
  // log went out with every pull anyway, a few hundred more each year: ~10%
  // of the download two seasons in, and growing. This season's retirees keep
  // everything (the retirement review still shows them).
  // (Nothing reads a retired player's ratings at all — the review uses his
  // overall, age, contract and injury count — so those go for this season's
  // retirees too: a few hundred players' attributes, ~8% of a pull.)
  for (const p of Object.values(state.players)) {
    if (!p.retired) continue;
    p.attributes = {} as typeof p.attributes;
    p.scheme_tags = [];
    if ((p.retired_season ?? state.season) >= state.season) continue;
    p.injury_history = [];
    p.contract = null;
  }
  // A player's hidden ceiling never leaves the server (`privacyView.ts`)
  stripPrivatePlayerFields(state);
  // Another person's GM identity and game plan are theirs: a CPU GM's identity
  // is public (the app shows it) and a person's is not. Not tied to `isHuman`: a seat that was vacated is no longer a
  // person's, but the choice that person made is still theirs (`vacateSeat` clears it; this covers older saves).
  for (const g of state.gms) if (g.id !== franchise?.gmId) delete g.strategy;
  if (state.gamePlans) {
    const mine = franchise?.teamCode;
    state.gamePlans = mine && state.gamePlans[mine] ? { [mine]: state.gamePlans[mine]! } : {};
  }
  // A prospect's true rating is the draft's one hidden fact: it shows only
  // once the pick is signed or released. It went out with every pull for
  // all 320 prospects, so any GM with the developer tools open could read
  // the busts off the board before drafting.
  // The coaching draft's board and results are only read by its own room;
  // afterwards they rode along with every pull for the life of the league.
  if (state.stage !== "coachingDraft" && state.stage !== "coachingDraftSummary") state.coachingDraft = null;
  maskUnsettledProspects(state);
  // Scouting reports are the viewer's own team's and no one else's: another team's ledger is free scouting on every
  // prospect it covers. A commissioner without a team, or anyone unclaimed, gets none (`scouting.ts`).
  applyScoutingView(state, franchise?.teamCode);

  return {
    league: { id: loaded.league.id, name: loaded.league.name },
    state,
    version: loaded.version,
    you: franchise?.teamCode.startsWith("unclaimed:") ? null : franchise,
    isCommissioner: commissioner,
    // a press names it so a repeat is not a second advance
    checkpoint,
    // so whoever is waiting on the rest of the league can chase them from
    // inside it, rather than going back out to the lobby for the code
    inviteCode: commissioner ? loaded.league.inviteCode : null,
    msLeft: timeLeft(loaded),
    waitingOn: waiting,
    canClaimCommissioner,
  };
});

// Any GM, once the commissioner has been gone a week (`commissionerAway`).
post("/leagues/:id/claim-commissioner", async (ctx) => {
  const user = requireUser(ctx);
  return claimCommissioner(ctx.params.id!, user.id);
});

/**
 * Play-by-play for one game, rebuilt on request.
 *
 * Gated on the asking GM having revealed it: the league document holds every
 * game of the block, so an ungated endpoint would hand out next week's result
 * to anyone who could guess an id.
 */
get("/leagues/:id/games/:gameId/broadcast", async (ctx) => {
  const user = requireUser(ctx);
  const loaded = await readLeague(ctx.params.id!);
  if (!loaded) throw new ActionError("No such league.", 404);
  const franchise = await franchiseOf(ctx.params.id!, user.id);
  if (!franchise) throw new ActionError("You're not in this league.", 403);

  const gameId = ctx.params.gameId!;
  // this season's games by what the GM has revealed; a past season's by the archive, which keeps a game only
  // for the GMs who had revealed it when it was archived (`visibleArchive`)
  const seen = visibleGames(loaded.state, franchise.gmId);
  const seenArchived = visibleArchive(loaded.state.gameArchive, franchise.gmId);
  if (!seen.some((g) => g.id === gameId) && !seenArchived.some((g) => g.id === gameId)) {
    throw new ActionError("You haven't watched that game yet.", 403);
  }
  const played = loaded.state.games.find((g) => g.id === gameId) ?? loaded.state.gameArchive?.find((g) => g.id === gameId);
  // never show a different game as this one: when its inputs have moved on the replay is refused (the box score stands)
  const unavailable = played ? replayUnavailableReason(loaded.state, played) : null;
  if (unavailable) throw new ActionError(unavailable, 409);
  // a game played under the league's secret is replayed under it (`blocks.ts` `gameSeed`)
  const hiddenKey = await readHiddenKey(pool, ctx.params.id!);
  const broadcast = hiddenKey
    ? withHiddenDraws(hiddenKey, () => regenerateBroadcast(loaded.state, gameId))
    : regenerateBroadcast(loaded.state, gameId);
  if (!broadcast) throw new ActionError("No such game.", 404);
  return { broadcast };
});

/**
 * The preseason lab: what a game plan does to this GM's chance against their
 * next opponent, measured by playing the game both ways (`previewPlan`).
 * Read-only, and only in the preseason — from the regular season on, the
 * plan is a call a GM makes without the answer key.
 */
post("/leagues/:id/plan-preview", async (ctx) => {
  const user = requireUser(ctx);
  const loaded = await readLeague(ctx.params.id!);
  if (!loaded) throw new ActionError("No such league.", 404);
  const franchise = await franchiseOf(ctx.params.id!, user.id);
  if (!franchise) throw new ActionError("You're not in this league.", 403);
  if (loaded.state.stage !== "preseason") throw new ActionError("Plan previews are a preseason tool.");
  const built = previewInput(
    loaded.state,
    franchise.teamCode,
    field(ctx, "plan", "object"),
    revealedWeek(loaded.state, franchise.gmId, "PRE"),
  );
  if (!built) throw new ActionError("No game to preview against.");
  const preview = await withPreviewSlot(
    user.id,
    () => new ActionError("A preview is already running. Wait for it to finish.", 429),
    () =>
      runPreviewJob(built.input, { key: ctx.params.id! }).catch((err: unknown) => {
        throw simulationLimitAsActionError(err) ?? err;
      }),
  );
  return { preview: { ...preview, opponent: built.opponent, game: built.label, snapshot: loaded.version } };
});

get("/leagues/:id/feed", async (ctx) => {
  const user = requireUser(ctx);
  // same gap as `/leagues/:id` had: this is a member-only feed of what
  // happened in the league, and nothing here checked membership before now.
  if (!(await franchiseOf(ctx.params.id!, user.id)) && !(await isCommissioner(ctx.params.id!, user.id))) {
    throw new ActionError("You're not in that league.", 403);
  }
  const since = Number(ctx.url.searchParams.get("since") ?? 0);
  return { events: await feed(ctx.params.id!, Number.isFinite(since) ? since : 0) };
});

get("/inbox", async (ctx) => ({ leagues: await inboxFor(requireUser(ctx).id) }));

/**
 * The league, as it happens.
 *
 * An open tab holds this and hears about a trade offer or a draft clock
 * without asking. The frames are small on purpose — a version and the
 * one-line summaries — and the client pulls the league itself only when the
 * version it's holding has gone stale. See `stream.ts`.
 *
 * The response is hijacked: `openStream` writes the headers and keeps the
 * socket, so the router's usual "serialise the return value as JSON" step
 * sees `headersSent` and leaves it alone.
 */
get("/leagues/:id/stream", async (ctx) => {
  const user = requireUser(ctx);
  const leagueId = ctx.params.id!;
  if (!(await franchiseOf(leagueId, user.id))) {
    throw new ActionError("You're not in that league.", 403);
  }
  const live = await pool.query(`SELECT 1 FROM leagues WHERE id = $1 AND archived_at IS NULL`, [leagueId]);
  if (!live.rows[0]) throw new ActionError("That league has been archived.", 409);
  await openStream(ctx.res, leagueId, user.id, (fn) => {
    ctx.req.on("aborted", fn);
    ctx.res.on("error", fn);
  }, ctx.session);
  return undefined;
});

/* ---- actions --------------------------------------------------------- */

/** Every action resolves the caller's franchise first; none of them trust the body. */
async function actor(ctx: Ctx) {
  const user = requireUser(ctx);
  return actorFor(ctx.params.id!, user.id);
}
const version = (ctx: Ctx) => optional<string>(ctx, "version");

post("/leagues/:id/actions/sign", async (ctx) =>
  signFreeAgent(await actor(ctx), field(ctx, "playerId", "string"), field(ctx, "offer", "object"), version(ctx)),
);

post("/leagues/:id/actions/bid", async (ctx) =>
  placeBid(
    await actor(ctx),
    (optional<string>(ctx, "subject") ?? "players") as "players" | "coaches",
    field(ctx, "targetId", "string"),
    field(ctx, "offer", "object"),
    version(ctx),
  ),
);

post("/leagues/:id/actions/trade/propose", async (ctx) =>
  proposeTrade(
    await actor(ctx),
    field(ctx, "toTeam", "string"),
    (optional<string[]>(ctx, "give") ?? []),
    (optional<string[]>(ctx, "get") ?? []),
    version(ctx),
  ),
);

post("/leagues/:id/actions/trade/withdraw", async (ctx) =>
  withdrawTrade(await actor(ctx), field(ctx, "tradeId", "string")),
);

post("/leagues/:id/actions/trade/respond", async (ctx) =>
  respondToTrade(
    await actor(ctx),
    field(ctx, "tradeId", "string"),
    field(ctx, "accept", "boolean"),
    version(ctx),
  ),
);

post("/leagues/:id/actions/draft/pick", async (ctx) =>
  makeDraftPick(await actor(ctx), field(ctx, "selectedId", "string"), version(ctx)),
);

post("/leagues/:id/actions/rookie", async (ctx) =>
  settleRookie(
    await actor(ctx),
    field(ctx, "prospectId", "string"),
    optional<boolean>(ctx, "released") ?? false,
    version(ctx),
  ),
);

post("/leagues/:id/actions/reveal", async (ctx) => {
  const a = await actor(ctx);
  return revealThrough(a, field(ctx, "through", "number"), version(ctx));
});

post("/leagues/:id/actions/draft-target", async (ctx) => {
  const a = await actor(ctx);
  return toggleDraftTarget(a, field(ctx, "prospectId", "string"));
});

post("/leagues/:id/actions/scout", async (ctx) => {
  const a = await actor(ctx);
  const body = (ctx.body ?? {}) as { prospectIds?: unknown; needs?: unknown };
  return scoutProspects(a, { prospectIds: body.prospectIds, needs: body.needs });
});

post("/leagues/:id/actions/step", async (ctx) => {
  const a = await actor(ctx);
  return stepForward(a, field(ctx, "step", "string"), version(ctx));
});

post("/leagues/:id/actions/reveal-round", async (ctx) => {
  const a = await actor(ctx);
  return revealRound(a, version(ctx));
});

post("/leagues/:id/actions/deadline", async (ctx) => {
  const a = await actor(ctx);
  return deadlineTurn(a, field(ctx, "move", "object"), version(ctx));
});

post("/leagues/:id/actions/training-camp", async (ctx) => {
  const a = await actor(ctx);
  return submitTrainingCamp(a, field(ctx, "plan", "object"), version(ctx));
});

post("/leagues/:id/actions/hooded-figure", async (ctx) => {
  const a = await actor(ctx);
  return submitHoodedFigurePayment(a, field(ctx, "payment", "number"), version(ctx));
});

post("/leagues/:id/actions/fa-turn", async (ctx) => {
  const a = await actor(ctx);
  return freeAgencyTurn(
    a,
    {
      playerId: optional<string>(ctx, "playerId"),
      salary: optional<number>(ctx, "salary"),
      years: optional<number>(ctx, "years"),
      structure: optional<"even" | "backloaded" | "frontloaded">(ctx, "structure"),
      pass: optional<boolean>(ctx, "pass"),
      turn: optional<string>(ctx, "turn"),
    },
    version(ctx),
  );
});

post("/leagues/:id/actions/contract-turn", async (ctx) => {
  const a = await actor(ctx);
  return contractTurn(a, field(ctx, "move", "object"));
});

post("/leagues/:id/actions/skip", async (ctx) => {
  const a = await actor(ctx);
  const kind = field<string>(ctx, "kind", "string");
  if (kind !== "freeAgency" && kind !== "tradeDeadline") throw new ActionError("You can skip free agency or the deadline.");
  return setSkipPreference(a, kind, field<boolean>(ctx, "on", "boolean"), version(ctx));
});

post("/leagues/:id/actions/coach-draft", async (ctx) =>
  draftCoach(await actor(ctx), field(ctx, "coachId", "string"), version(ctx)),
);

post("/leagues/:id/actions/coach-draft/delegate", async (ctx) => delegateCoaching(await actor(ctx)));

post("/leagues/:id/actions/coaching-market/delegate", async (ctx) => delegateMarket(await actor(ctx)));
post("/leagues/:id/actions/coaching-market/resume", async (ctx) => resumeMarket(await actor(ctx)));
post("/leagues/:id/actions/coaching-market", async (ctx) =>
  coachingMarketTurn(await actor(ctx), {
    coachId: optional<string>(ctx, "coachId"),
    pass: optional<boolean>(ctx, "pass") === true,
    turn: optional<string>(ctx, "turn"),
  }),
);

post("/leagues/:id/actions/coach", async (ctx) =>
  hireCoach(await actor(ctx), field(ctx, "coachId", "string"), version(ctx)),
);

post("/leagues/:id/actions/depth", async (ctx) =>
  setDepthOrder(
    await actor(ctx),
    field(ctx, "position", "string"),
    optional<string[]>(ctx, "playerIds") ?? [],
  ),
);

post("/leagues/:id/actions/release", async (ctx) =>
  releasePlayer(await actor(ctx), field(ctx, "playerId", "string"), version(ctx)),
);

post("/leagues/:id/actions/rookies", async (ctx) =>
  settleRookies(await actor(ctx), field(ctx, "prospectIds", "object"), optional<boolean>(ctx, "released") ?? false),
);

post("/leagues/:id/actions/staff-fix", async (ctx) => staffFix(await actor(ctx)));

post("/leagues/:id/actions/releases", async (ctx) =>
  releasePlayers(await actor(ctx), field(ctx, "playerIds", "object")),
);

post("/leagues/:id/actions/depths", async (ctx) =>
  setDepthOrders(await actor(ctx), field(ctx, "orders", "object")),
);

post("/leagues/:id/actions/strategy", async (ctx) =>
  setStrategy(await actor(ctx), field(ctx, "strategy", "string")),
);

post("/leagues/:id/actions/gameplan", async (ctx) =>
  saveGamePlan(await actor(ctx), field(ctx, "plan", "object")),
);

post("/leagues/:id/actions/job", async (ctx) =>
  chooseJob(await actor(ctx), field(ctx, "teamCode", "string"), version(ctx)),
);

post("/leagues/:id/actions/contract", async (ctx) =>
  contractMove(
    await actor(ctx),
    field(ctx, "playerId", "string"),
    field(ctx, "move", "object"),
    version(ctx),
  ),
);

/** How long a press waits for its games before it is answered with "they are being played". */
const ANSWER_AFTER_MS = positiveMs(process.env.STEP_ANSWER_MS, 15_000);
function positiveMs(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw && Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * A press whose games take a while is answered before they are done: `playing` says how far along they are, the work carries
 * on here, and the screen asks `/playing` until it is over (stepRunner.ts). No request has to stay open for minutes, and
 * none is told "nothing was saved" about games that are still being played.
 */
async function orPlaying<T extends object>(leagueId: string, press: () => Promise<T>): Promise<T | { moved: false; stage: null; autopiloted: string[]; playing: object }> {
  const work = press();
  let detached = false;
  work.catch((err: unknown) => {
    // refused as out of date: a second press for the same block, and the first one moved the league. That is not a failure.
    if (!detached || (err instanceof ActionError && err.status === 409)) return;
    noteFailure(leagueId, err instanceof ActionError ? err.message : "Something went wrong on our side while the games were being played. Press again.");
    // eslint-disable-next-line no-console
    if (!(err instanceof ActionError)) console.error(`league ${leagueId}: a press failed after it was answered`, err);
  });
  for (;;) {
    const waited = new Promise<null>((r) => setTimeout(r, ANSWER_AFTER_MS, null));
    const done = await Promise.race([work, waited]);
    if (done) return done;
    const playing = playingNow(leagueId);
    if (!playing) continue; // slow for some other reason: the answer is still the press's own
    detached = true;
    return { moved: false, stage: null, autopiloted: [], playing };
  }
}

// How far along a block being played is: what a waiting screen asks instead of downloading the league.
get("/leagues/:id/playing", async (ctx) => {
  const user = requireUser(ctx);
  const id = ctx.params.id!;
  if (!(await franchiseOf(id, user.id)) && !(await isCommissioner(id, user.id))) throw new ActionError("You're not in that league.", 403);
  return playingAnywhere(id);
});

post("/leagues/:id/actions/ready", async (ctx) => {
  const a = await actor(ctx);
  return orPlaying(a.leagueId, () => pressReady(ctx, a));
});

async function pressReady(ctx: Ctx, a: Awaited<ReturnType<typeof actor>>) {
  const res = await readyUp(
    a.leagueId,
    a.gmId,
    optional<boolean>(ctx, "ready") ?? true,
    requireStage(optional<unknown>(ctx, "stage")),
    { leagueId: a.leagueId, userId: a.userId, teamCode: a.teamCode, gmId: a.gmId },
    optional<string>(ctx, "checkpoint"),
  );

  // In season, "everybody is ready" means *play the week* — there is nothing
  // else for a stage gate to do, because a week advances by being simulated
  // rather than by a transition. Nothing did this: `advanceStage` returns
  // early for an in-season stage, the client never called simulate-week, and
  // so a league readied up and then sat on week one forever.
  //
  // A separate call rather than part of the same transaction, deliberately:
  // `simulateWeekForLeague` takes the league's row lock itself, and it
  // refuses when the week's games are already on file, so two GMs clicking
  // ready at the same moment still produce exactly one week.
  if (isInSeason(res.stage as LeagueState["stage"])) {
    // The press above is committed by now. Whatever stops this second step (no connection, the server stopping), its
    // "nothing was saved" is not the answer to the press, and must not be sent as one.
    const week = await simulateWeekForLeague(a.leagueId).catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.error(`league ${a.leagueId}: the check-in was saved; the step after it failed`, err);
      return null;
    });
    if (week?.played) return { ...res, week };
  }
  return res;
}

post("/leagues/:id/actions/simulate-week", async (ctx) => {
  const a = await actor(ctx);
  return simulateWeekForLeague(a.leagueId);
});

/* ---- commissioner ---------------------------------------------------- */

/** "The commissioner set talent impact to Extreme and the draft to snake." */
function describeConfigChange(patch: Record<string, unknown>): string {
  const cap = (v: unknown) => String(v).replace(/^./, (c) => c.toUpperCase());
  const parts = Object.entries(patch).map(([k, v]) => {
    switch (k) {
      case "fantasyDraft":
        return `the fantasy draft ${v ? "on" : "off"}`;
      case "draftOrder":
        return `draft order to ${v === "inOrder" ? "in order" : "randomized"}`;
      case "draftType":
        return `the draft to ${String(v)}`;
      case "draftSimulateAfterPicks":
        return v == null ? "every pick by hand" : `${String(v)} manual pick${v === 1 ? "" : "s"} each`;
      case "talentImpact":
        return `talent impact to ${cap(v)}`;
      case "useSchemeFit":
        return `scheme fit ${v ? "on" : "off"}`;
      case "difficulty":
        return `AI difficulty to ${cap(v)}`;
      case "eventFrequency":
        return `random events to ${cap(v)}`;
      case "contractHumanRounds":
        return v == null ? "every contract round by hand" : `${String(v)} contract round${v === 1 ? "" : "s"} by hand`;
      case "resignHumanRounds":
        return v == null ? "every re-signing round by hand" : `${String(v)} re-signing round${v === 1 ? "" : "s"} by hand`;
      case "leagueFormat":
        return `the format to ${v === "humansOnly" ? "human GMs only" : "the full NFL"}`;
      default:
        return k;
    }
  });
  if (parts.length === 0) return "The commissioner changed the league settings.";
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `The commissioner set ${list}.`;
}

// League settings before kickoff: the commissioner's call, saved on the
// league. The settings screen used to change only the viewer's local copy —
// any GM could "change" them, and nobody's change reached the league.
post("/leagues/:id/admin/config", async (ctx) => {
  const user = requireUser(ctx);
  const patch = (ctx.body as { patch?: Record<string, unknown> } | undefined)?.patch ?? {};
  const { result } = await withLeague(ctx.params.id!, async ({ state }) => {
    const clean = cleanConfigPatch(state, patch);
    if (!clean.ok) throw new ActionError(clean.reason);
    state.config = { ...state.config, ...clean.patch };
    // the pool was made under the old fantasy-draft setting (`applyDraftSetting`)
    if (state.stage === "setup" && "fantasyDraft" in clean.patch) applyDraftSetting(state);
    return {
      result: { ok: true as const },
      state,
      // say what changed — the other GMs are agreeing to play under it
      events: [{ kind: "config.changed", summary: describeConfigChange(clean.patch) }],
    };
  }, { actorUserId: user.id, commissionerOnly: user.id });
  return result;
});

// Leaving: your seat opens for someone else, and the CPU runs the team.
post("/leagues/:id/leave", async (ctx) => {
  const user = requireUser(ctx);
  const out = await leaveLeague(ctx.params.id!, user.id);
  await pruneWatchers(ctx.params.id!).catch(() => 0);
  return out;
});

// The commissioner retires a league from everyone's lobby.
post("/leagues/:id/admin/archive", async (ctx) => {
  const user = requireUser(ctx);
  const out = await archiveLeague(ctx.params.id!, user.id);
  await pruneWatchers(ctx.params.id!).catch(() => 0);
  return out;
});

// A GM who forgot their password: accounts have no email, so the commissioner
// issues a one-time code (24 hours) and passes it on however the league talks.
post("/leagues/:id/admin/reset-code", async (ctx) => {
  const user = requireUser(ctx);
  const teamCode = field<string>(ctx, "teamCode", "string");
  // the commissioner is re-checked under the league lock: a code issued by the old commissioner after a transfer would
  // let them take over a GM's account
  const { result } = await withLeague(ctx.params.id!, async ({ state }, client) => {
    const rows = await client.query<{ user_id: string; name: string }>(
      `SELECT f.user_id, u.name FROM franchises f JOIN users u ON u.id = f.user_id
        WHERE f.league_id = $1 AND f.team_code = $2`,
      [ctx.params.id!, teamCode],
    );
    const gm = rows.rows[0];
    if (!gm) throw new ActionError("Nobody holds that team.");
    return { result: { name: gm.name, code: await issueResetCode(gm.user_id, user.id) }, state, unchanged: true };
  }, { actorUserId: user.id, commissionerOnly: user.id, allowWhilePaused: true });
  return result;
});

// Who holds which seat, for the commissioner's controls in the lobby — they
// lived only in the check-in panel, which a draft or a free-agency market
// doesn't have.
get("/leagues/:id/gms", async (ctx) => {
  const user = requireUser(ctx);
  if (!(await isCommissioner(ctx.params.id!, user.id))) {
    throw new ActionError("Only the commissioner can do that.", 403);
  }
  const rows = await pool.query<{ team_code: string; name: string; user_id: string }>(
    `SELECT f.team_code, u.name, f.user_id FROM franchises f JOIN users u ON u.id = f.user_id
      WHERE f.league_id = $1 AND f.user_id IS NOT NULL ORDER BY f.team_code`,
    [ctx.params.id!],
  );
  const clock = await pool.query<{ pick_timeout_hours: number }>(
    `SELECT pick_timeout_hours FROM leagues WHERE id = $1`,
    [ctx.params.id!],
  );
  return {
    gms: rows.rows.map((r) => ({ teamCode: r.team_code, name: r.name, you: r.user_id === user.id })),
    // people the commissioner removed: they need re-admitting (`/admin/readmit`) before the invite works for them again
    removed: await removedMembers(ctx.params.id!),
    turnHours: clock.rows[0]?.pick_timeout_hours ?? 12,
  };
});

post("/leagues/:id/admin/turn-hours", async (ctx) => {
  const user = requireUser(ctx);
  return setTurnHours(ctx.params.id!, user.id, field(ctx, "hours", "number"));
});

// The commissioner hands the role on (they can't leave while they hold it).
post("/leagues/:id/admin/commissioner", async (ctx) => {
  const user = requireUser(ctx);
  return transferCommissioner(ctx.params.id!, user.id, field(ctx, "teamCode", "string"));
});

// A GM who quit: the CPU takes the team and the seat opens for a newcomer.
post("/leagues/:id/admin/vacate", async (ctx) => {
  const user = requireUser(ctx);
  if (!(await isCommissioner(ctx.params.id!, user.id))) {
    throw new ActionError("Only the commissioner can do that.", 403);
  }
  const out = await vacateSeat(ctx.params.id!, user.id, field(ctx, "teamCode", "string"));
  await pruneWatchers(ctx.params.id!).catch(() => 0);
  return out;
});

// A removed member may come back: permission only, they still need the invite code and an open seat.
post("/leagues/:id/admin/readmit", async (ctx) => {
  const user = requireUser(ctx);
  return readmitMember(ctx.params.id!, user.id, field(ctx, "userId", "string"));
});

// Pause / resume: the commissioner stops the clock and every league-moving request.
post("/leagues/:id/admin/pause", async (ctx) => pauseLeague(ctx.params.id!, requireUser(ctx).id));
post("/leagues/:id/admin/resume", async (ctx) => resumeLeague(ctx.params.id!, requireUser(ctx).id));

// Every viewer asks again and again, and each answer reads the whole league: one read per league serves them all for a while.
const waits = new Map<string, { until: number; wait: Promise<string | null> }>();
function askedRecently(leagueId: string): Promise<string | null> {
  const had = waits.get(leagueId);
  if (had && had.until > Date.now()) return had.wait;
  const wait = bettingWait(leagueId, playsSeasonBlock);
  waits.set(leagueId, { until: Date.now() + 20_000, wait });
  wait.catch(() => waits.delete(leagueId));
  return wait;
}
// What the next block is waiting for, if betting is holding it (betting/gate.ts): every GM of the league may ask.
get("/leagues/:id/betting/wait", async (ctx) => {
  const user = requireUser(ctx);
  if (!(await franchiseOf(ctx.params.id!, user.id)) && !(await isCommissioner(ctx.params.id!, user.id))) {
    throw new ActionError("You're not in that league.", 403);
  }
  return { wait: await askedRecently(ctx.params.id!) };
});

post("/leagues/:id/admin/advance", async (ctx) => {
  const user = requireUser(ctx);
  if (!(await isCommissioner(ctx.params.id!, user.id))) {
    throw new ActionError("Only the commissioner can do that.", 403);
  }
  const stage = requireStage(optional<unknown>(ctx, "stage"));
  return orPlaying(ctx.params.id!, () => forceAdvance(ctx.params.id!, user.id, stage, optional<string>(ctx, "checkpoint"), true, optional<unknown>(ctx, "closeBetting") === true));
});

// The commissioner has an absent GM's staff take the turn they're holding up.
post("/leagues/:id/admin/take-turn", async (ctx) => {
  const user = requireUser(ctx);
  if (!(await isCommissioner(ctx.params.id!, user.id))) {
    throw new ActionError("Only the commissioner can do that.", 403);
  }
  return takeTurnForAbsent(ctx.params.id!, user.id, optional<string>(ctx, "team"), true);
});

/* ---- lifecycle ------------------------------------------------------- */

const PORT = Number(process.env.PORT ?? 8788);

export const server = createServer((req, res) => void handle(req, res));
// Hold idle connections open longer than the load balancer in front of us
// does. Node's default closes them after 5 seconds, so a proxy (or a client)
// reusing one at that moment gets a reset: a 502 for a GM, ECONNRESET in the
// e2e harness. The headers timeout has to sit above it.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

if (process.env.NODE_ENV !== "test") {
  // blocks of games play on a worker thread, not the event loop (blockJobs.ts)
  deferBlockJobs(true);
  // background precomputation of the preseason / regular-season blocks (prepare.ts); PREPARE_BLOCKS=off turns it off
  // and are played week by week, each week kept, ahead of the press that commits them (stepRunner.ts); STEP_BLOCKS=off turns it off
  startStepping();
  startPreparation({
    ...(steppingOn() ? { progress: { load: loadProgress, save: saveProgress } } : {}),
    readLeague: (id) => readLeague(id),
    readKey: async (id) => (await readHiddenKey(pool, id))?.toString("hex") ?? null,
    listCandidates: async (stages, limit) =>
      (
        await pool.query<{ league_id: string }>(
          `SELECT s.league_id FROM league_state s JOIN leagues l ON l.id = s.league_id
            WHERE l.archived_at IS NULL AND s.stage = ANY($1) ORDER BY s.updated_at DESC LIMIT $2`,
          [stages, limit],
        )
      ).rows.map((r) => r.league_id),
  });
  // Listen first, unconditionally. This used to await `migrate()`, so a
  // database that refused the connection took the process down with it —
  // Render marked the deploy failed and served nothing at all, which looks
  // from the outside exactly like the server having vanished. It is far more
  // useful to be up and able to say what is wrong.
  server.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`online league server on :${PORT}`);
    warnOfSamplePool();
  });

  // The schema still has to exist before anything works, so this is not
  // optional — but it is recoverable. It retries with backoff rather than
  // trying once: a free-tier Postgres that is waking up refuses the first
  // connection, and a single failed attempt left the server up but unable
  // to serve a single league until someone restarted it.
  // presses whose games were being played when a server stopped, this one's predecessor or another
  const finishOwedPresses = (): void => {
    resumePresses(pressAgain).catch((err: unknown) => console.error("could not look for unfinished presses; retrying next minute", err));
  };
  const migrateWithRetry = (attempt: number): void => {
    migrate()
      .then(() => {
        // eslint-disable-next-line no-console
        console.log("schema ready");
        void scanForCandidates();
        finishOwedPresses();
        // A server woken from sleep has deadlines that passed while it was
        // down; resolve them now rather than a minute after the GM arrived.
        sweep().catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.error("start-up sweep failed; the minute sweep will retry", err);
        });
      })
      .catch((err: unknown) => {
        const wait = Math.min(60_000, 2_000 * 2 ** attempt);
        // eslint-disable-next-line no-console
        console.error(`could not reach the database — retrying in ${wait / 1000}s`, err);
        setTimeout(() => migrateWithRetry(attempt + 1), wait).unref();
      });
  };
  migrateWithRetry(0);

  // A failed sweep is logged and retried next minute. It used to be a
  // fire-and-forget promise, so one dropped database connection (a managed
  // Postgres restarting, a network blip) was an unhandled rejection that took
  // the whole league server down.
  // (one pass at a time per process: a pass that plays block sims can outlast
  // the minute. Correctness across passes and across instances does not rest
  // on this — `sweep` re-checks each deadline under the league's row lock.)
  let sweeping = false;
  const sweeper = setInterval(() => {
    finishOwedPresses();
    if (sweeping) return;
    sweeping = true;
    sweep()
      .catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.error("deadline sweep failed; retrying next minute", err);
      })
      .finally(() => {
        sweeping = false;
      });
  }, 60_000);
  sweeper.unref();
  // the simulating book: idle unless betting can open for a league. A free server is kept awake only while a book is unfinished
  const awake = bettingEnabled() && process.env.RENDER_EXTERNAL_URL ? keepAwake({ url: process.env.RENDER_EXTERNAL_URL }) : null;
  startBookRunner(async (id) => (await bettingAvailability(id)).ok, 5_000, (state) => {
    awake?.note(state);
    void awake?.tick();
  });
  startRewardsRunner(); // fantasy rewards: does nothing unless rewards are approved AND switched on (economy/rewardsRunner.ts)

  // A deploy or a restart sends SIGTERM and, on Render, waits 30 seconds before killing the process.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      clearInterval(sweeper);
      void stopGracefully(server, signal).then((code) => process.exit(code));
    });
  }
}
