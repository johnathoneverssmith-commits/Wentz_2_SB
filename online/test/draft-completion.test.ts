import { describe, expect, it } from "vitest";

import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps } from "@/state/seed.ts";
import {
  applyPick,
  beginDraft,
  completeDraft,
  draftThresholdMet,
  picksMadeBy,
  planAutopicks,
  runAiPicks,
} from "@/state/rules.ts";

import { clearReadinessOnline } from "../src/phases.js";

/**
 * Change 1 — the draft ends on a threshold, not on a button.
 *
 * Manual drafting runs until every human GM has taken the number of picks the
 * commissioner asked for. The moment the last of them does, the rest of the
 * board completes at once. The "every" is the whole point: a draft order can
 * hand one GM two picks before another has had one, and stopping when the
 * fastest GM reaches the number would take the draft away from everyone else
 * mid-round.
 */
function draftingLeague(threshold: number | null): LeagueState {
  const s = createLeague(2468, {
    ...DEFAULT_CONFIG,
    humanGmCount: 2,
    draftSimulateAfterPicks: threshold,
  });
  fillRosterGaps(s);
  s.gms[0]!.teamCode = "KC";
  s.gms[0]!.isHuman = true;
  s.gms[1]!.teamCode = "BUF";
  s.gms[1]!.isHuman = true;
  s.stage = "fantasyDraft";
  clearReadinessOnline(s);
  beginDraft(s, "fantasy");
  runAiPicks(s);
  return s;
}

/** Make one pick for whoever is on the clock, the way a GM would. */
function pickForClock(s: LeagueState): void {
  const best = planAutopicks(s)[0];
  if (best) applyPick(s, best);
  runAiPicks(s);
}

