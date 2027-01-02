import { applyCoachingMarketHire, applyCoachingMarketPass, checkCoachingMarketHire, coachingMarketOnTheClock, coachingTurnToken, beginCoachingHiring, closeCoachingMarket, coachingMarketOpen, runCoachingCpuTurns, isMarketDelegated, checkMarketDelegation, delegateMarketTurns, resumeMarketTurns } from "./coachingMarket.ts";
import { beginSetupCreation } from "./setupCreationStatus";
/**
 * The one league store: LeagueState + actions. immer-backed.
 *
 * Flow model (post-revision):
 * - `tryAdvance()` applies a *stage* transition once every human GM is ready.
 * - In-season, the hub/bracket readiness gate calls `simulateGameDay()` instead:
 *   it sims the current week/round, stores `pendingGameDay`, and routes to the
 *   Game Day screen. `finishGameDay()` then steps the week / advances the stage.
 * - Non-viewer human GMs are ready by default; the gate only waits on the viewer.
 */
import { chooseGmStrategy } from "./aiGms.ts";
import { budgetFor, spendReport, suggestTargets } from "./scouting.ts";
import { minSalaryM, withLeagueCapFields } from "./capEconomy.ts";
import { syncAiGms } from "./aiGms.ts";
import { setSkip as setSkipFor, type SkipKind } from "./skips.ts";
import { create } from "zustand";
import { lastLeagueId, onOnlineChange } from "./online.ts";
import { persist, type PersistStorage } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

import {
  ROUND_ORDER,
  bracketRounds,
  type ContractOffer,
  type DraftMode,
  type LeagueConfig,
  type LeagueState,
  type Player,
  type Position,
  type TradeAsset,
} from "@/domain";
import { TEAMS } from "@/data/teams";
import { HybridSimulationService } from "@/sim/HybridSimulationService";
import { engineOf, EngineUnavailableError, isEngineUnavailable, type EngineMode } from "@/sim/engineMode";

import {
  applyDraftSetting,
  applySeasonAging,
  createLeague,
  campCuts,
  fillRosterGaps,
  fitDraftedPayrolls,
  forgetOldRetirees,
  leagueSalt,
  normalizePool,
  pruneFreeAgentMarket,
  recomputeTeamRatings,
  trimRosters,
} from "./seed.ts";
import {
  PRESEASON_WEEKS,
  REGULAR_SEASON_WEEKS,
  resolveTransition,
  STAGE_HOME,
} from "./stageMachine.ts";
import {
  type ContractMoveResult,
  endHoldouts,
  exerciseFifthYearOption,
  extendContract,
  franchiseTag,
  restructureContract,
} from "./contracts.ts";
import { promoteFromPracticeSquad } from "./practiceSquad.ts";
import { ensureHotSeat, placeUnemployed, takeNewJob } from "./hotSeat.ts";
import { cleanPlan, type GamePlan } from "./gamePlan.ts";
import { ensureDraftPicks, forgetSpentPicks } from "./draftPicks.ts";
import { formHumansOnlyLeague, humansOnlySchedule, isHumansOnly } from "./leagueFormat.ts";
import { FREE_AGENCY_WINDOW_MESSAGE } from "./transactionWindows.ts";
import { CURRENT_SAVE_VERSION, migrateLeagueSave, upgradeLeagueState } from "./saveMigration.ts";
import {
  applyCoachingPick,
  beginCoachingDraft,
  checkCoachingPick,
  coachingDraftComplete,
  runAiCoachingPicks,
  checkDelegation,
  delegateRemainingPicks,
  isDelegated,
} from "./coachingDraft.ts";
import {
  applyOffer,
  applyPass,
  beginFreeAgencyEvent,
  checkOffer,
  runCpuTurns as runFreeAgencyCpuTurns,
} from "./freeAgencyEvent.ts";
import {
  checkCampSubmission,
  openTrainingCamp,
  runTrainingCamp,
  type TrainingCampPlan,
} from "./trainingCamp.ts";
import {
  beginTradeDeadline,
  PAST_DEADLINE_MESSAGE,
  pastTradeDeadline,
  proposeAtDeadline,
  respondAtDeadline,
  runCpuTurns as runDeadlineTurns,
  skipTurn,
  type DeadlineMove,
} from "./tradeDeadline.ts";
import { markRevealed, markRoundRevealed, markStep, revealedRounds } from "./reveal.ts";
import {
  checkHoodedFigurePayment,
  ensureHoodedFigureEncounters,
  hoodedFigureEncounterFor,
  resolveHoodedFigureEncounter,
} from "./hoodedFigure.ts";
import { generateAiTradeOffers } from "./aiTrades.ts";
import { tradeAccepts } from "./tradeModel.ts";
import { applyRelease, checkRelease, demotePlayer, reconcileCpuTeam } from "./reconciliation.ts";
import { runRepairCheckpoint } from "./rosterRepair.ts";
import { draftClassTilt } from "./draftSupply.ts";
import { classDnaForLeague } from "@/sim/leagueDna";
import { refreshClassProfile } from "./classProfile.ts";
import { compactRetired, trimStoredBoxScores } from "./saveCompaction.ts";
import {
  createAutoBackend,
  createDurableStorage,
  createIndexedDbBackend,
  createLocalStorageBackend,
  type SaveStatus,
} from "./durableSave.ts";
import { archiveSeasonGames, withLeagueArchive } from "./gameHistory.ts";
import { withoutStaleLeagueFields } from "./leagueFields.ts";
import { applyInjuries, clearInjuries, healOneWeek } from "./injuries.ts";
import { rolloverRandomEvents, runCheckpointOnEntry } from "./randomEvents.ts";
import {
  beginContractEvent,
  checkOutOfWindowMove,
  contractEventKindOf,
  contractTurnToken,
  finishContractEvent,
  leaveContractEvent,
  runContractCpuTurns,
  takeContractTurn,
  type ContractTurnMove,
} from "./contractEvents.ts";
import {
  accrueSeasonStats,
  recomputeStandings,
  resetSeasonStats,
} from "./standings.ts";
import {
  applyPick,
  applyTrade,
  checkBid,
  checkCoachHire,
  checkRookieOutcome,
  applyRookieOutcome,
  applyCoachHire,
  checkTrade,
  clearReadiness,
  commitRetirements,
  completeDraft,
  draftThresholdMet,
  faField,
  finalizeSeason,
  finishDraftBoard,
  humanGate,
  toggleDraftTargetFor,
  openStandingMarketFromUndrafted,
  planAutopicks,
  runAiPicks,
  sbWonByHuman,
  advanceBiddingDayOn,
  beginBidding,
  beginDraft,
  signAiDraftPicks,
  signUndraftedAsFreeAgents,
  type Subject,
} from "./rules.ts";
import { posLabel } from "@/util/format";

// the rules live in `rules.ts` so a server can enforce them too; everything
// the app used to import from here still comes from here
export * from "./rules.ts";
export { PRESEASON_WEEKS, REGULAR_SEASON_WEEKS, ROUND_ORDER };

const sim = new HybridSimulationService();

export interface StoreActions {
  /** builds the league instantly (Mock skeleton), then upgrades players/schedule to
   *  real engine data in the background if the adapter is reachable. */
  newLeague: (seed?: number, config?: LeagueConfig, opts?: { discardUnkept?: boolean }) => Promise<void>;
  setConfig: (partial: Partial<LeagueConfig>) => void;
  pickTeam: (gmId: string, teamCode: string) => void;
  setReady: (gmId: string, ready: boolean) => void;
  autoReadyNonViewers: () => void;
  tryAdvance: () => Promise<{ moved: boolean; route: string }>;

  /** in-season: sim this week / round and stage the Game Day screen. */
  simulateGameDay: () => Promise<{ route: string }>;
  /**
   * Single-player shortcut: play the remaining weeks of the current in-season
   * stage by calling `simulateGameDay` then `finishGameDay` — the very same
   * operations "Ready for Game Day" and Game Day's Continue run, one week at a
   * time — and stop the moment the stage changes (the trade-deadline
   * checkpoint, the League Developments reveal, the playoffs). No second
   * simulation model: it only repeats the normal one.
   */
  fastForwardSeason: () => Promise<FastForwardResult>;
  /** Game Day "continue": step the week or advance the stage. */
  finishGameDay: () => Promise<{ route: string }>;

  setReturnTo: (path: string | null) => void;

  startDraft: (mode: DraftMode) => void;
  makePick: (selectedId: string) => void;
  autopickRemaining: () => void;
  toggleDraftTarget: (gmId: string, id: string) => void;
  /** Spend scouting points on rookie prospects (`state/scouting.ts`); returns how many reports were bought. */
  scoutProspects: (team: string, ids: string[] | "needs") => number;

  startBidding: (subject: Subject) => void;
  /** Place/replace this team's bid in the live window. Rejects (changing
   *  nothing) when the offer plus the team's other open bids wouldn't fit
   *  under the cap — see `checkBid`. */
  placeOffer: (subject: Subject, id: string, offer: ContractOffer) => { ok: boolean; reason?: string };
  advanceBiddingDay: (subject: Subject) => void;
  dismissInterstitial: (subject: Subject) => void;

  /** in-season standing FA market: sign a free agent immediately. Rejects
   * (without mutating anything) if the offer's year-1 cap hit doesn't fit
   * the signing team's remaining cap room. */
  signStandingFreeAgent: (playerId: string, offer: ContractOffer) => { ok: boolean; reason?: string };

  /** Reveal saved results through a week. Never simulates. */
  revealThrough: (through: number) => { ok: boolean; reason?: string };
  /** Run this team's training camp. */
  submitTrainingCamp: (plan: TrainingCampPlan) => { ok: boolean; reason?: string };
  /** Commit a hooded-figure payment (0 = decline) and resolve it immediately. */
  submitHoodedFigurePayment: (payment: number) => { ok: boolean; reason?: string };
  /** One trade-deadline turn: propose, skip, accept, deny or counter. */
  deadlineTurn: (move: DeadlineMove) => { ok: boolean; reason?: string };
  /** Reveal the next playoff round to the viewing GM. */
  revealRound: () => { ok: boolean; reason?: string };
  /** Move the viewing GM to the next screen inside this stage. */
  stepForward: (step: string) => { ok: boolean; reason?: string };
  /** Skip (or stop skipping) your own turns in free agency or at the deadline. */
  setSkip: (kind: SkipKind, on: boolean) => { ok: boolean; reason?: string };
  /** One free-agency turn: an offer, or a pass. */
  freeAgencyTurn: (move: {
    playerId?: string;
    salary?: number;
    years?: number;
    /** how the money is spread over the years (contractStructure.ts); absent = flat */
    structure?: "even" | "backloaded" | "frontloaded";
    pass?: boolean;
    turn?: string;
  }) => { ok: boolean; reason?: string };
  /** Take a coach in the coaching fantasy draft. */
  draftCoach: (coachId: string) => { ok: boolean; reason?: string };
  delegateCoaching: () => { ok: boolean; reason?: string };
  /** Hire an out-of-work coach into his role, replacing whoever holds it. */
  hireCoach: (coachId: string) => { ok: boolean; reason?: string };
  /** One turn of the offseason coaching market: a hire or a pass. `turn` pins the click to the turn it was made in. */
  delegateMarket: () => { ok: boolean; reason?: string };
  resumeMarket: () => { ok: boolean; reason?: string };
  coachingMarketTurn: (move: { coachId?: string; pass?: boolean; turn?: string }) => { ok: boolean; reason?: string };
  signRookie: (prospectId: string, teamCode: string) => void;
  releaseRookie: (prospectId: string, teamCode: string) => void;

