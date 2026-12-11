import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { LeagueState, Player, RandomEvent } from "@/domain";
import { MockSimulationService } from "@/sim/MockSimulationService";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import { emptyReveal } from "@/state/reveal.ts";
import { seasonShape } from "@/state/leagueFormat.ts";
import { wipePreseason } from "@/state/preseasonWipe.ts";
import {
  applyEvent,
  eventAbsentIds,
  firstWeekAfter,
  rollCheckpointEvents,
  redactRandomEventsFor,
  rolloverRandomEvents,
} from "@/state/randomEvents.ts";
import { onStageEntered } from "../src/phases.js";
import { regenerateBroadcast, simulateBlock, simulatePlayoffBlock } from "../src/blocks.js";

/**
 * Random events on the production paths: the stage entry that rolls a
 * checkpoint, the block that plays with its effects, and the replay that must
 * reproduce a game after the events have gone.
 */
function league(frequency: "off" | "medium" | "high" = "high"): LeagueState {
  const s = createLeague(5150, { ...DEFAULT_CONFIG, humanGmCount: 2, eventFrequency: frequency });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  s.gms[1]!.teamCode = "BUF";
  s.gms[1]!.isHuman = true;
  s.schedule = new MockSimulationService().generateSchedule(s.season, Object.keys(s.teams));
  s.stage = "preseason";
  s.week = 1;
  s.reveal = emptyReveal();
  return s;
}

const kc = (s: LeagueState, position: string): Player[] =>
  Object.values(s.players)
    .filter((p) => p.nfl_team === "KC" && !p.retired && !p.free_agent && p.position === position)
    .sort((a, b) => b.overall - a.overall);

function ev(s: LeagueState, over: Partial<RandomEvent> & Pick<RandomEvent, "category" | "sign" | "amount">): RandomEvent {
  return { id: `${over.category}|${over.playerId ?? ""}|${over.amount}`, season: s.season, checkpoint: "preseason", teamCode: "KC", slot: 2, tier: "major", variant: 0, ...over };
}

/** The preseason is played; the league walks into the regular season through the production stage entry. */
function intoRegularSeason(s: LeagueState): void {
  simulateBlock(s, "PRE", 1, seasonShape(s).preseasonWeeks);
  s.stage = "regularSeason";
  s.week = 1;
  onStageEntered(s, "preseason");
}

describe("the checkpoint on the production stage entry", () => {
  it("rolls the preseason checkpoint before the first half is played, and a repeat entry changes nothing", () => {
    const s = league();
    intoRegularSeason(s);
    expect(Object.keys(s.randomEvents!.rolls)).toEqual([`${s.season}|preseason`]);
    const rolls = s.randomEvents!.rolls[`${s.season}|preseason`]!;
    expect(Object.keys(rolls)).toHaveLength(32);
    expect(Object.values(rolls).some((r) => r.events.length > 0)).toBe(true);
    expect(s.games.some((g) => g.phase === "REG" && g.played)).toBe(true);
    const snapshot = JSON.stringify({ r: s.randomEvents, g: s.games.map((g) => [g.id, g.homeScore, g.awayScore]) });
    // the server restarts and the same entry is replayed against the saved league
    const reloaded = JSON.parse(JSON.stringify(s)) as LeagueState;
    onStageEntered(reloaded, "preseason");
    onStageEntered(reloaded, "leagueDevelopments");
    expect(JSON.stringify({ r: reloaded.randomEvents, g: reloaded.games.map((g) => [g.id, g.homeScore, g.awayScore]) })).toBe(snapshot);
  }, 600_000);

  it("rolls the deadline and the end of the season on their own entries, each once", () => {
    const s = league();
    s.stage = "tradeDeadline";
    onStageEntered(s, "regularSeason");
    expect(rollCount(s)).toBe(1);
    onStageEntered(s, "regularSeason");
    expect(rollCount(s)).toBe(1);
    s.stage = "playoffs";
    s.bracket = null;
    onStageEntered(s, "regularSeason");
    expect(Object.keys(s.randomEvents!.rolls).sort()).toEqual([`${s.season}|deadline`, `${s.season}|season`].sort());
  }, 300_000);

  it("with events off, the same games are played as in a league that never heard of them", () => {
    const off = league("off");
    const none = league("off");
    delete none.config.eventFrequency;
    simulateBlock(off, "PRE", 1, 3);
    simulateBlock(none, "PRE", 1, 3);
    onStageEntered(off, "preseason");
    const scores = (s: LeagueState) => s.games.map((g) => `${g.id}:${g.homeScore}-${g.awayScore}`).sort();
    expect(scores(off)).toEqual(scores(none));
    expect(off.games.every((g) => g.eventRatings === undefined)).toBe(true);
  }, 300_000);
});

