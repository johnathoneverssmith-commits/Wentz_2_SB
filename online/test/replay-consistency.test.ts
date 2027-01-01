import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { seasonShape } from "@/state/leagueFormat.ts";

import * as blocksInternals from "../src/blocks.js";
import { regenerateBroadcast, replayUnavailableReason, simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";

/**
 * Historical replay consistency: a replay offered for a game must be the game that was played, whatever
 * happened to the league afterwards. Played-then-mutated, regenerated, compared with the stored result.
 */
function league(): LeagueState {
  const s = createLeague(3141, { ...DEFAULT_CONFIG, humanGmCount: 2 });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[1]!.teamCode = "BUF";
  for (const g of s.gms.slice(0, 2)) g.isHuman = true;
  return s;
}
const finalOf = (s: LeagueState, id: string): [number, number] => {
  const c = regenerateBroadcast(s, id) as unknown as { finalScore: { home?: number; away?: number } | [number, number] } | null;
  const f = c!.finalScore as unknown as Record<string, number>;
  return [f.home ?? (f as unknown as number[])[0]!, f.away ?? (f as unknown as number[])[1]!];
};
const stored = (s: LeagueState, id: string): [number, number] => {
  const g = s.games.find((x) => x.id === id)!;
  return [g.homeScore, g.awayScore];
};
const allScoresMatch = (s: LeagueState, ids: string[]) => ids.map((id) => [finalOf(s, id), stored(s, id)]);

describe("a replay is the game that was played", () => {
  it("matches the stored regular-season scores straight after the block", () => {
    const s = league();
    simulateBlock(s, "REG", 1, 3);
    const ids = s.games.filter((g) => g.phase === "REG").map((g) => g.id);
    for (const [replayed, original] of allScoresMatch(s, ids)) expect(replayed).toEqual(original);
  }, 300_000);

  it("matches the stored playoff scores", () => {
    const s = league();
    simulateBlock(s, "REG", 1, seasonShape(s).regularSeasonWeeks);
    s.bracket = new (class {})() as never;
    // seed from the standings the way the server does
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return import("@/sim/MockSimulationService").then(({ MockSimulationService }) => {
      s.bracket = new MockSimulationService().seedBracket(s);
      simulatePlayoffBlock(s);
      const ids = s.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE").map((g) => g.id);
      expect(ids.length).toBeGreaterThan(0);
      for (const [replayed, original] of allScoresMatch(s, ids)) expect(replayed).toEqual(original);
    });
  }, 600_000);

  it("a game saved before inputs were stored is refused, not shown as a different game, once a roster or depth chart has changed", () => {
    const s = league();
    simulateBlock(s, "REG", 1, 2);
    // make every result a legacy one: a fingerprint of the league as it stands, no stored inputs
    const { replayInputsFingerprint } = blocksInternals;
    for (const g of s.games) {
      delete g.replayInputs;
      const dressed = (code: string) => Object.values(s.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent && !(g.sidelined?.home.includes(p.id) || g.sidelined?.away.includes(p.id)));
      g.replayCheck = { home: replayInputsFingerprint(s, g.homeTeam, dressed(g.homeTeam)), away: replayInputsFingerprint(s, g.awayTeam, dressed(g.awayTeam)) };
    }
    delete s.replayBook;
    const kcGame = s.games.find((g) => g.homeTeam === "KC" || g.awayTeam === "KC")!;
    const other = s.games.find((g) => g.homeTeam !== "KC" && g.awayTeam !== "KC" && g.homeTeam !== "BUF" && g.awayTeam !== "BUF")!;
    // nothing has changed: every game replays
    for (const g of s.games) expect(replayUnavailableReason(s, g), g.id).toBeNull();
    const before = JSON.stringify(regenerateBroadcast(s, other.id));
    // a staff swap does not matter (staffs are stored on the game)
    for (const c of Object.values(s.coaches)) if (c.role === "HC") c.gameManagement = 1;
    expect(replayUnavailableReason(s, kcGame)).toBeNull();

    // KC's depth chart is reordered after the game
    const chart = (s.depthChart.KC ??= {}) as Record<string, string[]>;
    const roster = Object.values(s.players).filter((p) => p.nfl_team === "KC" && !p.retired && !p.free_agent && p.position === "WR");
    chart.WR = roster.map((p) => p.id).reverse();
    expect(replayUnavailableReason(s, kcGame)).toMatch(/can't be replayed/);
    // a game KC did not play is untouched
    expect(replayUnavailableReason(s, other)).toBeNull();
    expect(JSON.stringify(regenerateBroadcast(s, other.id))).toBe(before);
    delete s.depthChart.KC;

    // a trade after the game
    const star = Object.values(s.players).filter((p) => p.nfl_team === "KC" && !p.retired && !p.free_agent).sort((a, b) => b.overall - a.overall)[0]!;
    star.nfl_team = "BUF";
    expect(replayUnavailableReason(s, kcGame)).toMatch(/can't be replayed/);
    star.nfl_team = "KC";
    expect(replayUnavailableReason(s, kcGame)).toBeNull();

    // a league setting
    s.config.talentImpact = s.config.talentImpact === "extreme" ? "realistic" : "extreme";
    expect(replayUnavailableReason(s, kcGame)).toMatch(/can't be replayed/);
  }, 300_000);

  it("a result saved before the fingerprint existed replays as it always did", () => {
    const s = league();
    simulateBlock(s, "REG", 1, 1);
    const g = s.games[0]!;
    delete g.replayCheck;
    expect(replayUnavailableReason(s, g)).toBeNull();
  }, 300_000);
});
