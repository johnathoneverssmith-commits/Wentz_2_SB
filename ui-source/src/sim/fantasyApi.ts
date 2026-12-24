/**
 * The fantasy-football endpoints (`online/src/fantasy/routes.ts`). A separate, tiny client so the shared
 * `OnlineLeagueClient` is untouched: fantasy writes never move the league version, so none of the league's
 * version/checkpoint plumbing applies here.
 */
import { OnlineError, OnlineUnansweredError } from "./OnlineLeagueClient";

const BASE = (): string => import.meta.env.VITE_LEAGUE_API ?? "http://localhost:8788";

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE()}${path}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new OnlineUnansweredError("Lost the connection to the league server.");
  }
  const text = await res.text();
  let payload: { error?: string };
  try {
    payload = text ? (JSON.parse(text) as { error?: string }) : {};
  } catch {
    throw new OnlineUnansweredError("The league server sent back something unexpected.");
  }
  if (!res.ok) throw new OnlineError(payload.error ?? `Request failed (${res.status}).`, res.status);
  return payload as T;
}

export interface FantasyTeamView {
  teamId: string;
  name: string;
  kind: "human" | "ai";
  slot: number | null;
  owner: string | null;
  blurb: string | null;
  autopilot: boolean;
}
export interface RosterPlayer { id: string; name: string; position: string; team: string; ambiguous?: boolean }
export interface DraftPlayer extends RosterPlayer { age: number; overall: number; projection: number }
export interface SlotView {
  slot: string; named: string | null; player: string | null; position: string | null; substituted: boolean;
  note: string | null; hundredths: number; rows: { key: string; label: string; units: number; hundredths: number }[];
}
export interface MatchupSide { slot: number; teamId: string; name: string; hundredths: number; slots: SlotView[]; lineup?: { by: "owner" | "carried-over" | "default" | "ai"; lockedAt: string | null } | null }
export interface FantasyView {
  enabled: boolean;
  isCommissioner: boolean;
  canEnable?: boolean;
  /** switched on, and enrollment opens by itself once the league's teams are set */
  pending?: boolean;
  status?: "enrollment" | "drafting" | "active" | "closed";
  note?: string | null;
  season: number;
  rules: Record<string, string | string[]>;
  capacity?: { humans: number; max: number; aiFilled: number; total: number };
  canStartDraft?: boolean;
  canEnroll?: boolean;
  full?: boolean;
  draftCompletion?: string | null;
  you?: { teamId: string; autopilot: boolean; note: string | null; autopilotNow?: boolean } | null;
  teams?: FantasyTeamView[];
  draft?: {
    pickNo: number; total: number; round: number; deadline: string | null; yourTurn: boolean;
    onClock: { teamId: string; name: string } | null;
    needs: { position: string; need: number }[];
    picks: { pickNo: number; teamId: string; playerId: string; name: string; position: string; team: string; source: string }[];
    available: DraftPlayer[];
  };
  blocks?: { first: number; last: number; locked: boolean }[];
  nextLock?: { first: number; last: number; rule: string } | null;
  roster?: RosterPlayer[];
  lineup?: { blockFirst: number; blockLast: number; rev: number; starters: Record<string, string>; bench: string[]; source: string; editable: boolean };
  revealedThrough?: number;
  weeks?: number[];
  week?: number | null;
  unscoredNote?: string | null;
  /** every block locked with statistics AND this viewer has revealed the last week */
  seasonComplete?: boolean;
  standings?: { slot: number; teamId: string; name: string; wins: number; losses: number; ties: number; pointsFor: number; pointsAgainst: number; pct: number; rank: number }[];
  matchups?: { week: number; final?: boolean; revision?: number; mine: boolean; home: MatchupSide; away: MatchupSide }[];
}

export const fantasyApi = {
  view: (leagueId: string, week?: number) => call<FantasyView>(`/leagues/${leagueId}/fantasy${week ? `?week=${week}` : ""}`),
  enable: (leagueId: string, on: boolean) => call<{ ok: true }>(`/leagues/${leagueId}/fantasy/enable`, { on }),
  enroll: (leagueId: string) => call<{ ok: true }>(`/leagues/${leagueId}/fantasy/enroll`, {}),
  withdraw: (leagueId: string) => call<{ ok: true }>(`/leagues/${leagueId}/fantasy/withdraw`, {}),
  startDraft: (leagueId: string) => call<{ ok: true; started: boolean }>(`/leagues/${leagueId}/fantasy/start-draft`, {}),
  pick: (leagueId: string, playerId: string, pickNo: number) => call<{ ok: true; duplicate?: boolean }>(`/leagues/${leagueId}/fantasy/draft/pick`, { playerId, pickNo }),
  autopilot: (leagueId: string, on: boolean) => call<{ ok: true }>(`/leagues/${leagueId}/fantasy/autopilot`, { on }),
  lineup: (leagueId: string, input: { blockFirst: number; rev: number; starters: Record<string, string>; bench: string[] }) =>
    call<{ ok: true; rev: number }>(`/leagues/${leagueId}/fantasy/lineup`, input),
};