function rollCount(s: LeagueState): number {
  return Object.keys(s.randomEvents?.rolls ?? {}).length;
}

describe("the games an event reaches", () => {
  it("sits a one-week setback out for exactly one game, and records him as sidelined", () => {
    const s = league("off");
    wipePreseason(s);
    s.stage = "regularSeason";
    const qb = kc(s, "QB")[0]!;
    s.randomEvents = { rolls: {}, ratingMods: [], absences: [], capEntries: [], appeal: [], reputation: {} };
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -1, weeks: 1, playerId: qb.id, tier: "minor" }));
    simulateBlock(s, "REG", 1, 3);
    const kcGames = s.games.filter((g) => g.phase === "REG" && (g.homeTeam === "KC" || g.awayTeam === "KC")).sort((a, b) => a.week - b.week);
    const sat = (g: (typeof kcGames)[number]) => [...(g.sidelined?.home ?? []), ...(g.sidelined?.away ?? [])].includes(qb.id);
    expect(kcGames.length).toBeGreaterThanOrEqual(2);
    expect(kcGames.map((g) => [g.week, sat(g)]).filter(([, x]) => x)).toEqual([[1, true]]);
  }, 300_000);

  it("replays a game exactly: before the event, after it, once it has expired", () => {
    const s = league("off");
    wipePreseason(s);
    s.stage = "regularSeason";
    s.randomEvents = { rolls: {}, ratingMods: [], absences: [], capEntries: [], appeal: [], reputation: {} };
    // a big, visible shift across KC's offence
    const shifted = [kc(s, "QB")[0]!, kc(s, "WR")[0]!, kc(s, "WR")[1]!, kc(s, "RB")[0]!, kc(s, "TE")[0]!];
    for (const p of shifted) applyEvent(s, ev(s, { category: "ratings", sign: 1, amount: 3, playerId: p.id, id: `r|${p.id}` }));
    // and one setback, so the replay's sidelined list is exercised too
    const sub = kc(s, "WR")[2]!;
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -1, weeks: 1, playerId: sub.id, tier: "minor" }));
    simulateBlock(s, "REG", 1, 2);
    const game = s.games.find((g) => g.phase === "REG" && g.week === 1 && (g.homeTeam === "KC" || g.awayTeam === "KC"))!;
    expect(game.eventRatings).toBeTruthy();
    expect(Object.keys(game.eventRatings!).sort()).toEqual(shifted.map((p) => p.id).sort());

    const original = JSON.stringify(regenerateBroadcast(s, game.id));
    expect(JSON.parse(original).drives.length).toBeGreaterThan(5);

    // the event as it stands now is irrelevant: expire everything, as the rollover does
    s.randomEvents!.ratingMods = [];
    s.randomEvents!.absences = [];
    expect(JSON.stringify(regenerateBroadcast(s, game.id))).toBe(original);
    // a different event added since changes nothing about a game already played
    applyEvent(s, ev(s, { category: "ratings", sign: -1, amount: -3, playerId: kc(s, "OT")[0]!.id, id: "later" }));
    expect(JSON.stringify(regenerateBroadcast(s, game.id))).toBe(original);
    // the year turns over and last year's events are pruned from the league
    const archived = JSON.parse(JSON.stringify(game)) as typeof game;
    const nextYear = JSON.parse(JSON.stringify(s)) as LeagueState;
    nextYear.season += 1;
    rolloverRandomEvents(nextYear);
    expect(nextYear.randomEvents!.ratingMods).toHaveLength(0);
    // what a game keeps, the archive keeps
    expect(archived.eventRatings).toEqual(game.eventRatings);
    expect(archived.sidelined).toEqual(game.sidelined);

    // and the ledger is what carries it: without it the replay would be another game
    const stripped = JSON.parse(JSON.stringify(s)) as LeagueState;
    delete stripped.games.find((g) => g.id === game.id)!.eventRatings;
    expect(JSON.stringify(regenerateBroadcast(stripped, game.id))).not.toBe(original);
  }, 600_000);

  it("a game before the event keeps its own history: the preseason never carries one", () => {
    const s = league("off");
    s.randomEvents = { rolls: {}, ratingMods: [], absences: [], capEntries: [], appeal: [], reputation: {} };
    applyEvent(s, ev(s, { category: "ratings", sign: 1, amount: 3, playerId: kc(s, "QB")[0]!.id }));
    simulateBlock(s, "PRE", 1, 2);
    expect(s.games.every((g) => g.eventRatings === undefined)).toBe(true);
    const g = s.games.find((x) => x.phase === "PRE")!;
    const before = JSON.stringify(regenerateBroadcast(s, g.id));
    s.randomEvents!.ratingMods = [];
    expect(JSON.stringify(regenerateBroadcast(s, g.id))).toBe(before);
  }, 300_000);

  it("window of an absence is the checkpoint's: the deadline's does not reach the first half", () => {
    const s = league("off");
    const wr = kc(s, "WR")[0]!;
    s.randomEvents = { rolls: {}, ratingMods: [], absences: [], capEntries: [], appeal: [], reputation: {} };
    applyEvent(s, ev(s, { checkpoint: "deadline", category: "availability", sign: -1, amount: -2, weeks: 2, playerId: wr.id }));
    const d = firstWeekAfter(s, "deadline");
    expect(eventAbsentIds(s, "REG", d - 1).has(wr.id)).toBe(false);
    expect(eventAbsentIds(s, "REG", d).has(wr.id)).toBe(true);
  });
});

