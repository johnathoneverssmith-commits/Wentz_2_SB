/**
 * Scouting pilot, flag off: the rookie draft must be byte-identical to the draft before scouting existed.
 * The golden hashes were produced on origin/master @ 2f2eeb4 (before the scouting code), over the draft results,
 * teams, players, class and rookie outcomes after the whole draft is signed. If a deliberate change to the draft
 * moves them, regenerate them on a build without scouting enabled and say so in the commit.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { LeagueState } from "@/domain";
import { createLeague, DEFAULT_CONFIG, fillRosterGaps, recomputeTeamRatings } from "@/state/seed.ts";
import { cleanConfigPatch, runAiPicks, signAiDraftPicks, signUnresolvedHumanPicks } from "@/state/rules.ts";
import { onStageEntered } from "../src/phases.js";

// Re-measured when releases began to owe the unpaid guarantee (contract.guaranteed of seeded veterans and rookies changed;
// nothing else in the draft did). The property pinned is still: flag off === scouting code absent.
const GOLDEN: Record<number, string> = {
  9901: "5b3d2f38b8271c174774e882bd25da2140c9d498ef54d2e21a288c1604d26412",
  9902: "08ea6463eb2fb1f2a1ce4149cfc51e57306d98b9fe000b925676c28d7c04de31",
  9903: "e81ad18578c2de55eab4339fc1faea1f93cd55234696ad69cfc8bce59a80d25f",
};

// The golden hashes were measured on the fictional pool (the default when they were taken), so that is what they pin.
// The default league (real NFL players) is checked for the same property below without a golden.
function draft(seed: number, scouting?: boolean, playerPool: "fictional" | "legacy" = "fictional"): LeagueState {
  const s = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: 1, playerPool, ...(scouting === undefined ? {} : { scouting }) } as any);
  for (const g of s.gms) g.isHuman = false;
  fillRosterGaps(s);
  recomputeTeamRatings(s);
  s.stage = "offseasonDraft" as any;
  onStageEntered(s, "offseasonRetirement");
  let guard = 0;
  while (s.draft && s.draft.currentPickIndex < s.draft.pickOrder.length && guard++ < 600) runAiPicks(s);
  signAiDraftPicks(s);
  signUnresolvedHumanPicks(s);
  recomputeTeamRatings(s);
  return s;
}
const hash = (s: LeagueState) =>
  createHash("sha256").update(JSON.stringify({ r: s.draft!.results, t: s.teams, p: s.players, c: s.draftClass, o: s.rookieOutcomes })).digest("hex");

describe("scouting pilot: flag off", () => {
  for (const seed of Object.keys(GOLDEN).map(Number)) {
    it(`seed ${seed}: the draft matches the pre-scouting golden hash and buys no reports`, () => {
      const s = draft(seed);
      expect(s.scouting).toBeUndefined();
      expect(s.config.scouting).toBeUndefined();
      expect(hash(s)).toBe(GOLDEN[seed]);
    });
  }
  it("config.scouting = false is the same draft as absent", () => {
    expect(hash(draft(9901, false))).toBe(GOLDEN[9901]);
  });
  it("on the default real-player league, absent and false are the same draft, and the flag is still wired", () => {
    // The whole draft, ids included: depth players now take their ids from the seed's own count, so two builds of one
    // seed in one process are identical and nothing has to be left out of the comparison.
    const absent = draft(9901, undefined, "legacy");
    expect(absent.dna).toBeUndefined();
    expect(absent.scouting).toBeUndefined();
    expect(hash(draft(9901, false, "legacy"))).toBe(hash(absent));
    expect(hash(draft(9901, undefined, "legacy"))).toBe(hash(absent)); // same seed, again: reproducible
    expect(hash(draft(9901, true, "legacy"))).not.toBe(hash(absent));
  });
  it("turning it on changes the draft (the flag is wired) and the ledger is cleared once the draft is signed", () => {
    const s = draft(9901, true);
    expect(hash(s)).not.toBe(GOLDEN[9901]);
    expect(s.scouting).toBeUndefined();
  });
  it("online cannot turn it on: the config patch cleaner rejects the key, at setup and creation", () => {
    const base = { stage: "setup", config: DEFAULT_CONFIG } as LeagueState;
    expect(cleanConfigPatch(base, { scouting: true }).ok).toBe(false);
    expect(cleanConfigPatch(base, { scouting: true }, { creating: true }).ok).toBe(false);
  });
});
