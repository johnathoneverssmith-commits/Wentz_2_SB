import { beforeEach, describe, expect, it } from "vitest";

import { forgetList, listScope, recallList, rememberList, restore } from "./listMemory";

const DEFAULTS = { search: "", pos: "all", limit: 80 };

describe("list memory scoping", () => {
  beforeEach(() => forgetList("x"));

  it("keeps two leagues, two teams and two drafts apart", () => {
    const base = { seed: 1, team: "KC", generation: "2026:rookie", list: "draft-board" };
    const keys = new Set([
      listScope(base),
      listScope({ ...base, seed: 2 }), // another league
      listScope({ ...base, team: "BUF" }), // another team
      listScope({ ...base, generation: "2027:rookie" }), // the next draft
      listScope({ ...base, list: "roster" }), // another list
    ]);
    expect(keys.size).toBe(5);
  });

  it("does not leak a remembered view into another scope", () => {
    const a = listScope({ seed: 1, team: "KC", generation: 2026, list: "fa" });
    const b = listScope({ seed: 2, team: "KC", generation: 2026, list: "fa" });
    rememberList(a, { search: "mahomes", pos: "QB", limit: 160 });
    expect(restore(recallList(a), DEFAULTS)).toEqual({ search: "mahomes", pos: "QB", limit: 160 });
    expect(restore(recallList(b), DEFAULTS)).toEqual(DEFAULTS);
    forgetList(a);
    expect(restore(recallList(a), DEFAULTS)).toEqual(DEFAULTS);
  });

  it("an empty scope remembers nothing", () => {
    rememberList("", { search: "x" });
    expect(recallList("")).toBeUndefined();
  });
});

describe("restore", () => {
  it("falls back, key by key, on wrong types and values the list no longer offers", () => {
    const out = restore({ search: 5, pos: "XX", limit: 99999, extra: 1 }, DEFAULTS, {
      pos: (v) => ["all", "QB"].includes(v),
      limit: (v) => v <= 4000,
    });
    expect(out).toEqual(DEFAULTS);
  });

  it("keeps the valid keys when only some are stale", () => {
    expect(restore({ search: "ab", pos: "XX" }, DEFAULTS, { pos: (v) => v === "all" })).toEqual({
      search: "ab",
      pos: "all",
      limit: 80,
    });
  });

  it("survives garbage", () => {
    expect(restore(null, DEFAULTS)).toBe(DEFAULTS);
    expect(restore("nope", DEFAULTS)).toBe(DEFAULTS);
    expect(restore({ limit: NaN }, DEFAULTS).limit).toBe(80);
  });
});
