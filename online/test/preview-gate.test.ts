import { describe, expect, it } from "vitest";

import { withPreviewSlot } from "../src/previewGate.js";

const busy = () => new Error("busy");
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

describe("preview gate", () => {
  it("refuses a second preview from the same user while one runs, then frees the slot", async () => {
    const g = gate();
    const first = withPreviewSlot("u1", busy, () => g.p.then(() => 1));
    await expect(withPreviewSlot("u1", busy, async () => 2)).rejects.toThrow("busy");
    g.open();
    expect(await first).toBe(1);
    expect(await withPreviewSlot("u1", busy, async () => 3)).toBe(3);
  });

  it("frees the slot when the job throws, and caps the server overall", async () => {
    await expect(withPreviewSlot("u2", busy, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await withPreviewSlot("u2", busy, async () => "ok")).toBe("ok");
    const g = gate();
    const running = ["a", "b", "c", "d"].map((u) => withPreviewSlot(u, busy, () => g.p));
    await expect(withPreviewSlot("e", busy, async () => 0)).rejects.toThrow("busy");
    g.open();
    await Promise.all(running);
  });
});
