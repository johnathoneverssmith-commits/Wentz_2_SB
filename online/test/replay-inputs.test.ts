import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { archiveSeasonGames, findGame } from "@/state/gameHistory.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { applySeasonAging, createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";

import { regenerateBroadcast, replayUnavailableReason, simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";
import { stripReplayInputs } from "../src/privacyView.js";
import { pruneReplayBook } from "../src/replayBook.js";

/**
 * A game stores the inputs it was simulated from, so its replay is the played game after the league has moved on:
 * a trade, a cut, a depth-chart change, a staff change, a settings change, and a season rollover.
 */
function league(): LeagueState {
  const s = createLeague(3141, { ...DEFAULT_CONFIG, humanGmCount: 2 });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[1]!.teamCode = "BUF";
  for (const g of s.gms.slice(0, 2)) g.isHuman = true;
  return s;
}
const snap = (s: LeagueState, ids: string[]) => ids.map((id) => JSON.stringify(regenerateBroadcast(s, id)));
const roster = (s: LeagueState, team: string) => Object.values(s.players).filter((p) => p.nfl_team === team && !p.retired && !p.free_agent);

/** every way the league can move that a replay used to read from the league as it stands */
function moveTheLeagueOn(s: LeagueState): void {
  // a trade: KC's best player to BUF, BUF's best to KC
  const kc = roster(s, "KC").sort((a, b) => b.overall - a.overall)[0]!;
  const buf = roster(s, "BUF").sort((a, b) => b.overall - a.overall)[0]!;
  kc.nfl_team = "BUF";
  buf.nfl_team = "KC";
  // a cut (released into free agency) and a retirement
  const cut = roster(s, "KC").filter((p) => p.id !== buf.id)[3]!;
  cut.free_agent = true;
  cut.nfl_team = "FA";
  roster(s, "BUF").filter((p) => p.id !== kc.id)[5]!.retired = true;
  // depth charts, reversed, for everyone
  for (const code of Object.keys(s.teams)) {
    const chart: Record<string, string[]> = {};
    for (const pos of ["QB", "WR", "RB", "TE", "CB", "S"]) chart[pos] = roster(s, code).filter((p) => p.position === pos).map((p) => p.id).reverse();
    s.depthChart[code] = chart;
  }
  // a staff change
  for (const c of Object.values(s.coaches)) {
    c.gameManagement = 1;
  }
  // settings
  s.config.talentImpact = s.config.talentImpact === "extreme" ? "realistic" : "extreme";
  s.offenseAdjust = (s.offenseAdjust ?? 0) + 4;
  // ratings drift
  for (const p of Object.values(s.players)) {
    p.overall = Math.max(1, p.overall - 7);
    for (const k of Object.keys(p.attributes)) p.attributes[k] = Math.max(1, (p.attributes[k] as number) - 7);
  }
}

describe("a replay is the game that was played, however the league moves on", () => {
  it("regular season: the whole broadcast is identical after trade, cut, depth, staff and settings changes", () => {
    const s = league();
    simulateBlock(s, "REG", 1, 3);
    const ids = s.games.map((g) => g.id);
    expect(ids.length).toBeGreaterThan(30);
    const before = snap(s, ids);
    for (const g of s.games) expect(g.replayInputs, g.id).toBeDefined();
    moveTheLeagueOn(s);
    for (const g of s.games) expect(replayUnavailableReason(s, g), g.id).toBeNull();
    expect(snap(s, ids)).toEqual(before);
    // and the stored score is what the replay says
    for (const g of s.games) {
      const f = (regenerateBroadcast(s, g.id) as unknown as { finalScore: [number, number] }).finalScore;
      expect([f[0], f[1]]).toEqual([g.homeScore, g.awayScore]);
    }
  }, 300_000);

  it("playoffs: identical after the league moves on", async () => {
    const s = league();
    simulateBlock(s, "REG", 1, seasonShape(s).regularSeasonWeeks);
    s.bracket = new MockSimulationService().seedBracket(s);
    simulatePlayoffBlock(s);
    const ids = s.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE").map((g) => g.id);
    expect(ids.length).toBeGreaterThan(0);
    const before = snap(s, ids);
    moveTheLeagueOn(s);
    expect(snap(s, ids)).toEqual(before);
    for (const id of ids) {
      const g = s.games.find((x) => x.id === id)!;
      const f = (regenerateBroadcast(s, id) as unknown as { finalScore: [number, number] }).finalScore;
      expect([f[0], f[1]]).toEqual([g.homeScore, g.awayScore]);
    }
  }, 600_000);

  it("stays the same game across a season rollover, from the archive, which keeps the inputs of the games it keeps", () => {
    const s = league();
    simulateBlock(s, "REG", 1, 2);
    const ids = s.games.map((g) => g.id);
    const before = snap(s, ids.slice(0, 6));
    // the rollover's own steps: archive, new season, aging, the season's games cleared, inputs pruned
    archiveSeasonGames(s, { gated: true });
    s.season += 1;
    applySeasonAging(s, s.season);
    moveTheLeagueOn(s);
    s.games = [];
    pruneReplayBook(s);
    // the archive holds the human teams' games with their inputs; those replay as played (replay-archive.test.ts)
    expect(s.gameArchive!.length).toBeGreaterThan(0);
    expect(s.gameArchive!.every((g) => g.replayInputs !== undefined)).toBe(true);
    const mine = s.gameArchive!.map((g) => g.id).filter((id) => ids.slice(0, 6).includes(id));
    expect(snap(s, mine)).toEqual(before.filter((_, i) => mine.includes(ids[i]!)));
    // a game the archive does not keep (a CPU-only game) is gone with the season, and so are its inputs
    const cpuOnly = ids.find((id) => !s.gameArchive!.some((g) => g.id === id))!;
    expect(regenerateBroadcast(s, cpuOnly)).toBeNull();
    expect(findGame(s, s.gameArchive![0]!.id)).toBeDefined();
  }, 300_000);

  it("a game saved before inputs were stored keeps the old rule: replayed while its fingerprint matches, else refused", () => {
    const s = league();
    simulateBlock(s, "REG", 1, 1);
    const g = s.games[0]!;
    delete g.replayInputs;
    delete s.replayBook;
    // no fingerprint at all: replays as it always did
    expect(replayUnavailableReason(s, g)).toBeNull();
    // a fingerprint that no longer matches today's league: refused with the accurate message, the box score stands
    g.replayCheck = { home: "00000000", away: "00000000" };
    expect(replayUnavailableReason(s, g)).toMatch(/can't be replayed play by play any more/);
  }, 300_000);

  it("the privacy strip removes every stored input from a copy and leaves the stored league whole", () => {
    const s = league();
    simulateBlock(s, "REG", 1, 1);
    const stored = JSON.stringify(s);
    const copy = JSON.parse(stored) as LeagueState;
    stripReplayInputs(copy);
    const out = JSON.stringify(copy);
    expect(copy.replayBook).toBeUndefined();
    expect(copy.games.every((g) => g.replayInputs === undefined)).toBe(true);
    expect(out).not.toContain("replayBook");
    expect(out).not.toContain("replayInputs");
    expect(out.length).toBeLessThan(stored.length);
    expect(JSON.stringify(s)).toBe(stored);
  }, 300_000);

  it("measures what a season of inputs costs", () => {
    const s = league();
    simulateBlock(s, "PRE", 1, 3);
    simulateBlock(s, "REG", 1, seasonShape(s).regularSeasonWeeks);
    s.bracket = new MockSimulationService().seedBracket(s);
    simulatePlayoffBlock(s);
    const book = JSON.stringify(s.replayBook);
    const refs = JSON.stringify(s.games.map((g) => g.replayInputs));
    const whole = JSON.stringify(s).length;
    console.log(`replay inputs: book ${(book.length / 1024).toFixed(0)}KB, refs ${(refs.length / 1024).toFixed(0)}KB, league ${(whole / 1024 / 1024).toFixed(2)}MB, games ${s.games.length}, squads ${Object.keys(s.replayBook!.squads).length}, players ${Object.keys(s.replayBook!.players).length}`);
    expect(book.length + refs.length).toBeLessThan(4 * 1024 * 1024);
  }, 900_000);
});