describe("the draft completion threshold", () => {
  it("is not met while any human is short of it", () => {
    const s = draftingLeague(2);
    expect(draftThresholdMet(s)).toBe(false);

    // give one GM all the picks it needs and nobody else any
    let guard = 0;
    while (picksMadeBy(s, "KC") < 2) {
      if (guard++ > 400) throw new Error("KC never got on the clock");
      const onClock = s.draft!.pickOrder[s.draft!.currentPickIndex];
      if (onClock === "BUF") {
        // skip BUF's turn by hand so only KC accumulates
        const best = planAutopicks(s)[0]!;
        applyPick(s, best);
        continue;
      }
      pickForClock(s);
    }
    expect(picksMadeBy(s, "KC")).toBeGreaterThanOrEqual(2);
    // BUF has picks too (it was forced above), so assert on the real rule:
    // it is met only when *both* are at the number
    const met = draftThresholdMet(s);
    expect(met).toBe(picksMadeBy(s, "BUF") >= 2);
  }, 120_000);

  it("is met once every human reaches the number", () => {
    const s = draftingLeague(1);
    let guard = 0;
    while (!draftThresholdMet(s) && s.draft!.currentPickIndex < s.draft!.pickOrder.length) {
      if (guard++ > 400) throw new Error("threshold never met");
      pickForClock(s);
    }
    expect(draftThresholdMet(s)).toBe(true);
    for (const g of s.gms.filter((x) => x.isHuman && x.teamCode)) {
      expect(picksMadeBy(s, g.teamCode), g.teamCode).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);

  it("never fires when the commissioner chose to draft by hand", () => {
    const s = draftingLeague(null);
    let guard = 0;
    while (guard++ < 60) pickForClock(s);
    // dozens of picks in and it still will not take the draft away
    expect(draftThresholdMet(s)).toBe(false);
  }, 240_000);

  it("completes the whole board when it fires", () => {
    const s = draftingLeague(1);
    let guard = 0;
    while (!draftThresholdMet(s)) {
      if (guard++ > 400) throw new Error("threshold never met");
      pickForClock(s);
    }
    const before = s.draft!.currentPickIndex;
    const made = completeDraft(s);

    expect(made).toBeGreaterThan(0);
    expect(s.draft!.currentPickIndex).toBe(s.draft!.pickOrder.length);
    expect(made).toBe(s.draft!.pickOrder.length - before);
    // and every slot on the board actually got somebody
    expect(s.draft!.results).toHaveLength(s.draft!.pickOrder.length);
    for (const r of s.draft!.results) expect(r.selectedId).toBeTruthy();
  }, 180_000);

  it("leaves nobody drafted twice", () => {
    const s = draftingLeague(1);
    let guard = 0;
    while (!draftThresholdMet(s)) {
      if (guard++ > 400) throw new Error("threshold never met");
      pickForClock(s);
    }
    completeDraft(s);
    const taken = s.draft!.results.map((r) => r.selectedId);
    expect(new Set(taken).size).toBe(taken.length);
  }, 180_000);
});

describe("readiness during a draft", () => {
  // Every GM pressing ready used to end the fantasy draft wherever it stood —
  // an HTTP playthrough left it at pick 20 of 640 with twenty players signed
  // league-wide. The board ends the draft; readiness waits for it.
  it("does not move a league off an unfinished board", async () => {
    const { readyUpLocal } = await import("../src/phases.js");
    const s = draftingLeague(2);
    const at = s.draft!.currentPickIndex;
    for (const g of s.gms) if (g.isHuman) s.readiness[g.id] = true;
    expect(readyUpLocal(s)).toBe(false);
    expect(s.stage).toBe("fantasyDraft");
    expect(s.draft!.currentPickIndex).toBe(at);
  });

  it("moves once the board is done", async () => {
    const { readyUpLocal } = await import("../src/phases.js");
    const s = draftingLeague(2);
    completeDraft(s);
    for (const g of s.gms) if (g.isHuman) s.readiness[g.id] = true;
    expect(readyUpLocal(s)).toBe(true);
    expect(s.stage).toBe("fantasyDraftSummary");
  });
});

describe("an absent GM's last hand pick", () => {
  it("completes the board, as the GM's own pick would", async () => {
    const { autopilotAbsent } = await import("../src/phases.js");
    const s = draftingLeague(1);
    // one human makes their pick by hand; the other goes quiet on the clock
    let guard = 0;
    while (draftThresholdMet(s) === false && guard++ < 400) {
      const onClock = s.draft!.pickOrder[s.draft!.currentPickIndex];
      if (onClock === "KC" && picksMadeBy(s, "KC") === 0) pickForClock(s);
      else if (onClock === "BUF") break;
      else runAiPicks(s);
    }
    expect(s.draft!.pickOrder[s.draft!.currentPickIndex]).toBe("BUF");
    expect(autopilotAbsent(s)).toContain("BUF");
    // the board finished and the league moved on, rather than waiting on a
    // pick nobody owed any more
    expect(s.stage).toBe("fantasyDraftSummary");
  });
});

describe("a GM's picks still unsigned when rookie signings close", () => {
  it("are signed by their staff, not lost", async () => {
    const { advanceStage, autopilotAbsent } = await import("../src/phases.js");
    const s = createLeague(1357, { ...DEFAULT_CONFIG, humanGmCount: 2, fantasyDraft: false });
    fillRosterGaps(s);
    s.gms[0]!.teamCode = "KC";
    s.gms[0]!.isHuman = true;
    s.gms[1]!.teamCode = "BUF";
    s.gms[1]!.isHuman = true;
    s.stage = "offseasonRetirement";
    // the contract window and re-signing come first; the commissioner's press plays them out
    for (let i = 0; i < 3 && (s.stage as string) !== "offseasonDraft"; i++) advanceStage(s);
    expect(s.stage as string).toBe("offseasonDraft");
    // nobody shows up: every human pick is the staff's, until the board is done
    for (let i = 0; i < 80 && (s.stage as string) === "offseasonDraft"; i++) {
      if (autopilotAbsent(s).length === 0) runAiPicks(s);
    }
    expect(s.stage).toBe("offseasonDraftSummary");
    const kcPicks = s.draft!.results.filter((r) => r.teamCode === "KC").map((r) => r.selectedId!);
    expect(kcPicks.length).toBeGreaterThan(0);
    expect(kcPicks.every((id) => !s.rookieOutcomes[id])).toBe(true);
    // and the commissioner moves the league on without them
    advanceStage(s);
    expect(s.stage).toBe("freeAgency");
    expect(kcPicks.every((id) => s.rookieOutcomes[id] === "signed")).toBe(true);
    expect(kcPicks.every((id) => s.players[`p_rookie_${id}`]?.nfl_team === "KC")).toBe(true);
  });
});