  /** Record the GM's depth order at one position. Ids are best-first;
   *  anyone left out falls in behind by overall. */
  setDepthOrder: (teamCode: string, position: Position, playerIds: string[]) => void;

  /** Convert base salary to prorated bonus: cheaper now, dearer later. */
  /** A turn in the contract or re-signing window (`state/contractEvents.ts`), or leaving it. */
  contractTurn: (move: (ContractTurnMove | { kind: "finish" | "delegate"; letWalk?: boolean }) & { turn?: string }) => ContractMoveResult;
  restructurePlayer: (playerId: string) => ContractMoveResult;
  /** Add years to a deal at a newly negotiated rate. */
  extendPlayer: (
    playerId: string,
    offer: { baseSalary: number; years: number; guaranteed: number; structure?: "even" | "backloaded" | "frontloaded" },
  ) => ContractMoveResult;
  /** Franchise-tag a player in his final year, or pick up a first-rounder's fifth-year option. */
  /** A fired GM takes a new team (`hotSeat.takeNewJob`). */
  chooseNewJob: (teamCode: string) => { ok: boolean; reason?: string };
  /** Save the viewer's game plan; it applies to games not yet simulated. */
  saveGamePlan: (plan: Partial<GamePlan>) => { ok: boolean };
  /** Choose the viewer's GM identity (before the fantasy draft); it steers their auto-picks and their staff. */
  setGmStrategy: (strategy: string) => { ok: boolean; reason?: string };
  tenderPlayer: (playerId: string, kind: "tag" | "option" | "practiceSquad" | "promote") => ContractMoveResult;

  /** Cut a player from the roster. He goes straight onto the standing free
   *  agent market; his cap hit comes off the books and `releasePenalty`
   *  goes on as dead money (`applyRelease`). */
  releasePlayer: (playerId: string) => void;
  /** Several cuts as one move: each is judged on what the ones before it left, and one refusal refuses them all. */
  releaseBatch: (playerIds: string[]) => { ok: boolean; reason?: string };

  proposeTrade: (toTeam: string, fromPlayerIds: string[], toPlayerIds: string[]) => string;
  /** Answer an offer the league made you. */
  respondToOffer: (tradeId: string, accept: boolean) => { ok: boolean; reason?: string };
  castTradeVote: (tradeId: string, gmId: string, vote: "for" | "against") => void;
  resolveTrade: (tradeId: string) => void;
}

export interface FastForwardResult {
  ok: boolean;
  reason?: string;
  phase?: "PRE" | "REG";
  /** first / last week actually played by this press */
  from?: number;
  to?: number;
  weeksPlayed: number;
  /** the stage the league stopped in, for "what's next" */
  stoppedIn: LeagueState["stage"];
  route: string;
}

/** one fast-forward at a time: a double click returns the run already going */
let fastForwardInFlight: Promise<FastForwardResult> | null = null;
/**
 * One game day is played at a time, whoever asks: "Ready for Game Day", Game Day's Continue and the season shortcut all
 * simulate or step the same week, so two of them overlapping (the second pressed while the first request is still pending)
 * would play and record that week twice. The shortcut holds the lock for its whole run and hands it to the two operations it
 * repeats by setting `shortcutGrant` immediately before calling them (they read it on entry, before their first await).
 */
let gameDayLock: Promise<unknown> | null = null;
let shortcutGrant = false;
function withGameDayLock<T>(busy: T, work: () => Promise<T>): Promise<T> {
  const granted = shortcutGrant;
  shortcutGrant = false;
  if (granted) return work();
  if (gameDayLock) return Promise.resolve(busy);
  const run = work();
  const tracked: Promise<unknown> = run.then(() => undefined, () => undefined).finally(() => {
    if (gameDayLock === tracked) gameDayLock = null;
  });
  gameDayLock = tracked;
  return run;
}

export type Store = LeagueState & StoreActions;

/** What is saved of the store: everything but its functions. */
function partializeLeague(s: Store): Partial<Store> {
  const rest: Partial<Store> = { ...s };
  for (const k of Object.keys(rest) as (keyof Store)[]) {
    if (typeof rest[k] === "function") delete rest[k];
  }
  return rest;
}

/**
 * The save as one JSON string (`{ state, version }`) — the form the app stored in localStorage before
 * IndexedDB, and the form a backup of the store's state takes. For tools that build saves headless (the
 * browser-test fixture builder), where there is no `window` and so nothing persists.
 */
export function leagueSnapshotJson(): string {
  return JSON.stringify({ state: partializeLeague(useStore.getState()), version: CURRENT_SAVE_VERSION });
}

/**
 * Whether the last attempt to write the save failed (localStorage full, or
 * disabled entirely — a private window blocks it). The shell watches this so
 * the player is told rather than losing a dynasty silently.
 */
let saveBroken = false;
const saveWatchers = new Set<(broken: boolean) => void>();
function notifySaveState(): void {
  for (const fn of saveWatchers) fn(saveBroken);
}
export function onSaveStateChange(fn: (broken: boolean) => void): () => void {
  saveWatchers.add(fn);
  fn(saveBroken);
  return () => saveWatchers.delete(fn);
}

/** The newest stored record was unreadable and the generation before it was loaded instead. */
let saveRecoveredAt: number | null | undefined;
const recoveredWatchers = new Set<(at: number | null | undefined) => void>();
export function onSaveRecovered(fn: (at: number | null | undefined) => void): () => void {
  recoveredWatchers.add(fn);
  fn(saveRecoveredAt);
  return () => recoveredWatchers.delete(fn);
}

/**
 * The previous session ended while saves were failing. What loaded is the last write that landed,
 * so anything played after it is gone; this says when that was, once, and until it is dismissed.
 */
let priorFailure: SaveStatus | null = null;
const priorWatchers = new Set<(s: SaveStatus | null) => void>();
export function onPriorSaveFailure(fn: (s: SaveStatus | null) => void): () => void {
  priorWatchers.add(fn);
  fn(priorFailure);
  return () => priorWatchers.delete(fn);
}
export function dismissPriorSaveFailure(): void {
  priorFailure = null;
  for (const fn of priorWatchers) fn(null);
}

/** Has the stored save been read (or found absent) yet? The shell shows nothing of a league before that. */
let hydratedFlag = false;
const hydratedWatchers = new Set<(h: boolean) => void>();
export function onStoreHydrated(fn: (h: boolean) => void): () => void {
  hydratedWatchers.add(fn);
  fn(hydratedFlag);
  return () => hydratedWatchers.delete(fn);
}
function markHydrated(): void {
  if (hydratedFlag) return;
  hydratedFlag = true;
  for (const fn of hydratedWatchers) fn(true);
}

const SAVE_KEY = "nfl-sim-ui.league";
/**
 * An online league's local copy lives apart from the solo dynasty. They
 * shared one key, so opening an online league overwrote the single-player
 * save on this device — gone, with no way back to it.
 */
const ONLINE_SAVE_KEY = "nfl-sim-ui.online-league";
const slotFor = (k: string): string => (k === SAVE_KEY && lastLeagueId() !== null ? ONLINE_SAVE_KEY : k);

// One-time move for devices that played online before the slots split: a
// remembered league means the last session was online, so what's under the
// solo key is that league's copy. Moved rather than copied — leaving it
// would put an online league in the solo slot the day they switch back.
try {
  if (
    typeof window !== "undefined" &&
    lastLeagueId() !== null &&
    window.localStorage.getItem(ONLINE_SAVE_KEY) == null &&
    window.localStorage.getItem(SAVE_KEY) != null
  ) {
    window.localStorage.setItem(ONLINE_SAVE_KEY, window.localStorage.getItem(SAVE_KEY)!);
    window.localStorage.removeItem(SAVE_KEY);
  }
} catch {
  // storage unavailable: nothing to migrate
}
/**
 * The online league's local copy, written at most every half minute and
 * whenever the tab is hidden or closed.
 *
 * Every store change wrote the whole league to storage — ~2MB serialised and
 * stored, ~70ms on a desktop and several times that on a phone — and online
 * every pull is a store change, so a GM watching a draft felt it on each
 * pick. The copy is a convenience (the server holds the league), so it can
 * lag. A solo save is the only copy of a dynasty and is still written at
 * once. A held write is dropped if this device has since left online play,
 * so it can never land in the solo slot.
 */
let flushOnlineCopy: () => void = () => undefined;
function deferOnlineCopy<S>(inner: PersistStorage<S>): PersistStorage<S> {
  let pending: { name: string; value: Parameters<PersistStorage<S>["setItem"]>[1] } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wroteOnline = false;
  const flush = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    const p = pending;
    pending = null;
    if (p && slotFor(p.name) === ONLINE_SAVE_KEY) void inner.setItem(p.name, p.value);
  };
  flushOnlineCopy = flush;
  // (guarded: tests run this against a bare stand-in for `window`)
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", flush);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) flush();
    });
  }
  return {
    getItem: (name) => inner.getItem(name),
    removeItem: (name) => {
      pending = null;
      return inner.removeItem(name);
    },
    setItem: (name, value) => {
      if (slotFor(name) !== ONLINE_SAVE_KEY) {
        pending = null;
        wroteOnline = false; // the next online league's first write is immediate again
        return inner.setItem(name, value);
      }
      pending = { name, value };
      // The first write of this copy in a page session goes straight through: a league joined a moment ago
      // must be on disk if the page is reloaded (or the server is down) before the half-minute is up.
      if (!wroteOnline) {
        wroteOnline = true;
        flush();
        return;
      }
      if (!timer) timer = setTimeout(flush, 30_000);
    },
  };
}

/** Where a save that failed to parse is copied before anything can overwrite it. */
const CORRUPT_BACKUP_KEY = `${SAVE_KEY}.corrupted-backup`;

/**
 * Whether the save on this device exists but could not be read back — bad
 * JSON, most likely from a browser crash mid-write or a hand-edited value.
 *
 * Loading a save must never fail silently: without this, `persist` swallows
 * the parse error, hydrates the store from its own fresh initial state, and
 * says nothing — a dynasty that looked lost only *looked* lost, right up
 * until the next autosave, which would have quietly overwritten the one copy
 * of it that still existed with that fresh empty state. `onRehydrateStorage`
 * below backs the raw string up to `CORRUPT_BACKUP_KEY` the moment the parse
 * fails, before any further write can touch it, and the shell surfaces this
 * flag instead of pretending the fresh state the player is now looking at
 * was always what was there.
 */
let saveCorrupted = false;