describe("every roster builder reads events", () => {
  const roots = ["src", "../ui-source/src/sim", "../ui-source/src/state", "../ui-source/src/screens"];
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f) ? [p] : [];
    });

  it("no code path builds a game squad around the events (availableRoster is only called by squadForGame)", () => {
    const offenders: string[] = [];
    for (const root of roots) {
      for (const f of walk(join(__dirname, "..", root))) {
        if (/state\/(injuries|randomEvents)\.ts$/.test(f)) continue;
        const text = readFileSync(f, "utf8");
        if (/\bavailableRoster\s*\(/.test(text)) offenders.push(f);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("what each viewer is sent", () => {
  function twoCheckpoints(): LeagueState {
    const s = league();
    intoRegularSeason(s);
    s.stage = "tradeDeadline";
    onStageEntered(s, "regularSeason");
    return s;
  }
  const clone = (s: LeagueState): LeagueState => JSON.parse(JSON.stringify(s)) as LeagueState;

  it("hides a checkpoint until that GM has watched the block before it", () => {
    const s = twoCheckpoints();
    const shape = seasonShape(s);
    const early = clone(s);
    redactRandomEventsFor(early, "gm", "KC", (phase) => (phase === "PRE" ? shape.preseasonWeeks : 0));
    expect(Object.keys(early.randomEvents!.rolls)).toEqual([`${s.season}|preseason`]);
    expect(early.randomEvents!.ratingMods.every((m) => m.eventId.startsWith(`${s.season}|preseason|`))).toBe(true);
    const none = clone(s);
    redactRandomEventsFor(none, "gm", "KC", () => 0);
    expect(Object.keys(none.randomEvents!.rolls)).toEqual([]);
    const all = clone(s);
    redactRandomEventsFor(all, "gm", "KC", () => 99);
    expect(Object.keys(all.randomEvents!.rolls)).toHaveLength(2);
  });

  it("shows owner and fan events of CPU teams to nobody, human teams' to everyone, and one's own meters only", () => {
    const s = twoCheckpoints();
    const rolls = s.randomEvents!.rolls;
    const mk = (team: string, category: "owner" | "fans"): RandomEvent => ev(s, { category, sign: 1, amount: 3, teamCode: team, id: `${s.season}|preseason|${team}|9` });
    const roll = rolls[`${s.season}|preseason`]!;
    roll["KC"]!.events.push(mk("KC", "owner"));
    roll["BUF"]!.events.push(mk("BUF", "fans"));
    roll["DAL"]!.events.push(mk("DAL", "owner"));
    s.randomEvents!.reputation = { KC: { gmId: "a", owner: 3, fans: 0 }, BUF: { gmId: "b", owner: 0, fans: 3 }, DAL: { gmId: "c", owner: 3, fans: 0 } };
    const view = clone(s);
    redactRandomEventsFor(view, "gm", "KC", () => 99);
    const seen = Object.values(view.randomEvents!.rolls[`${s.season}|preseason`]!).flatMap((r) => r.events).filter((e) => e.category === "owner" || e.category === "fans");
    expect(seen.map((e) => e.teamCode).sort()).toEqual(["BUF", "KC"]);
    expect(Object.keys(view.randomEvents!.reputation)).toEqual(["KC"]);
  });

  it("takes a hidden checkpoint's meter movement out of the viewer's own meter", () => {
    const s = twoCheckpoints();
    const id = `${s.season}|deadline|KC|9`;
    s.randomEvents!.rolls[`${s.season}|deadline`]!["KC"]!.events.push(ev(s, { category: "owner", sign: 1, amount: 10, id, checkpoint: "deadline" }));
    s.randomEvents!.reputation = { KC: { gmId: "a", owner: 10, fans: 0 } };
    const view = clone(s);
    redactRandomEventsFor(view, "gm", "KC", (phase) => (phase === "PRE" ? 99 : 0));
    expect(view.randomEvents!.reputation["KC"]!.owner).toBe(0);
  });
});

describe("a replay keeps everything a game was played with, together", () => {
  function eventful(): LeagueState {
    const s = league("off");
    wipePreseason(s);
    s.stage = "regularSeason";
    s.randomEvents = { rolls: {}, ratingMods: [], absences: [], capEntries: [], appeal: [], reputation: {} };
    for (const p of [kc(s, "QB")[0]!, kc(s, "WR")[0]!, kc(s, "RB")[0]!]) applyEvent(s, ev(s, { category: "ratings", sign: 1, amount: 3, playerId: p.id, id: `r|${p.id}` }));
    applyEvent(s, ev(s, { category: "availability", sign: -1, amount: -1, weeks: 1, playerId: kc(s, "WR")[2]!.id, tier: "minor" }));
    // a human team's plan, so a plan edit afterwards would show if the replay read it
    s.gamePlans = { ...(s.gamePlans ?? {}), KC: { ...(s.gamePlans?.["KC"] ?? ({} as never)), tempo: 1 } as never };
    simulateBlock(s, "REG", 1, 2);
    return s;
  }
  const cast = (s: LeagueState, id: string) => JSON.stringify(regenerateBroadcast(s, id));

  it("is identical after the events expire, the season rolls over, the plan is edited and the coaches are replaced or deleted", () => {
    const s = eventful();
    const game = s.games.find((g) => g.phase === "REG" && g.week === 1 && (g.homeTeam === "KC" || g.awayTeam === "KC"))!;
    expect(game.eventRatings && game.staffs && game.plans).toBeTruthy();
    const original = cast(s, game.id);
    // events expire and the year rolls
    s.randomEvents!.ratingMods = [];
    s.randomEvents!.absences = [];
    rolloverRandomEvents(s);
    expect(cast(s, game.id)).toBe(original);
    // the GM rewrites the plan
    s.gamePlans = { ...s.gamePlans, KC: { ...(s.gamePlans!["KC"] as object), tempo: 0, passRate: 0.9 } as never };
    expect(cast(s, game.id)).toBe(original);
    // coaches are moved around, then every coach is deleted
    const staffed = Object.values(s.coaches).filter((c) => c.team);
    const teams = staffed.map((c) => c.team);
    staffed.forEach((c, i) => { c.team = teams[(i + 5) % teams.length]!; });
    expect(cast(s, game.id)).toBe(original);
    for (const id of Object.keys(s.coaches)) delete s.coaches[id];
    expect(cast(s, game.id)).toBe(original);
  }, 600_000);

  it("keeps the same record on playoff games, and in the archive", () => {
    const s = eventful();
    s.stage = "playoffs";
    s.bracket = new MockSimulationService().seedBracket(s);
    // a team that is actually in the first round, so the event reaches a playoff game
    const team = s.bracket.matchups.find((m) => m.round === "WC" && m.highSeed && m.lowSeed)!.highSeed!.code;
    const qb = Object.values(s.players).filter((p) => p.nfl_team === team && !p.retired && p.position === "QB").sort((a, b) => b.overall - a.overall)[0]!;
    applyEvent(s, ev(s, { category: "ratings", sign: -1, amount: -2, playerId: qb.id, id: "post|qb", checkpoint: "season", teamCode: team }));
    simulatePlayoffBlock(s, 1);
    const post = s.games.filter((g) => g.phase !== "REG" && g.phase !== "PRE" && g.played);
    expect(post.length).toBeGreaterThan(0);
    for (const g of post) expect(g.staffs && g.plans, `${g.id}`).toBeTruthy();
    expect(post.some((g) => g.eventRatings)).toBe(true);
  }, 600_000);
});
