import { afterEach, beforeEach, describe, expect, it } from "vitest";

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

describe("storage that fails or holds garbage", () => {
  const realWindow = (globalThis as { window?: unknown }).window;
  const withStorage = (storage: unknown): void => {
    (globalThis as { window?: unknown }).window = { sessionStorage: storage };
  };
  afterEach(() => {
    (globalThis as { window?: unknown }).window = realWindow;
  });

  it("reading and writing survive a storage that throws on every call", () => {
    const boom = () => {
      throw new Error("SecurityError");
    };
    withStorage({ getItem: boom, setItem: boom, removeItem: boom });
    const scope = "boom|KC|1|list";
    expect(() => rememberList(scope, { search: "x" })).not.toThrow();
    // the in-memory copy still serves this tab
    expect(recallList(scope)).toEqual({ search: "x" });
    expect(() => forgetList(scope)).not.toThrow();
    expect(recallList(scope)).toBeUndefined();
  });

  it("reading survives a storage object that throws when it is only touched", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      get() {
        throw new Error("storage blocked");
      },
    });
    try {
      expect(recallList("blocked|x")).toBeUndefined();
      expect(() => rememberList("blocked|x", { a: 1 })).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: realWindow });
    }
  });

  it.each(["{not json", "", "null", "123", '"str"', "[1,2,3]", '{"search":{"x":1},"limit":"80","pos":null}'])(
    "malformed stored value %j falls back to the defaults",
    (raw) => {
      withStorage({ getItem: () => raw, setItem: () => {}, removeItem: () => {} });
      expect(restore(recallList("junk|scope"), DEFAULTS)).toEqual(DEFAULTS);
    },
  );
});