const hasWindow = typeof window !== "undefined";
const durable = createDurableStorage<Partial<Store>>({
  slotFor,
  statusStorage: () => window.localStorage,
  backend: createAutoBackend(
    hasWindow && window.indexedDB ? createIndexedDbBackend(window.indexedDB, { storage: () => window.localStorage }) : null,
    createLocalStorageBackend({
      storage: () => window.localStorage,
      // room for a save that doesn't fit: the old corrupted-save copy goes first, then (for a solo
      // save) the online copy, which the server holds anyway
      evictKeys: (slot) => (slot === ONLINE_SAVE_KEY ? [CORRUPT_BACKUP_KEY] : [CORRUPT_BACKUP_KEY, ONLINE_SAVE_KEY]),
      damagedKey: () => CORRUPT_BACKUP_KEY,
    }),
  ),
  onBroken: (broken) => {
    saveBroken = broken;
    notifySaveState();
  },
  onRecovered: ({ savedAt }) => {
    saveRecoveredAt = savedAt ?? null;
    for (const fn of recoveredWatchers) fn(saveRecoveredAt);
  },
  onPriorFailure: (st) => {
    priorFailure = st;
    for (const fn of priorWatchers) fn(st);
  },
});

/** Write whatever is waiting to be saved, now. True when the save is current and the last write landed. */
export function flushSave(): Promise<boolean> {
  flushOnlineCopy(); // an online league's copy is held back up to 30 s; "now" means now
  return durable.flush();
}
// Browser tests (and anyone debugging) can ask the page to finish its writes before they read storage.
if (hasWindow) (window as unknown as { __nflSimFlushSave?: () => Promise<boolean> }).__nflSimFlushSave = flushSave;

/**
 * A dynasty worth keeping a copy of before it is replaced: one that has left setup or has seasons on record.
 * (A league still at setup is empty, and must never replace the recovery copy of a real one.)
 */
export const worthKeeping = (s: Pick<LeagueState, "stage" | "history">): boolean => s.stage !== "setup" || (s.history?.length ?? 0) > 0;

/**
 * Keep the current solo dynasty in `<slot>#undo` — a record no autosave or reset ever writes — before it is replaced
 * (a new dynasty, or restoring another one). "kept": a verified copy exists. "nothing": there was nothing worth
 * keeping (or this device is in an online league, whose server holds the league). "failed": a copy could not be made.
 */
export async function keepCurrentDynasty(): Promise<"kept" | "nothing" | "failed"> {
  // no browser storage at all (a headless run): nothing is persisted, so there is no save to protect
  if (!hasWindow || lastLeagueId() !== null) return "nothing";
  if (!worthKeeping(useStore.getState())) return "nothing";
  return (await durable.archive(SAVE_KEY)) ? "kept" : "failed";
}
/** The dynasty kept by {@link keepCurrentDynasty}, as the persisted envelope, or null. */
export const readKeptDynasty = () => durable.readUndo(SAVE_KEY);
/** Make the kept dynasty the live save, all-or-nothing; the dynasty being left takes its place when it is worth keeping. */
export async function swapKeptDynasty(): Promise<{ done: boolean; swapped: boolean }> {
  const swapped = lastLeagueId() === null && worthKeeping(useStore.getState());
  return { done: await durable.swap(SAVE_KEY, swapped), swapped };
}

/**
 * A new league was not started because the dynasty it would replace could not be kept (storage full or refusing
 * writes). The shell says so and offers to download a backup or to go ahead anyway.
 */
let resetRefused: { seed: number; config: LeagueConfig | undefined } | null = null;
const resetRefusedWatchers = new Set<(r: { seed: number; config: LeagueConfig | undefined } | null) => void>();
function setResetRefused(r: typeof resetRefused): void {
  resetRefused = r;
  for (const fn of resetRefusedWatchers) fn(r);
}
export function onResetRefused(fn: (r: { seed: number; config: LeagueConfig | undefined } | null) => void): () => void {
  resetRefusedWatchers.add(fn);
  fn(resetRefused);
  return () => resetRefusedWatchers.delete(fn);
}
export const dismissResetRefused = (): void => setResetRefused(null);
export const saveStatus = (): SaveStatus => durable.status();
export const saveBackendKind = (): string => durable.backend.kind;
export const lastSaveError = (): string | null => durable.lastError();
/** Team codes a person is actually playing, for the CPU sweeps to stop on. */
/**
 * A turn-based event can finish with nobody left to act: every human skipped
 * it, or the last one passed. That is a stage change, not a prompt.
 */
function settleTurnEvents(s: LeagueState): void {
  for (let i = 0; i < 3; i++) {
    const from = s.stage;
    const marketDone = (from === "freeAgency" || from === "midseasonFreeAgency") && !!s.freeAgencyEvent?.complete;
    const deadlineDone = from === "tradeDeadline" && !!s.tradeDeadline?.done;
    const coachingDone = from === "coachingHiring" && !!s.coachingMarket?.hiring?.complete;
    const contractsDone = !!contractEventKindOf(from) && !!s.contractEvent?.complete;
    if (!marketDone && !deadlineDone && !coachingDone && !contractsDone) return;
    const t = resolveTransition(s, {});
    applyStageEntry(s, from, t.stage);
    s.stage = t.stage;
    s.week = t.week;
    clearReadiness(s);
  }
}

