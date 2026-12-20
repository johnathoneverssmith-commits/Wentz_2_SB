import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { TradeAcceptConfirm, describePackage } from "./TradeAcceptConfirm";

const player = (id: string, name: string, hit: number) =>
  ({
    id,
    name,
    position: "QB",
    overall: 80,
    age: 27,
    contract: { years_remaining: 2, cap_hit_by_year: [hit, hit] },
  }) as never;

describe("describePackage", () => {
  it("lists players with this year's cap hit, picks with none, and sums the hits", () => {
    const s = { players: { a: player("a", "Ann Able", 10), b: player("b", "Bo Baker", 4.5) } } as never;
    const pkg = describePackage(
      s,
      [
        { kind: "player", playerId: "a" },
        { kind: "player", playerId: "b" },
        { kind: "pick", pick: { year: 2027, round: 2, originalTeam: "KC" } } as never,
        { kind: "player", playerId: "gone" },
      ],
      "BUF",
    );
    expect(pkg.lines.map((l) => l.name).slice(0, 2)).toEqual(["Ann Able", "Bo Baker"]);
    expect(pkg.lines).toHaveLength(3); // the unknown player is skipped, not invented
    expect(pkg.capHit).toBe(14.5);
  });
});

describe("TradeAcceptConfirm", () => {
  it("states what goes each way, the cap change, the warning, and that it is final", () => {
    const send = { lines: [{ key: "a", name: "Ann Able", detail: "QB · 80 OVR", capHit: 10 }], capHit: 10 };
    const get = { lines: [{ key: "b", name: "Bo Baker", detail: "QB · 80 OVR", capHit: 4 }], capHit: 4 };
    const html = renderToStaticMarkup(
      createElement(TradeAcceptConfirm, {
        send,
        get,
        warning: "The league vote would block this",
        onConfirm: () => {},
        onCancel: () => {},
      }),
    );
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain("You send");
    expect(html).toContain("Ann Able");
    expect(html).toContain("Bo Baker");
    expect(html).toMatch(/less/); // taking on 4 for 10 sent: less on the cap
    expect(html).toContain("The league vote would block this");
    expect(html).toContain("undone");
    expect(html).toContain("Keep negotiating");
  });
});
