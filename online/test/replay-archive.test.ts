import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { ARCHIVE_SEASONS_KEPT, archiveSeasonGames } from "@/state/gameHistory.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { applySeasonAging, createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";

import { regenerateBroadcast, replayUnavailableReason, simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";
import { engineStamp, forceEngineStampForTest } from "../src/engineStamp.js";
import { stripReplayInputs } from "../src/privacyView.js";
import { pruneReplayBook } from "../src/replayBook.js";

/**
 * A game kept in the archive stays replayable after rollover, exactly as played: the archive keeps the inputs of
 * the games it keeps, no more and no fewer, and a replay on a different engine is refused.
 */
const digest = (s: LeagueState, id: string) => JSON.stringify(regenerateBroadcast(s, id));
const roster = (s: LeagueState, team: string) => Object.values(s.players).filter((p) => p.nfl_team === team && !p.retired && !p.free_agent);

function moveTheLeagueOn(s: LeagueState): void {
  const [a, b] = Object.keys(s.teams);
  const x = roster(s, a!).sort((p, q) => q.overall - p.overall)[0]!;
  const y = roster(s, b!).sort((p, q) => q.overall - p.overall)[0]!;
  x.nfl_team = b!;
  y.nfl_team = a!;
  for (const code of Object.keys(s.teams)) s.depthChart[code] = { QB: roster(s, code).filter((p) => p.position === "QB").map((p) => p.id).reverse() };
  for (const c of Object.values(s.coaches)) c.gameManagement = 1;
  s.config.talentImpact = s.config.talentImpact === "extreme" ? "realistic" : "extreme";
  s.offenseAdjust = (s.offenseAdjust ?? 0) + 4;
  for (const p of Object.values(s.players)) {
    p.overall = Math.max(1, p.overall - 7);
    for (const k of Object.keys(p.attributes)) p.attributes[k] = Math.max(1, (p.attributes[k] as number) - 7);
  }
}

/** The rollover's own steps, in its order (phases.ts `rollOverSeason`), with real aging and retirements. */
function rollOver(s: LeagueState, retire = true): void {
  archiveSeasonGames(s, { gated: true });
  s.season += 1;
  applySeasonAging(s, s.season);
  s.bracket = null;
  s.games = [];
  pruneReplayBook(s);
  if (retire) for (const p of Object.values(s.players)) if (!p.retired && p.age >= 30 && p.nfl_team !== "FA") { p.retired = true; p.nfl_team = "FA"; }
}

function seed(): LeagueState {
  const s = createLeague(2718, { ...DEFAULT_CONFIG, humanGmCount: 2 });
  fillRosterGaps(s);
  s.gms[0]!.isHuman = true;
  s.gms[1]!.isHuman = true;
  return s;
}

let s: LeagueState;
let regIds: string[];
let poIds: string[];
let before: Record<string, string>;
let nRetiredInSquads = 0;

beforeAll(() => {
  s = seed();
  simulateBlock(s, "REG", 1, seasonShape(s).regularSeasonWeeks);
  s.bracket = new MockSimulationService().seedBracket(s);
  simulatePlayoffBlock(s);
  // the two teams that played the last game are the human GMs' (so playoff games are in the archive)
  const last = s.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE").slice(-1)[0]!;
  s.gms[0]!.teamCode = last.homeTeam;
  s.gms[1]!.teamCode = last.awayTeam;
  const mine = s.games.filter((g) => s.gms.slice(0, 2).some((m) => m.teamCode === g.homeTeam || m.teamCode === g.awayTeam));
  regIds = mine.filter((g) => g.phase === "REG").map((g) => g.id).slice(0, 6);
  poIds = mine.filter((g) => g.phase !== "REG" && g.phase !== "PRE").map((g) => g.id);
  before = Object.fromEntries([...regIds, ...poIds].map((id) => [id, digest(s, id)]));
}, 900_000);

afterEach(() => forceEngineStampForTest(undefined));

describe("archived games replay after rollover", () => {
  it("regular-season and playoff games replay byte-identically after changes and two rollovers", () => {
    expect(regIds.length).toBeGreaterThan(0);
    expect(poIds.length).toBeGreaterThan(0);
    moveTheLeagueOn(s);
    rollOver(s);
    // some of the replay squads' players have retired since
    const book = s.replayBook!;
    nRetiredInSquads = Object.values(book.players).filter((p) => s.players[p.id]?.retired).length;
    expect(nRetiredInSquads).toBeGreaterThan(0);
    expect(s.games).toEqual([]);
    for (const id of [...regIds, ...poIds]) {
      expect(s.gameArchive!.find((g) => g.id === id)?.replayInputs, id).toBeDefined();
      expect(replayUnavailableReason(s, s.gameArchive!.find((g) => g.id === id)!), id).toBeNull();
      expect(digest(s, id), id).toBe(before[id]);
    }
    moveTheLeagueOn(s);
    rollOver(s); // a second rollover, nothing played in between
    for (const id of [...regIds, ...poIds]) expect(digest(s, id), id).toBe(before[id]);
    // and a player who is gone from the league altogether does not matter
    for (const p of Object.values(s.replayBook!.players)) delete s.players[p.id];
    for (const id of regIds) expect(digest(s, id), id).toBe(before[id]);
    // the stored score is the replayed score
    for (const id of [...regIds, ...poIds]) {
      const g = s.gameArchive!.find((x) => x.id === id)!;
      const f = (regenerateBroadcast(s, id) as unknown as { finalScore: [number, number] }).finalScore;
      expect([f[0], f[1]]).toEqual([g.homeScore, g.awayScore]);
    }
  }, 600_000);

  it("a different engine stamp refuses the replay with the accurate message, and the right one allows it", () => {
    const g = s.gameArchive!.find((x) => x.id === regIds[0])!;
    expect(g.replayInputs!.engine).toBe(engineStamp());
    expect(replayUnavailableReason(s, g)).toBeNull();
    forceEngineStampForTest("0000000000000000");
    expect(replayUnavailableReason(s, g)).toMatch(/recorded with a different engine version.*score and box score stand/);
    forceEngineStampForTest(undefined);
    expect(replayUnavailableReason(s, g)).toBeNull();
  });

  it("an archived game without stored inputs is refused, never re-run from today's league", () => {
    const g = { ...s.gameArchive!.find((x) => x.id === regIds[0])! };
    delete g.replayInputs;
    const copy = JSON.parse(JSON.stringify(s)) as LeagueState;
    copy.gameArchive = [g];
    expect(replayUnavailableReason(copy, g)).toMatch(/archived without its simulation inputs/);
    expect(regenerateBroadcast(copy, g.id)).toBeNull();
  });

  it("the privacy strip takes the book and every reference from games and archive, and leaves the stored league whole", () => {
    const stored = JSON.stringify(s);
    const copy = JSON.parse(stored) as LeagueState;
    stripReplayInputs(copy);
    const out = JSON.stringify(copy);
    expect(out).not.toContain("replayBook");
    expect(out).not.toContain("replayInputs");
    expect(JSON.stringify(s)).toBe(stored);
  });

  it("neither a replay nor a refusal writes the inputs to the console", () => {
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      regenerateBroadcast(s, regIds[0]!);
      forceEngineStampForTest("ffffffffffffffff");
      replayUnavailableReason(s, s.gameArchive!.find((x) => x.id === regIds[0])!);
      for (const sp of spies) for (const c of sp.mock.calls) expect(JSON.stringify(c)).not.toMatch(/replayBook|replayInputs|"squads"/);
    } finally {
      for (const sp of spies) sp.mockRestore();
    }
  });
});