function humanTeamsOf(s: LeagueState): Set<string> {
  return new Set(s.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
}

/**
 * Finish a player draft that nobody owes a pick in any more, and move the league on: every GM has made the picks
 * the league's settings ask for, or the CPU teams have taken the rest of the board. A no-op otherwise.
 */
function settleDraft(s: LeagueState): void {
  const d = s.draft;
  if (!d) return;
  const boardDone = d.currentPickIndex >= d.pickOrder.length;
  if (!boardDone && !draftThresholdMet(s)) return;
  if (!boardDone) completeDraft(s);
  const t = resolveTransition(s, {});
  applyStageEntry(s, s.stage, t.stage);
  s.stage = t.stage;
  s.week = t.week;
  clearReadiness(s);
}

/**
 * Everything a stage does on the way in, in one place.
 *
 * There are two ways the league changes stage — `tryAdvance` for the gated
 * offseason stages, `finishGameDay` for the in-season ones — and they used
 * to carry different halves of this list. Every stage whose screen refuses
 * to work until its own state exists (the coaching draft's board, the
 * deadline's turn order, free agency's five rounds) therefore worked when
 * reached one way and dead-ended when reached the other: the trade deadline
 * is entered from the regular season, i.e. through `finishGameDay`, so a
 * league arrived at week 10 to "The deadline hasn't opened yet" and a screen
 * with no controls on it at all.
 *
 * Online has always had exactly one of these (`phases.ts`'s
 * `onStageEntered`) and does not have the matching bugs. This is that, for
 * the store: both paths call it, so a stage's opening logic cannot depend on
 * which door the league came through.
 */
function applyStageEntry(s: LeagueState, from: string, to: string): void {
  // (runs before `s.stage` changes) a draft leaves with its board full, and a contract window with every turn played
  finishDraftBoard(s);
  finishContractEvent(s);
  // random events: a checkpoint is rolled once, as its stage opens and before the games it
  // affects are played; stored, so entering the stage again reads the same events back
  runCheckpointOnEntry(s, from, to);
  // whoever the people took, the CPU teams each have a GM
  syncAiGms(s);
  // leaving setup in a humans-only league → the league becomes the GMs' teams
  // plus the fewest CPU teams that make it even; every other franchise goes
  if (from === "setup" && isHumansOnly(s)) {
    formHumansOnlyLeague(s);
    // the franchises that just went had CPU GMs; they go back to the pool
    syncAiGms(s);
  }

  // the owners review each human GM's job after the season; whoever is still
  // unemployed as the stage closes takes the worst job on offer
  if (to === "offseasonHotSeat") ensureHotSeat(s);
  if (from === "offseasonHotSeat") {
    placeUnemployed(s);
    recomputeTeamRatings(s);
  }

  // the offseason coaching market: candidates arrive as the window opens, and
  // it closes (humans' fallbacks, CPU hires) however the league leaves it
  if (to === "coachingHiring") {
    beginCoachingHiring(s);
    runCoachingCpuTurns(s, humanTeamsOf(s));
  }
  if (from === "coachingHiring" || to === "trainingCamp" || to === "preseason") {
    if (coachingMarketOpen(s)) {
      closeCoachingMarket(s);
      recomputeTeamRatings(s);
    }
  }

  // training camp: this season's camp, and every CPU team runs theirs as it
  // opens (online always did; locally the CPU teams never trained at all)
  if (to === "trainingCamp") openTrainingCamp(s, humanTeamsOf(s));
  // the fantasy draft filled every roster, and there was no year-one market to
  // wait on: the fill it queued has nothing to do
  if (from === "coachingDraftSummary" && to === "trainingCamp") s.rosterFillPending = false;

  // leaving the fantasy draft → undrafted players seed the standing FA
  // market, then every team is brought up to a full 53 (20 rounds only
  // hands each team 20 players)
  // Every player the fantasy draft passed over opens year-one free agency:
  // the roster fill waits until that market has closed (freeAgencySummary),
  // instead of spending the undrafted on depth before anyone could bid.
  if (from === "fantasyDraft" && to === "fantasyDraftSummary") {
    openStandingMarketFromUndrafted(s);
    fitDraftedPayrolls(s);
    s.rosterFillPending = true;
  }

  // Leaving the draft summary for free agency — which is where the rookie
  // signings step now lives (Change 13). The CPU teams sign their classes
  // and every undrafted prospect goes to the market, before it opens. This
  // used to hang only off the retired `offseasonSignings` stage below, which
  // the league no longer enters: every CPU draft class vanished, every year.
  // this season's draft is over: its picks are spent and leave the ledger
  // now, not at the rollover — they sat on every trade screen until then,
  // "projected #19" for a pick already used
  if (from === "offseasonDraft") forgetSpentPicks(s, s.season + 1);
  // the same idempotent fixes the league server applies on every read. Judged by the stage being entered: at the
  // season rollover the year has already turned while the stage has not, and judging by the old one deleted the new
  // year's picks, so every pick traded for that draft went back to its original team
  upgradeLeagueState(s, to as LeagueState["stage"]);

  if (from === "offseasonDraftSummary" && to === "freeAgency") {
    signAiDraftPicks(s);
    signUndraftedAsFreeAgents(s);
  }

  // leaving rookie signings → the AI teams put their own classes under
  // contract, then every roster is cut back to legal before the market
  // opens. Without it the AI never signs its draft class and nobody trims,
  // and every team walks into the next season over the cap and the limit.
  if (from === "offseasonSignings" && to === "offseasonDepthChart") {
    signAiDraftPicks(s);
    trimRosters(s);
  }

  // Hard stop before the season: free agency is optional, so a team can
  // reach this point still short. Nobody takes the field without a full,
  // position-legal roster.
  // Once, on the way in: the gate is the last chance to field a legal roster before camp ends, not a weekly chore.
  // Online runs it the same way (`onStageEntered`: `from !== "preseason"`); stepping from one preseason week to the
  // next re-entered it here, after the previous week's injuries, and cut an injured-reserve player as "surplus" the
  // moment the staff had signed his replacement (repair counts injured reserve as no spot and no body, this trim
  // counted him as both). The staff's own weekly repair (`runRepairCheckpoint`, below) still runs on every entry.
  if (to === "preseason" && from !== "preseason") {
    campCuts(s);
    fillRosterGaps(s, { lateMarket: true });
  }

  // The league goes shopping at the two moments it would: the day the
  // season ends, and the week of the deadline. Seeded on the stage, so an
  // offer can't be rerolled by bouncing off the screen.
  if (to === "offseasonRetirement" || to === "offseasonDepthChart") {
    const fresh = generateAiTradeOffers(s, to === "offseasonRetirement" ? 1 : 2, 1);
    for (const offer of fresh) {
      // never offer a deal the offering team couldn't honour — an AI that
      // proposes something it can't fit under its own cap looks incompetent,
      // and it wastes the GM's decision
      if (!checkTrade(s, offer).ok) continue;
      if (!s.trades.some((x) => x.id === offer.id)) s.trades.push(offer);
    }
  }

  // leaving retirement review → actually retire the players it showed
  if (from === "offseasonRetirement" && (to === "offseasonDraftPrep" || to === "offseasonContracts" || to === "offseasonDraft")) {
    commitRetirements(s);
  }

  // the contract window, then re-signing: CPU teams ahead of the first human take their turns straight away
  const contractKind = contractEventKindOf(to);
  if (contractKind && from !== to) {
    beginContractEvent(s, contractKind);
    // the destination, not `s.stage`: the callers set the stage only after this returns
    runContractCpuTurns(s, humanTeamsOf(s));
  }

  // the catch-up mechanic's offer, generated once per eligible human GM the
  // moment the stage opens — never regenerated on a later visit
  // (idempotent; on the depth chart too, for the seasons the encounter stage
  // is skipped — it is also where last season's bargains end)
  if (to === "hoodedFigureEncounter" || to === "offseasonDepthChart") ensureHoodedFigureEncounters(s);

  // The cap and the roster limit come back here, and the CPU teams sort
  // themselves out on the way in — the same block online's onStageEntered
  // runs. Solo never did, and a market that deliberately suspends both
  // limits leaves a lot behind: measured at this point in a stock dynasty,
  // 18 of the 31 CPU teams were over the roster limit and 5 over the cap.
  // They stayed that way until the blanket trim much later in the offseason,
  // so in the meantime League Rosters showed illegal squads and those teams
  // could not take a trade, because `checkTrade` reads the same cap.
  if (to === "freeAgencySummary" && s.rosterFillPending) {
    const humans = humanTeamsOf(s);
    const had = new Set(Object.values(s.players).filter((p) => humans.has(p.nfl_team) && !p.free_agent).map((p) => p.id));
    fillRosterGaps(s, { spareGmRosters: true });
    s.rosterFillPending = false;
    const byTeam: Record<string, string[]> = {};
    for (const p of Object.values(s.players).sort((a, b) => b.overall - a.overall)) {
      if (!humans.has(p.nfl_team) || p.free_agent || had.has(p.id)) continue;
      (byTeam[p.nfl_team] ??= []).push(`${p.name} (${posLabel(p.position)} ${p.overall})`);
    }
    s.staffFill = { season: s.season, byTeam };
  }
  if (to === "freeAgencySummary" || to === "midseasonFreeAgencySummary") {
    const humans = humanTeamsOf(s);
    for (const code of Object.keys(s.teams)) {
      if (!humans.has(code)) reconcileCpuTeam(s, code);
    }
  }
  // the staff fills any positional hole before a block of games is played, for every team
  // (state/rosterRepair.ts; a no-op unless `to` is a checkpoint and no market is open)
  runRepairCheckpoint(s, to as LeagueState["stage"]);

  // the twelve-round coaching board opens with the stage; without this
  // `s.coachingDraft` stayed null and the screen sat on "One moment."
  if (to === "coachingDraft" && !s.coachingDraft) {
    beginCoachingDraft(s);
    runAiCoachingPicks(s, humanTeamsOf(s));
  }

  // the deadline builds its order from the week 1-9 standings and runs
  // itself forward until a human is on the clock
  // the deadline is the last day a holdout can report and still have the
  // season count toward free agency; every one of them does
  if (to === "tradeDeadline") endHoldouts(s);
  if (to === "tradeDeadline" && !s.tradeDeadline) {
    beginTradeDeadline(s);
    runDeadlineTurns(s);
  }

  // Both five-round markets open with their stage, and the CPU teams ahead
  // of the first human take their turns straight away. The saved event is
  // cleared rather than resumed: each is a different five rounds, with an
  // order recalculated from current roster strength and a pool that has
  // moved on, and reusing the old one would reopen its offers.
  if ((to === "freeAgency" && from !== "freeAgency") || (to === "midseasonFreeAgency" && from !== "midseasonFreeAgency")) {
    s.freeAgencyEvent = null;
    // the destination, not `s.stage`: the callers set the stage only after this returns
    beginFreeAgencyEvent(s, to === "midseasonFreeAgency" ? "midseason" : "offseason");
    runFreeAgencyCpuTurns(s, humanTeamsOf(s));
  }
}

const corruptWatchers = new Set<(corrupted: boolean) => void>();
function notifyCorruptState(): void {
  for (const fn of corruptWatchers) fn(saveCorrupted);
}
export function onSaveCorrupted(fn: (corrupted: boolean) => void): () => void {
  corruptWatchers.add(fn);
  fn(saveCorrupted);
  return () => corruptWatchers.delete(fn);
}

/**
 * The engine-backed dynasty could not reach the engine. The save is untouched (every simulator call happens
 * before any state change); the shell shows this with a Retry button, and the move is simply not made.
 */
let engineIssue: string | null = null;
/** the dynasty is an old save with no recorded simulator: besides Retry, the player may choose the Mock */
let engineChoice = false;
const engineIssueWatchers = new Set<(msg: string | null) => void>();
const engineChoiceWatchers = new Set<(needed: boolean) => void>();
function setEngineIssue(msg: string | null, choice = false): void {
  if (choice !== engineChoice) {
    engineChoice = choice;
    for (const fn of engineChoiceWatchers) fn(choice);
  }
  if (msg === engineIssue) return;
  engineIssue = msg;
  for (const fn of engineIssueWatchers) fn(msg);
}
export function onEngineChoice(fn: (needed: boolean) => void): () => void {
  engineChoiceWatchers.add(fn);
  fn(engineChoice);
  return () => engineChoiceWatchers.delete(fn);
}
/**
 * The player's explicit decision for an old save that never recorded its simulator and cannot be inferred: play it on
 * the Mock. Recorded on the save, so it is never changed afterwards. Does nothing on a save that already has one.
 */
export function chooseMockForThisDynasty(): boolean {
  if (engineOf(useStore.getState())) return false;
  useStore.setState({ simEngine: "mock" } as never);
  setEngineIssue(null);
  return true;
}
/** A notice belongs to the dynasty that met it: whatever replaces that dynasty (new, restored) starts without it. */
export function clearEngineIssue(): void {
  setEngineIssue(null);
  setEngineUpgrade(null);
}
export function onEngineIssue(fn: (msg: string | null) => void): () => void {
  engineIssueWatchers.add(fn);
  fn(engineIssue);
  return () => engineIssueWatchers.delete(fn);
}
/** Ask the engine whether it is back. True clears the notice; the player then repeats the move they made. */
export async function retryEngine(): Promise<boolean> {
  const ok = await sim.engineReachable();
  if (ok) setEngineIssue(null);
  return ok;
}
/**
 * The saved dynasty was played on a different engine build than the one now loading. Play is held until the player
 * confirms the upgrade (`confirmEngineUpgrade`); nothing is played or changed meanwhile.
 */
export interface EngineUpgrade {
  /** the version the dynasty has been played on */
  from: string;
  /** the version that is loading now */
  to: string;
}
let engineUpgrade: EngineUpgrade | null = null;
const engineUpgradeWatchers = new Set<(u: EngineUpgrade | null) => void>();
function setEngineUpgrade(u: EngineUpgrade | null): void {
  if (u?.from === engineUpgrade?.from && u?.to === engineUpgrade?.to) return;
  engineUpgrade = u;
  for (const fn of engineUpgradeWatchers) fn(u);
}
export function onEngineUpgrade(fn: (u: EngineUpgrade | null) => void): () => void {
  engineUpgradeWatchers.add(fn);
  fn(engineUpgrade);
  return () => engineUpgradeWatchers.delete(fn);
}
/** The player accepted the upgrade: the dynasty now belongs to the new engine, and the held move can be made. */
export function confirmEngineUpgrade(): boolean {
  if (!engineUpgrade) return false;
  const to = engineUpgrade.to;
  useStore.setState({ simEngineVersion: to } as never);
  setEngineUpgrade(null);
  return true;
}
/** Why play is held right now, in words, or null; used where a loop has to say why it stopped. */
const holdReason = (): string | null =>
  engineUpgrade ? "The game engine has been updated since this dynasty was last played. Confirm the upgrade to carry on." : engineIssue;

/**
 * Before an engine-backed dynasty moves: is the engine now loading the one it has been played on? A dynasty with no
 * recorded version (it predates the field, or was built against a developer's local adapter) is not held: its
 * earlier engine cannot be known, so the current one is recorded and the move goes ahead. A recorded version that
 * differs holds the move for the player's confirmation. Older engine builds are not kept, so there is no staying put.
 */
async function engineVersionAllows(): Promise<boolean> {
  const s = useStore.getState();
  if (engineOf(s) !== "engine") return true;
  let current: string | undefined;
  try {
    // a save that names a build is never carried on by an engine that can't be named
    current = await sim.engineVersion(!s.simEngineVersion);
  } catch (e) {
    // the engine could not start: the same notice (with Retry) as any other step that needs it
    throw new EngineUnavailableError("starting the engine", e);
  }
  if (!current) return true;
  const saved = s.simEngineVersion;
  if (!saved) {
    useStore.setState({ simEngineVersion: current } as never);
    return true;
  }
  if (saved === current) {
    setEngineUpgrade(null);
    return true;
  }
  setEngineUpgrade({ from: saved, to: current });
  return false;
}

/** Runs a simulator step; an unreachable engine becomes a notice and `onDown` instead of a half-made move or a crash. */
async function engineStep<T, D>(work: () => Promise<T>, onDown: D): Promise<T | D> {
  try {
    if (!(await engineVersionAllows())) return onDown;
    const out = await work();
    setEngineIssue(null);
    return out;
  } catch (e) {
    if (isEngineUnavailable(e)) {
      setEngineIssue(e.message, e.undecided === true);
      return onDown;
    }
    throw e;
  }
}
/** The simulator to fix on a dynasty that has not chosen one, after a step that actually called it. */
const lockedTo = (s: { simEngine?: EngineMode | undefined; games: LeagueState["games"] }): EngineMode | undefined =>
  s.simEngine ?? sim.lastSource;

/** The stage move under way, if any — see `tryAdvance`. */
let advanceInFlight: Promise<{ moved: boolean; route: string }> | null = null;

export const useStore = create<Store>()(
  persist(
    immer((set, get) => ({
      // a random seed: with the default of 1 every fresh league drew the same
      // fantasy-draft order (Minnesota first, every time)
      ...createLeague(Date.now() % 100_000),

      newLeague: async (seed = Date.now() % 100000, config, opts) => {
        // Observe initialization for the UI without changing generation or saved state.
        const finishCreating = beginSetupCreation();
        try {
        // a notice about the dynasty being replaced says nothing about the new one (which tries the engine afresh)
        clearEngineIssue();
        // The dynasty being replaced is kept first, in a place the new league's autosaves cannot reach. (The header
        // button asks for this itself, ahead of its confirmation, and refuses to go on without it; any other caller
        // gets the same best-effort copy.)
        const kept = await keepCurrentDynasty();
        if (kept === "failed" && !opts?.discardUnkept) {
          // nothing has been replaced: the dynasty on screen is still the saved one
          setResetRefused({ seed, config });
          return;
        }
        setResetRefused(null);
        // instant, Mock-backed skeleton — always playable, never blocks on the network
        // `scouting` is cleared explicitly: set() merges, and a ledger left from the dynasty being replaced would score this league's prospects (ids repeat by year)
        set(() => withoutStaleLeagueFields({ ...createLeague(seed, config), scouting: undefined }) as Store);
        try {
          // a League DNA league already has its players: the adapter's real pool would replace them
          const fictional = !!get().dna;
          const [pool, schedule, coachList] = await Promise.all([
            fictional ? Promise.resolve(null) : sim.generateInitialPool(seed, "realRosters"),
            sim.generateSchedule(seed, TEAMS.map((t) => t.code)),
            sim.generateCoachMarket(seed),
          ]);
          // The simulator is fixed here, for the life of this dynasty: the real engine only if everything it
          // was built from came from the adapter, otherwise the Mock — and never the other way round later.
          const built: EngineMode =
            sim.sourceOf("schedule") === "engine" && sim.sourceOf("coach market") === "engine" && (fictional || sim.sourceOf("pool") === "engine")
              ? "engine"
              : "mock";
          // the browser engine's version, so a later build of it is noticed; none when only the local adapter answered
          const builtOn = built === "engine" ? await sim.engineVersion().catch(() => undefined) : undefined;
          set((s) => {
            s.simEngine = built;
            s.simEngineVersion = builtOn;
            // the engine pool arrives unowned and unpaid — see `normalizePool`
            if (pool) {
              normalizePool(pool, s.config.fantasyDraft, seed);
              const players: Record<string, Player> = {};
              for (const p of pool) players[p.id] = p;
              s.players = players;
              s.standingFreeAgents = pool.filter((p) => p.free_agent).map((p) => p.id);
            } else {
              s.standingFreeAgents = Object.values(s.players).filter((p) => p.free_agent).map((p) => p.id);
            }
            // a humans-only league makes its own round robin when setup
            // closes; this NFL slate is only a placeholder until then
            if (!(isHumansOnly(s) && s.stage !== "setup")) s.schedule = schedule;
            const coaches: Store["coaches"] = {};
            for (const c of coachList) {
              c.team = null;
              c.contract = null;
              coaches[c.id] = c;
            }
            s.coaches = coaches;
            recomputeTeamRatings(s);
          });
        } catch (err) {
          // HybridSimulationService already falls back to Mock internally on its
          // own — this only trips on a genuinely unexpected error, and the Mock
          // skeleton set above already leaves the league fully playable.
          // eslint-disable-next-line no-console
          console.error("newLeague: real-data upgrade failed", err);
        }
        } finally { finishCreating(); }
      },

      setConfig: (partial) =>
        set((s) => {
          Object.assign(s.config, partial);
          // a humans-only league has no NFL rosters to inherit
          if (isHumansOnly(s)) s.config.fantasyDraft = true;
          // the pool was made under the old setting: make it match the new one
          if (s.stage === "setup" && partial.fantasyDraft != null) applyDraftSetting(s);
          if (s.stage === "setup" && partial.humanGmCount != null) {
            const fresh = createLeague(1, s.config);
            s.gms = fresh.gms.map((g) => s.gms.find((x) => x.id === g.id) ?? g);
            s.teams = fresh.teams;
            // only humans' teams are human-controlled — the rival GMs are CPU,
            // and `aiControlledTeams` (who bids in the offseason market) reads
            // this; `createLeague` makes the same distinction
            for (const g of s.gms) {
              if (g.isHuman && g.teamCode && s.teams[g.teamCode]) {
                s.teams[g.teamCode]!.controlledBy = { kind: "human", gmId: g.id };
              }
            }
            s.readiness = Object.fromEntries(s.gms.map((g) => [g.id, g.id !== s.viewerGmId]));
            s.aiGms = fresh.aiGms;
            syncAiGms(s);
          }
        }),

      pickTeam: (gmId, teamCode) =>
        set((s) => {
          for (const code of Object.keys(s.teams)) {
            const c = s.teams[code]!.controlledBy;
            if (c.kind === "human" && c.gmId === gmId) s.teams[code]!.controlledBy = { kind: "ai" };
          }
          const g = s.gms.find((x) => x.id === gmId);
          if (g) g.teamCode = teamCode;
          s.teams[teamCode]!.controlledBy = { kind: "human", gmId };
          syncAiGms(s);
        }),

      setReady: (gmId, ready) => set((s) => { s.readiness[gmId] = ready; }),

      autoReadyNonViewers: () =>
        set((s) => {
          for (const g of s.gms) if (g.isHuman && g.id !== s.viewerGmId) s.readiness[g.id] = true;
        }),

      setReturnTo: (path) => set((s) => { s.returnTo = path; }),

      tryAdvance: () => {
        // One at a time. Each call reads the league before awaiting the
        // engine and applies the move after, so two that overlapped — a
        // readiness gate's auto-advance and a second press, or two gates on
        // the page — both applied it: the season rolled over twice and every
        // player aged two years in one offseason.
        if (advanceInFlight) return advanceInFlight;
        const step = async (): Promise<{ moved: boolean; route: string }> => {
          const before = get();
          if (!humanGate(before)) return { moved: false, route: STAGE_HOME[before.stage] };

          // resolved once, ahead of the producer, so the async pieces (a
          // season-rollover's new schedule, seeding the playoff bracket) can be
          // awaited outside it — immer producers must stay synchronous.
          const t = resolveTransition(before, { humanGmWonSuperBowl: sbWonByHuman(before) });
          const prepared = await engineStep(async () => {
            const sched = t.seasonRollover
              ? isHumansOnly(before)
                ? humansOnlySchedule({ teams: before.teams, season: before.season + 1 })
                : await sim.generateSchedule(before.season + 1, Object.keys(before.teams), engineOf(before) ?? "ask")
              : null;
            const br = t.stage === "playoffs" && !before.bracket ? await sim.seedBracket(before) : null;
            return { sched, br };
          }, null);
          // the engine is down: nothing has been changed, so the move is simply not made
          if (!prepared) return { moved: false, route: STAGE_HOME[before.stage] };
          const { sched: newSchedule, br: newBracket } = prepared;
          const lock = (newSchedule && !isHumansOnly(before)) || newBracket ? lockedTo(before) : undefined;

          set((s) => {
            if (lock && !s.simEngine) s.simEngine = lock;
            if (newBracket && !s.bracket) s.bracket = newBracket;
            if (t.resetStats) resetSeasonStats(s);

            if (t.seasonRollover) {
              finalizeSeason(s);
              archiveSeasonGames(s); // last season's games stay reachable (tagged with the season they were played in)
              s.season += 1;
              rolloverRandomEvents(s); // last year's modifiers go, reputation fades a quarter
              s.bracket = null;
              // Last season's deadline has to go with it: the stage machine only
              // opens a deadline when there isn't one, so leaving it here meant
              // every season after the first skipped the trade deadline and the
              // midseason market entirely.
              s.tradeDeadline = null;
              s.games = [];
              s.draft = null;
              s.draftTargets = {};
              s.freeAgency = null;
              s.coachingHire = null;
              s.trades = [];
              s.rookieOutcomes = {};
              s.pendingGameDay = null;
              forgetSpentPicks(s, s.season); // this draft has happened
              ensureDraftPicks(s, s.season); // and two more are now tradeable
              clearInjuries(s); // an offseason outlasts any injury
              pruneFreeAgentMarket(s); // careers that stopped going anywhere end
              compactRetired(s);
              forgetOldRetirees(s); // and a save file shouldn't carry them forever
              applySeasonAging(s, s.season); // OQ-4: age + overall/attribute drift for every active player
              fillRosterGaps(s); // nobody starts a season unable to field a legal lineup
              s.draftClass = sim.generateDraftClass(s.season + leagueSalt(s), s.season, draftClassTilt(s), classDnaForLeague(s.dna, s.season));
              refreshClassProfile(s);
              for (const code of Object.keys(s.teams)) {
                const team = s.teams[code]!;
                team.wins = team.losses = team.ties = 0;
                team.pointsFor = team.pointsAgainst = 0;
                team.playoffSeed = 0;
              }
              s.schedule = newSchedule!;
            }

            applyStageEntry(s, s.stage, t.stage);

            s.stage = t.stage;
            s.week = t.week;
            s.returnTo = null;
            clearReadiness(s);
            s.stageDeadlineAt = null;
            recomputeTeamRatings(s);
          });

          // Camp results are already on screen as a step inside training camp,
          // and the results stage after it showed the same button on the same
          // page again — the first press looked like it did nothing. Online
          // carries straight on (`readyUp`); so does this.
          if (before.stage === "trainingCamp" && get().stage === "trainingCampResults") {
            get().setReady(get().viewerGmId, true);
            get().autoReadyNonViewers();
            const next = await step();
            // the first move happened either way
            if (next.moved) return next;
          }

          // every human may have skipped the market or the deadline this arrival opened
          set((s) => settleTurnEvents(s));
          return { moved: true, route: STAGE_HOME[get().stage] };
        };
        advanceInFlight = step().finally(() => {
          advanceInFlight = null;
        });
        return advanceInFlight;
      },

      simulateGameDay: () => withGameDayLock({ route: "/hub" }, async () => {
        const before = get();
        // the async pieces (real game sim / real playoff round over HTTP)
        // resolved ahead of the producer, same reasoning as tryAdvance —
        // immer producers stay sync.
        const playoffRoundToPlay = before.stage === "playoffs" ? (before.bracket?.currentRound ?? "WC") : null;
        const played = await engineStep(async () => {
          const r =
            before.stage === "preseason" || before.stage === "regularSeason"
              ? await sim.simulateWeek(before, before.week, before.stage === "preseason" ? "PRE" : "REG")
              : null;
          const b = playoffRoundToPlay ? await sim.simulatePlayoffRound(before, playoffRoundToPlay) : null;
          return { r, b };
        }, null);
        // the engine is down: no game was played and nothing was changed
        if (!played) return { route: "/hub" };
        const { r: results, b: newBracket } = played;
        const lock = results || newBracket ? lockedTo(before) : undefined;

        set((s) => {
          if (lock && !s.simEngine) s.simEngine = lock;
          if (results) {
            const viewerTeam = s.gms.find((g) => g.id === s.viewerGmId)?.teamCode;
            const phase = s.stage === "preseason" ? "PRE" : "REG";
            s.games.push(...results);
            applyInjuries(s, results, s.season);
            if (phase === "REG") {
              accrueSeasonStats(s, results);
              recomputeStandings(s);
            }
            // stats are in; only the humans' games keep their player lines
            trimStoredBoxScores(results, humanTeamsOf(s));
            const viewerGame = results.find(
              (g) => g.homeTeam === viewerTeam || g.awayTeam === viewerTeam,
            );
            s.pendingGameDay = {
              phase,
              week: s.week,
              gameIds: results.map((g) => g.id),
              viewerGameId: viewerGame?.id ?? null,
            };
          } else if (newBracket && playoffRoundToPlay) {
            // the round's games arrive with the bracket, with the same box
            // scores and injuries a regular-season week's do: a playoff game is
            // the same simulation, stored the same way
            const { playedGames, ...bracket } = newBracket;
            s.bracket = bracket;
            const games = playedGames ?? [];
            const viewerTeam = s.gms.find((g) => g.id === s.viewerGmId)?.teamCode;
            const fresh = games.filter((g) => !s.games.some((x) => x.id === g.id));
            s.games.push(...fresh);
            applyInjuries(s, fresh, s.season);
            trimStoredBoxScores(fresh, humanTeamsOf(s));
            s.pendingGameDay = {
              phase: playoffRoundToPlay,
              week: 0,
              gameIds: games.map((g) => g.id),
              viewerGameId: games.find((g) => g.homeTeam === viewerTeam || g.awayTeam === viewerTeam)?.id ?? null,
            };
          }
          recomputeTeamRatings(s);
        });
        return { route: "/game-day" };
      }),

      fastForwardSeason: () => {
        if (fastForwardInFlight) return fastForwardInFlight;
        if (gameDayLock) {
          const stage = get().stage;
          return Promise.resolve({ ok: false, reason: "A game day is already being played. Wait for it to finish.", weeksPlayed: 0, stoppedIn: stage, route: STAGE_HOME[stage] });
        }
        const run = async (): Promise<FastForwardResult> => {
          const startStage = get().stage;
          if (startStage !== "preseason" && startStage !== "regularSeason") {
            return {
              ok: false,
              reason: "There is nothing to fast-forward here.",
              weeksPlayed: 0,
              stoppedIn: startStage,
              route: STAGE_HOME[startStage],
            };
          }
          const phase = startStage === "preseason" ? "PRE" : "REG";
          let from: number | undefined;
          let to: number | undefined;
          let weeksPlayed = 0;
          let failure: string | undefined;
          try {
            // 40 is far past the longest block; it only bounds a bug
            for (let i = 0; i < 40 && get().stage === startStage; i++) {
              if (!get().pendingGameDay) {
                const week = get().week;
                shortcutGrant = true;
                await get().simulateGameDay();
                // the engine was unreachable: nothing was played, so there is nothing to finish
                if (!get().pendingGameDay) throw new Error(holdReason() ?? "The week could not be simulated.");
                from ??= week;
                to = week;
                weeksPlayed++;
              }
              shortcutGrant = true;
              await get().finishGameDay();
            }
          } catch (e) {
            failure = e instanceof Error ? e.message : "The simulation stopped unexpectedly.";
          }
          const stoppedIn = get().stage;
          return {
            ok: !failure,
            ...(failure ? { reason: failure } : {}),
            phase,
            ...(from !== undefined ? { from } : {}),
            ...(to !== undefined ? { to } : {}),
            weeksPlayed,
            stoppedIn,
            route: STAGE_HOME[stoppedIn],
          };
        };
        const started = run();
        const tracked: Promise<unknown> = started.then(() => undefined, () => undefined).finally(() => {
          if (gameDayLock === tracked) gameDayLock = null;
        });
        gameDayLock = tracked;
        fastForwardInFlight = started.finally(() => {
          fastForwardInFlight = null;
        });
        return fastForwardInFlight;
      },

      finishGameDay: () => withGameDayLock({ route: STAGE_HOME[get().stage] }, async () => {
        const before = get();
        const t = resolveTransition(before, { humanGmWonSuperBowl: sbWonByHuman(before) });
        const seeded = await engineStep(
          async () => ({ br: t.stage === "playoffs" && !before.bracket ? await sim.seedBracket(before) : null }),
          null,
        );
        // the engine is down: the finished week stays pending, and Retry then Continue repeats this step
        if (!seeded) return { route: STAGE_HOME[before.stage] };
        const newBracket = seeded.br;

        set((s) => {
          if (newBracket && !s.bracket) s.bracket = newBracket;
          if (t.resetStats) resetSeasonStats(s);
          healOneWeek(s); // a week has passed, so everyone hurt is a week closer
          // the season is scored the moment the playoffs end, so the End-of-Season
          // screens can show this year's row in the tracker.
          if (t.stage === "endOfSeasonAnnounce") finalizeSeason(s);
          // The in-season path changes stage too, and the stages it opens
          // (the trade deadline above all) need their own state built exactly
          // as much as the gated ones do — see `applyStageEntry`.
          applyStageEntry(s, s.stage, t.stage);
          s.stage = t.stage;
          s.week = t.week;
          s.pendingGameDay = null;
          clearReadiness(s);
          recomputeTeamRatings(s);
        });
        // arriving at the deadline with every human skipping it leaves nothing to wait for
        set((s) => settleTurnEvents(s));
        return { route: STAGE_HOME[get().stage] };
      }),

      // Whoever opens the board, the league plays its own teams up to the
      // first pick a person owes — the same rule online's onStageEntered
      // applies. Without it, a draft that opens on an AI team's pick (any
      // fantasy draft not using "in order" with a human first) sat dead: the
      // old fix for that was a screen-local useEffect that polled every
      // 200ms and picked literal #1 overall, which is also what caused the
      // AI-drafts-by-pure-overall bug — removed along with it.
      startDraft: (mode) =>
        set((s) => {
          // Idempotent. The draft room asks for this from an effect, and a
          // second call (React runs effects twice in development; a re-render
          // from a stale snapshot does it anywhere) rebuilt the board with
          // empty results while the first call's AI picks stayed on their
          // rosters: eight quarterbacks on teams that never drafted them,
          // still listed as available on the board.
          if (!s.draft || s.draft.mode !== mode) {
            beginDraft(s, mode);
            runAiPicks(s);
          }
          // Nobody may owe a pick at all (a GM who traded every one of them, or every first-rounder): the board
          // then finishes without a click from anyone, so nothing else would move the league on.
          if (s.stage === (mode === "fantasy" ? "fantasyDraft" : "offseasonDraft")) settleDraft(s);
        }),

      // Mirrors online's decideDraftPick exactly (online/src/decide.ts) —
      // single-player had drifted from it in three ways, all found in the
      // same playtest: the AI's own picks (made by a screen-local `useEffect`
      // that just took literal #1 overall) never went through the need/
      // strategy/difficulty-aware evaluator at all; `draftThresholdMet` and
      // `completeDraft` were defined but never called from here, so the
      // promised "the rest of the board completes itself" never happened;
      // and with no completion, the stage had nothing to advance it into the
      // summary. `runAiPicks` is the same call online makes for the same
      // reason: the clock cannot stop dead on the first AI team after you.
      makePick: (selectedId) =>
        set((s) => {
          if (!s.draft) return;
          applyPick(s, selectedId);
          runAiPicks(s);
          settleDraft(s);
        }),

      autopickRemaining: () => {
        // decided outside the producer — see planAutopicks
        const picks = planAutopicks(get());
        if (picks.length === 0) return;
        set((s) => {
          for (const id of picks) {
            if (!s.draft || s.draft.currentPickIndex >= s.draft.pickOrder.length) break;
            applyPick(s, id);
          }
        });
      },

      toggleDraftTarget: (gmId, id) => set((s) => toggleDraftTargetFor(s, gmId, id)),

      scoutProspects: (team, ids) => {
        let bought = 0;
        set((s) => {
          const budget = budgetFor(s, team);
          for (const id of ids === "needs" ? suggestTargets(s, team, budget) : ids) if (spendReport(s, team, id, budget).ok) bought++;
        });
        return bought;
      },

      startBidding: (subject) => set((s) => beginBidding(s, subject)),

      placeOffer: (subject, id, offer) => {
        const check = checkBid(get(), subject, id, offer);
        if (!check.ok) return check;
        set((s) => {
          const fa = s[faField(subject)];
          if (!fa) return;
          const list = (fa.bids[id] ??= []);
          const mine = list.findIndex((o) => o.teamCode === offer.teamCode);
          if (mine >= 0) list[mine] = offer;
          else list.push(offer);
        });
        return { ok: true };
      },

      advanceBiddingDay: (subject) =>
        set((s) => {
          advanceBiddingDayOn(s, subject);
        }),

      dismissInterstitial: (subject) =>
        set((s) => {
          const fa = s[faField(subject)];
          if (fa) fa.interstitialVisible = false;
        }),

      /**
       * The same deadline rules the server runs, applied locally.
       *
       * Single-player has no server to be authoritative, so the store calls
       * the rules module directly — which is the point of the module existing
       * apart from either. The CPU sweep afterwards is what carries the order
       * on to the viewer's next turn.
       */
      deadlineTurn: (move) => {
        let result: { ok: boolean; reason?: string } = { ok: false, reason: "No team." };
        set((s) => {
          const code = s.gms.find((g) => g.id === s.viewerGmId)?.teamCode;
          if (!code) return;
          const give = (ids: string[]) =>
            ids.map((id) =>
              id.startsWith("pick:")
                ? { kind: "pick" as const, pick: s.draftPicks[id.slice(5)] }
                : { kind: "player" as const, playerId: id },
            );
          switch (move.kind) {
            case "propose":
              result = proposeAtDeadline(s, code, move.toTeam, give(move.give), give(move.get));
              break;
            case "skip":
              result = skipTurn(s, code);
              break;
            case "modify":
              result = respondAtDeadline(s, code, {
                kind: "modify",
                fromAssets: give(move.proposerGives),
                toAssets: give(move.proposerGets),
              });
              break;
            default:
              result = respondAtDeadline(s, code, { kind: move.kind });
          }
          if (result.ok) {
            runDeadlineTurns(s);
            // three rounds and tradeDeadline.ts marks itself `done`, but
            // nothing read that flag — a league that finished round three
            // had no further turns and no way off the stage (playtest
            // finding 16), the same gap online's decideDeadlineTurn had.
            if (s.tradeDeadline?.done) {
              const t = resolveTransition(s, {});
              applyStageEntry(s, s.stage, t.stage);
              s.stage = t.stage;
              s.week = t.week;
              clearReadiness(s);
            }
          }
        });
        return result;
      },

      stepForward: (step) => {
        set((s) => markStep(s, s.viewerGmId, step));
        return { ok: true };
      },

      revealRound: () => {
        let result: { ok: boolean; reason?: string } = { ok: false, reason: "Nothing to reveal." };
        set((s) => {
          const seen = revealedRounds(s, s.viewerGmId);
          const next = (s.bracket ? bracketRounds(s.bracket) : ROUND_ORDER).find((r) => !seen.includes(r));
          if (!next) return;
          markRoundRevealed(s, s.viewerGmId, next);
          result = { ok: true };
        });
        return result;
      },

      revealThrough: (through) => {
        set((s) => {
          const phase = s.stage === "preseason" ? "PRE" : "REG";
          markRevealed(s, s.viewerGmId, phase, through);
        });
        return { ok: true };
      },

      submitTrainingCamp: (plan) => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        const check = checkCampSubmission(plan);
        if (!check.ok) return check;
        set((s) => {
          const mine = s.gms.find((g) => g.id === s.viewerGmId)!.teamCode;
          runTrainingCamp(s, mine, plan);
        });
        return { ok: true };
      },

      submitHoodedFigurePayment: (payment) => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        const existing = hoodedFigureEncounterFor(st, code);
        if (existing?.resolved) return { ok: false, reason: "You've already answered the figure this year." };
        const check = checkHoodedFigurePayment(st, code, payment);
        if (!check.ok) return check;
        set((s) => {
          const mine = s.gms.find((g) => g.id === s.viewerGmId)!.teamCode;
          resolveHoodedFigureEncounter(s, mine, payment);
          recomputeTeamRatings(s);
        });
        return { ok: true };
      },

      setSkip: (kind, on) => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        set((s) => {
          setSkipFor(s, code, kind, on);
          // if it's their turn right now, it is passed now
          if (kind === "freeAgency") runFreeAgencyCpuTurns(s, humanTeamsOf(s));
          else runDeadlineTurns(s);
          settleTurnEvents(s);
        });
        return { ok: true };
      },

      freeAgencyTurn: (move) => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        if (!move.pass && move.playerId) {
          const check = checkOffer(st, code, move.playerId, Number(move.salary), Number(move.years));
          if (!check.ok) return check;
        }
        set((s) => {
          const mine = s.gms.find((g) => g.id === s.viewerGmId)!.teamCode;
          if (move.pass || !move.playerId) applyPass(s, mine);
          else applyOffer(s, mine, move.playerId, Number(move.salary), Number(move.years), move.structure);
          const humans = new Set(s.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
          runFreeAgencyCpuTurns(s, humans);

          // The event ending is a stage change, not a prompt — there is
          // nothing left to decide once the fifth round resolves, and this
          // screen has no readiness gate to press. Without it the market
          // played itself out and then sat there complete and unleavable,
          // the same dead end the coaching draft and the trade deadline
          // both had. Both stages run this event (the opening market and
          // midseason's), so both have to be recognised.
          const from = s.stage;
          if (s.freeAgencyEvent?.complete && (from === "freeAgency" || from === "midseasonFreeAgency")) {
            const t = resolveTransition(s, {});
            applyStageEntry(s, from, t.stage);
            s.stage = t.stage;
            s.week = t.week;
            clearReadiness(s);
          }
        });
        return { ok: true };
      },

      delegateCoaching: () => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        if (isDelegated(st, code)) return { ok: true };
        const check = checkDelegation(st, code);
        if (!check.ok) return check;
        set((s) => {
          delegateRemainingPicks(s, code);
          runAiCoachingPicks(s, humanTeamsOf(s));
          if (coachingDraftComplete(s)) {
            const t = resolveTransition(s, {});
            applyStageEntry(s, s.stage, t.stage);
            s.stage = t.stage;
            s.week = t.week;
            clearReadiness(s);
          }
        });
        return { ok: true };
      },

      draftCoach: (coachId) => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        const check = checkCoachingPick(st, code, coachId);
        if (!check.ok) return check;
        set((s) => {
          const code2 = s.gms.find((g) => g.id === s.viewerGmId)!.teamCode;
          applyCoachingPick(s, code2, coachId);
          const humans = new Set(s.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode));
          runAiCoachingPicks(s, humans);
          // mirrors online's decideCoachingPick — when the last job in the
          // league is filled there is nothing left to decide, so the stage
          // advances on its own instead of leaving the board sitting there
          // with no way out (playtest finding 3).
          if (coachingDraftComplete(s)) {
            const t = resolveTransition(s, {});
            applyStageEntry(s, s.stage, t.stage);
            s.stage = t.stage;
            s.week = t.week;
            clearReadiness(s);
          }
        });
        return { ok: true };
      },

      delegateMarket: () => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        if (isMarketDelegated(st, code)) return { ok: true };
        const check = checkMarketDelegation(st, code);
        if (!check.ok) return check;
        set((s) => {
          delegateMarketTurns(s, code);
          runCoachingCpuTurns(s, humanTeamsOf(s));
          recomputeTeamRatings(s);
          if (s.coachingMarket?.hiring?.complete) {
            const t = resolveTransition(s, {});
            applyStageEntry(s, s.stage, t.stage);
            s.stage = t.stage;
            s.week = t.week;
            clearReadiness(s);
          }
        });
        return { ok: true };
      },

      resumeMarket: () => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        const check = checkMarketDelegation(st, code);
        if (!check.ok) return check;
        set((s) => {
          resumeMarketTurns(s, code);
        });
        return { ok: true };
      },

      coachingMarketTurn: (move) => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        if (st.stage !== "coachingHiring") return { ok: false, reason: "The coaching market isn't running." };
        if (coachingMarketOnTheClock(st) !== code) return { ok: false, reason: "It isn't your turn." };
        if (move.turn !== coachingTurnToken(st)) return { ok: false, reason: "That was for an earlier turn." };
        if (!move.pass && !move.coachId) return { ok: false, reason: "Say which coach to hire, or pass." };
        if (!move.pass && move.coachId) {
          const check = checkCoachingMarketHire(st, code, move.coachId);
          if (!check.ok) return check;
        }
        set((s) => {
          if (move.pass) applyCoachingMarketPass(s, code);
          else applyCoachingMarketHire(s, code, move.coachId!);
          runCoachingCpuTurns(s, humanTeamsOf(s));
          recomputeTeamRatings(s);
          if (s.coachingMarket?.hiring?.complete) {
            const t = resolveTransition(s, {});
            applyStageEntry(s, s.stage, t.stage);
            s.stage = t.stage;
            s.week = t.week;
            clearReadiness(s);
          }
        });
        return { ok: true };
      },

      hireCoach: (coachId) => {
        const st = get();
        const code = st.gms.find((g) => g.id === st.viewerGmId)?.teamCode;
        if (!code) return { ok: false, reason: "You don't have a team." };
        const check = checkCoachHire(st, coachId, code);
        if (!check.ok) return check;
        set((s) => {
          applyCoachHire(s, coachId, code);
          recomputeTeamRatings(s);
        });
        return { ok: true };
      },

      signStandingFreeAgent: () => ({ ok: false, reason: FREE_AGENCY_WINDOW_MESSAGE }),

      setDepthOrder: (teamCode, position, playerIds) =>
        set((s) => {
          const forTeam = (s.depthChart[teamCode] ??= {});
          forTeam[position] = playerIds;
          // the lineup is what the team rating averages, so benching a starter
          // has to show up on the screen that just did it
          recomputeTeamRatings(s);
        }),

      contractTurn: (move) => {
        let result: ContractMoveResult = { ok: false, reason: "You don't have a team." };
        set((s) => {
          const mine = s.gms.find((g) => g.id === s.viewerGmId)?.teamCode;
          if (!mine) return;
          if (move.turn !== undefined && move.turn !== contractTurnToken(s)) {
            result = { ok: false, reason: "That was for an earlier turn." };
            return;
          }
          result =
            move.kind === "finish" || move.kind === "delegate"
              ? leaveContractEvent(s, mine, move.kind, "letWalk" in move && move.letWalk === true)
              : takeContractTurn(s, mine, move as ContractTurnMove);
          if (!result.ok) return;
          runContractCpuTurns(s, humanTeamsOf(s));
          recomputeTeamRatings(s);
          settleTurnEvents(s);
        });
        return result;
      },

      restructurePlayer: (playerId) => {
        let result: ContractMoveResult = { ok: false, reason: "Unknown player." };
        set((s) => {
          const p = s.players[playerId];
          if (!p || p.free_agent || p.retired) return;
          result = checkOutOfWindowMove(s, p.nfl_team, p, "restructure");
          if (!result.ok) return;
          result = restructureContract(p, s.season, minSalaryM(s));
          if (result.ok) recomputeTeamRatings(s);
        });
        return result;
      },

      extendPlayer: (playerId, offer) => {
        let result: ContractMoveResult = { ok: false, reason: "Unknown player." };
        set((s) => {
          const p = s.players[playerId];
          if (!p || p.free_agent || p.retired) return;
          result = checkOutOfWindowMove(s, p.nfl_team.replace("PS:", ""), p, "extend");
          if (!result.ok) return;
          result = extendContract(s, p, offer);
          if (result.ok) recomputeTeamRatings(s);
        });
        return result;
      },

      saveGamePlan: (plan) => {
        const code = get().gms.find((g) => g.id === get().viewerGmId)?.teamCode;
        if (!code) return { ok: false };
        set((s) => {
          s.gamePlans = { ...(s.gamePlans ?? {}), [code]: cleanPlan(plan) };
        });
        return { ok: true };
      },

      setGmStrategy: (strategy) => {
        let result: { ok: boolean; reason?: string } = { ok: false, reason: "No such GM." };
        set((s) => {
          const gm = s.gms.find((g) => g.id === s.viewerGmId);
          if (!gm) return;
          result = chooseGmStrategy(s, gm.id, strategy);
        });
        return result;
      },

      chooseNewJob: (teamCode) => {
        let result: { ok: boolean; reason?: string } = { ok: false, reason: "No such GM." };
        set((s) => {
          if (!s.viewerGmId) return;
          result = takeNewJob(s, s.viewerGmId, teamCode);
          if (result.ok) recomputeTeamRatings(s);
        });
        return result;
      },

      tenderPlayer: (playerId, kind) => {
        let result: ContractMoveResult = { ok: false, reason: "Unknown player." };
        set((s) => {
          const p = s.players[playerId];
          if (!p || p.free_agent || p.retired) return;
          result =
            kind === "tag"
              ? franchiseTag(s, p)
              : kind === "option"
                ? exerciseFifthYearOption(s, p)
                : kind === "practiceSquad"
                  ? demotePlayer(s, p.nfl_team, p)
                  : promoteFromPracticeSquad(s, p);
          if (result.ok) recomputeTeamRatings(s);
        });
        return result;
      },

      releasePlayer: (playerId) =>
        set((s) => {
          const p = s.players[playerId];
          if (!p || p.free_agent || p.retired) return;
          if (!checkRelease(s, p.nfl_team, playerId).ok) return;
          if (!checkOutOfWindowMove(s, p.nfl_team, p, "release").ok) return;
          applyRelease(s, p.nfl_team, playerId);
          recomputeTeamRatings(s);
        }),

      releaseBatch: (playerIds) => {
        let refused: string | undefined;
        try {
          set((s) => {
            for (const id of playerIds) {
              const p = s.players[id];
              if (!p || p.free_agent || p.retired) continue;
              const check = checkRelease(s, p.nfl_team, id);
              const gate = check.ok ? checkOutOfWindowMove(s, p.nfl_team, p, "release") : check;
              // throwing discards the draft: none of the batch is made
              if (!gate.ok) throw new Error((refused = gate.reason ?? "You can't release him."));
              applyRelease(s, p.nfl_team, id);
            }
            recomputeTeamRatings(s);
          });
        } catch (e) {
          if (refused === undefined) throw e;
          return { ok: false, reason: refused };
        }
        return { ok: true };
      },

      signRookie: (prospectId, teamCode) =>
        set((s) => {
          if (!checkRookieOutcome(s, prospectId, teamCode).ok) return;
          applyRookieOutcome(s, prospectId, teamCode, false);
        }),

      releaseRookie: (prospectId, teamCode) =>
        set((s) => {
          if (!checkRookieOutcome(s, prospectId, teamCode).ok) return;
          applyRookieOutcome(s, prospectId, teamCode, true);
        }),

      proposeTrade: (toTeam, fromPlayerIds, toPlayerIds) => {
        const id = `trade_${Date.now()}`;
        set((s) => {
          const fromTeam = s.gms.find((g) => g.id === s.viewerGmId)?.teamCode ?? "";
          // ids prefixed `pick:` are draft capital, not people
          const asAssets = (ids: string[]): TradeAsset[] =>
            ids.map((id) =>
              id.startsWith("pick:")
                ? { kind: "pick" as const, pick: s.draftPicks[id.slice(5)] }
                : { kind: "player" as const, playerId: id },
            );
          const fromAssets = asAssets(fromPlayerIds);
          const toAssets = asAssets(toPlayerIds);
          const evalResult = sim.evaluateTrade(s, fromTeam, toTeam, fromAssets, toAssets);
          const involves90 = [...fromPlayerIds, ...toPlayerIds].some(
            (pid) => (s.players[pid]?.overall ?? 0) >= 90,
          );
          const toIsHuman = s.gms.some((g) => g.isHuman && g.teamCode === toTeam);
          const fromIsHuman = s.gms.some((g) => g.isHuman && g.teamCode === fromTeam);
          const needsVote = involves90 && (toIsHuman || fromIsHuman);
          s.trades.push({
            id,
            fromTeam,
            toTeam,
            fromAssets,
            toAssets,
            aiValueDelta: evalResult.valueDelta,
            aiAcceptLikelihood: evalResult.acceptLikelihood,
            vote: needsVote
              ? {
                  required: true,
                  votes: Object.fromEntries(s.gms.filter((g) => g.isHuman).map((g) => [g.id, null])),
                  outcome: "pending",
                }
              : undefined,
            // always a draft: `resolveTrade` is what decides, and for a trade
            // that needs a league vote it is also what lets the partner refuse
            // before the vote is ever taken
            status: "draft",
          });
        });
        return id;
      },

      respondToOffer: (tradeId, accept) => {
        let result: { ok: boolean; reason?: string } = { ok: false, reason: "No such offer." };
        set((s) => {
          const t = s.trades.find((x) => x.id === tradeId);
          if (!t || t.status !== "offered") return;
          if (!accept) {
            t.status = "rejected";
            result = { ok: true };
            return;
          }
          if (pastTradeDeadline(s)) {
            result = { ok: false, reason: PAST_DEADLINE_MESSAGE };
            return;
          }
          const legal = checkTrade(s, t);
          if (!legal.ok) {
            t.blockedReason = legal.reason;
            result = legal;
            return;
          }
          t.status = "accepted";
          applyTrade(s, t);
          result = { ok: true };
        });
        return result;
      },

      castTradeVote: (tradeId, gmId, vote) =>
        set((s) => {
          const t = s.trades.find((x) => x.id === tradeId);
          if (!t?.vote) return;
          t.vote.votes[gmId] = vote;
          // The rest of the league is a collusion guard: wave through a deal
          // that looks roughly fair, block one that is lopsided either way.
          // This used to vote "for" whenever the deal wasn't bad *for the
          // proposer*, which rubber-stamped precisely the fleecings the vote
          // exists to stop — a 2%-acceptance heist passed 3-0.
          // Trade Valuation optimization pass (trade.vote_safeguard).
          const lopsided = t.aiAcceptLikelihood >= 0.82 || t.aiAcceptLikelihood <= 0.18;
          for (const g of s.gms) {
            if (g.isHuman && g.id !== gmId && t.vote.votes[g.id] == null) {
              t.vote.votes[g.id] = lopsided ? "against" : "for";
            }
          }
          const vals = Object.values(t.vote.votes);
          const forN = vals.filter((v) => v === "for").length;
          const againstN = vals.filter((v) => v === "against").length;
          t.vote.outcome = forN > againstN ? "passed" : "blocked";
          t.status = t.vote.outcome === "passed" ? "accepted" : "blocked";
          if (t.status === "accepted") {
            const legal = checkTrade(s, t);
            if (!legal.ok) {
              t.status = "rejected";
              t.blockedReason = legal.reason;
              return;
            }
            applyTrade(s, t);
          }
        }),

      resolveTrade: (tradeId) =>
        set((s) => {
          const t = s.trades.find((x) => x.id === tradeId);
          if (!t || t.status !== "draft") return;
          const partnerIsHuman = s.gms.some((g) => g.isHuman && g.teamCode === t.toTeam);
          // An AI partner decides for itself, first and regardless of any vote.
          // A league vote exists to block a blockbuster, never to force an
          // unwilling team into one — without this, any trade involving a 90+
          // player skipped the partner entirely and a star could be prised off
          // a team that wanted no part of the deal.
          if (!partnerIsHuman && !tradeAccepts(t.aiAcceptLikelihood)) {
            t.status = "rejected";
            delete t.vote;
            return;
          }
          // willing is not the same as able — neither side may come out of a
          // trade over the cap or over the roster limit
          const legal = checkTrade(s, t);
          if (!legal.ok) {
            t.status = "rejected";
            t.blockedReason = legal.reason;
            delete t.vote;
            return;
          }
          if (t.vote) {
            t.status = "pending"; // the partner is willing; the league still votes
            return;
          }
          t.status = "accepted";
          applyTrade(s, t);
        }),
    })),
    {
      name: SAVE_KEY,
      version: CURRENT_SAVE_VERSION,
      migrate: (persisted, version) => migrateLeagueSave(persisted, version) as never,
      // Fires once, after the one hydration attempt `persist` makes on
      // startup, whether it succeeded or not — this is the only hook it
      // gives a parse failure, since the failure happens inside its own
      // `JSON.parse` of whatever storage.getItem returned, not in the
      // storage object below.
      onRehydrateStorage: () => (_state, error) => {
        markHydrated();
        if (!error) {
          if (saveCorrupted) {
            saveCorrupted = false;
            notifyCorruptState();
          }
          return;
        }
        // An online league's local copy that won't load is nothing to warn
        // about — the server has the league and the resume replaces it. The
        // "your dynasty couldn't be read" banner is for the solo save.
        if (slotFor(SAVE_KEY) === ONLINE_SAVE_KEY) {
          void durable.backend.remove(ONLINE_SAVE_KEY).catch(() => undefined);
          durable.markHydrated(ONLINE_SAVE_KEY);
          return;
        }
        // The raw bytes were already copied aside by the storage layer (to a
        // key no autosave writes) before the error reached here.
        saveCorrupted = true;
        notifyCorruptState();
      },
      // Where the save lives: IndexedDB (compressed, atomic, previous generation kept), or
      // compressed localStorage when IndexedDB isn't there. See durableSave.ts. Writes are
      // debounced and flushed on pagehide; a failed write raises `saveBroken` and leaves the
      // last good save in place.
      // (no `window`: a Node process importing the store — the online server, most tests — has nowhere to save)
      storage: hasWindow ? deferOnlineCopy(durable.storage) : undefined,
      partialize: partializeLeague,
      // loading a save over a league already in the store (leaving an online league) must not keep that league's fields
      merge: (persisted, current) => ({ ...current, ...withoutStaleLeagueFields(persisted as Partial<Store>) }),
    },
  ),
);

