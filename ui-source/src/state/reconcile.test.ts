import { describe, expect, it } from "vitest";

import { checkpointToken } from "./seasonSegments";
import { reconcileAfterUnanswered, type Position } from "./reconcile";

const at = (stage: string, checkpoint: string | null): Position => ({ stage, checkpoint });
const noSleep = async () => undefined;

/** a server that answers with each position in turn, then keeps answering the last */
const script = (...positions: (Position | null)[]) => {
  let i = 0;
  return async () => {
    const p = positions[Math.min(i, positions.length - 1)] ?? null;
    i += 1;
    return p;
  };
};

describe("finding out what an unanswered check-in did", () => {
  const before = at("regularSeason", "reg:0");

  it("the reply was lost but the block committed: the league is somewhere else on the first read", async () => {
    expect(await reconcileAfterUnanswered({ before, read: script(at("regularSeason", "reg:1")), sleep: noSleep })).toBe("moved");
  });

  it("the block is still being played: keeps reading until it lands, rather than calling it a failure", async () => {
    let waits = 0;
    const v = await reconcileAfterUnanswered({
      before,
      read: script(before, before, before, at("tradeDeadline", null)),
      sleep: noSleep,
      onWait: () => waits++,
    });
    expect(v).toBe("moved");
    expect(waits).toBe(3);
  });

  it("the press never took effect: reachable and unchanged for the whole window", async () => {
    expect(await reconcileAfterUnanswered({ before, read: script(before), sleep: noSleep, everyMs: 10_000, maxMs: 60_000 })).toBe("unchanged");
  });

  it("the server cannot be read at all: says so, claims nothing", async () => {
    expect(await reconcileAfterUnanswered({ before, read: script(null), sleep: noSleep, everyMs: 10_000, maxMs: 30_000 })).toBe("unreachable");
  });

  it("a read that fails once and then shows the move still counts as moved", async () => {
    const reads = [null, at("regularSeason", "reg:1")];
    let i = 0;
    expect(await reconcileAfterUnanswered({ before, read: async () => reads[i++] ?? null, sleep: noSleep })).toBe("moved");
  });

  it("is bounded: with a league that never moves it stops after maxMs", async () => {
    let reads = 0;
    await reconcileAfterUnanswered({ before, read: async () => (reads++, before), sleep: noSleep, everyMs: 4_000, maxMs: 20_000 });
    expect(reads).toBe(6);
  });
});

describe("naming the checkpoint a press was for", () => {
  it("changes with every block and every playoff round, so a repeated press is distinguishable", () => {
    const base = { season: 2027, stage: "regularSeason", tradeDeadline: null, bracket: null } as never;
    const a = checkpointToken({ ...(base as object), seasonSegments: { ends: [4, 9, 13, 18], index: 0 } } as never);
    const b = checkpointToken({ ...(base as object), seasonSegments: { ends: [4, 9, 13, 18], index: 1 } } as never);
    expect([a, b]).toEqual(["2027:reg:0", "2027:reg:1"]);
    const bracket = (decided: number) => ({ currentRound: "DIV", matchups: Array.from({ length: 6 }, (_, i) => ({ winner: i < decided ? "X" : null })) });
    expect(checkpointToken({ stage: "playoffs", bracket: bracket(4) } as never)).not.toBe(checkpointToken({ stage: "playoffs", bracket: bracket(6) } as never));
    expect(checkpointToken({ stage: "offseasonDraft" } as never)).toBeNull();
  });
});