describe("the archive and its inputs are kept and pruned together", () => {
  it("drops the oldest season's inputs with its games, keeps the others intact, and holds only referenced squads", () => {
    const t = seed();
    const svc = new MockSimulationService();
    const ids: Record<number, string[]> = {};
    const digests: Record<string, string> = {};
    const seasons = ARCHIVE_SEASONS_KEPT + 1;
    for (let i = 0; i < seasons; i++) {
      t.schedule = svc.generateSchedule(t.season, Object.keys(t.teams));
      simulateBlock(t, "REG", 1, 1);
      const season = t.season;
      ids[season] = t.games.filter((g) => t.gms.slice(0, 2).some((m) => m.teamCode === g.homeTeam || m.teamCode === g.awayTeam)).map((g) => g.id);
      for (const id of ids[season]!) digests[id] = digest(t, id);
      rollOver(t, false);
      moveTheLeagueOn(t);
      if (i === 0) {
        // the first season's archive: before anything is dropped
        expect(Object.keys(t.replayBook!.squads).length).toBeGreaterThan(0);
      }
    }
    const first = Math.min(...Object.keys(ids).map(Number));
    expect(t.gameArchive!.some((g) => g.season === first)).toBe(false);
    for (const id of ids[first]!) {
      expect(t.gameArchive!.find((g) => g.id === id)).toBeUndefined();
      expect(regenerateBroadcast(t, id)).toBeNull();
    }
    // every season still held replays exactly
    for (const [season, list] of Object.entries(ids)) {
      if (Number(season) === first) continue;
      for (const id of list) expect(digest(t, id), id).toBe(digests[id]);
    }
    // the book holds exactly the squads and players the archive's games refer to
    const refs = new Set(t.gameArchive!.flatMap((g) => (g.replayInputs ? [g.replayInputs.home, g.replayInputs.away] : [])));
    expect(new Set(Object.keys(t.replayBook!.squads))).toEqual(refs);
    const used = new Set(Object.values(t.replayBook!.squads).flatMap((q) => q.p));
    expect(new Set(Object.keys(t.replayBook!.players))).toEqual(used);
    // a game dropped from the archive takes its inputs with it, even before anything else is simulated
    expect(t.gameArchive!.every((g) => g.replayInputs)).toBe(true);
  }, 900_000);
});