// A whole league handed to `useStore.setState` (the online client's fetch, joining a league, restoring a backup) merges over
// the one in the store: a league that has not grown carries no cap-growth fields, so they are named as unset
// (`withLeagueCapFields`), or the previous league's growth stays on the new one.
const setStateOnStore = useStore.setState;
(useStore as { setState: unknown }).setState = ((partial: unknown, replace?: boolean) => {
  // Joining or opening an online league: `joinLeague` points saving at the online slot, and the whole league the
  // server returns is handed in here next. Until that happens the store still holds the solo dynasty, which must
  // never be written into the online slot — so that slot's writes stay gated (see durableSave: a slot not yet read
  // is not written) until the server's league arrives. The server's copy is authoritative, so its arrival is what
  // opens the gate; the first write then replaces any older local copy (which moves to `#prev`, not away).
  if (isWholeLeague(partial) && slotFor(SAVE_KEY) === ONLINE_SAVE_KEY) durable.markHydrated(ONLINE_SAVE_KEY);
  (setStateOnStore as (p: unknown, r?: boolean) => void)(withoutStaleLeagueFields(withLeagueEngineFields(withLeagueArchive(withLeagueCapFields(partial)))), replace);
}) as typeof setStateOnStore;
/**
 * A whole league handed to `setState` (a restored backup, an online league) merges over the dynasty in the store, so
 * anything it does not name is silently kept from that dynasty. For the two fields that say which engine a dynasty
 * belongs to that is wrong: a league that names no `simEngineVersion` has none, and one that names no `simEngine` is an
 * older save whose simulator is inferred from its own games (`engineOf`: weather on a played game means the engine, none
 * means the Mock, nothing played means undecided), exactly as when it is loaded. Neither is borrowed from the dynasty it
 * replaces, which would hold, record or play it on the wrong engine.
 */
function withLeagueEngineFields<T>(partial: T): T {
  if (typeof partial !== "object" || partial === null) return partial;
  const p = partial as Record<string, unknown>;
  if (!("teams" in p) || !("players" in p)) return partial;
  return { ...p, ...("simEngine" in p ? {} : { simEngine: undefined }), ...("simEngineVersion" in p ? {} : { simEngineVersion: undefined }) } as T;
}
function isWholeLeague(p: unknown): boolean {
  return typeof p === "object" && p !== null && "teams" in p && "players" in p;
}

if (import.meta.env?.DEV && typeof window !== "undefined") {
  (window as unknown as { __store: typeof useStore }).__store = useStore;
}

// Leaving online play (signing out, leaving, "switch to single player"):
// put the solo dynasty back. Without this the online league stayed in the
// store and was saved over the solo slot on the next change.
let remembered = lastLeagueId() !== null;
onOnlineChange(() => {
  const now = lastLeagueId() !== null;
  if (remembered && !now) {
    void durable.backend.has(SAVE_KEY).then((has) => {
      if (has) return useStore.persist.rehydrate();
      durable.markHydrated(SAVE_KEY);
      return useStore.getState().newLeague();
    });
  }
  remembered = now;
});
