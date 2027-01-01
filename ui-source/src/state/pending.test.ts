import { describe, expect, it } from "vitest";

import { sendOnce, usePending } from "./pending";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const later = () => {
  let done!: (v: number) => void;
  const answer = new Promise<number>((r) => (done = r));
  return { answer, done };
};

describe("a press that is still out", () => {
  it("is joined, not sent again, until it is answered", async () => {
    let sent = 0;
    const first = later();
    const a = sendOnce("/x", "{}", () => (sent++, first.answer));
    const b = sendOnce("/x", "{}", () => (sent++, first.answer));
    expect(sent).toBe(1);
    first.done(7);
    expect(await Promise.all([a, b])).toEqual([7, 7]);
    await sendOnce("/x", "{}", async () => sent++);
    expect(sent).toBe(2);
  });

  it("keeps A, B, A as three presses, and two flips as two", async () => {
    let sent = 0;
    const hold = later();
    const send = () => (sent++, hold.answer);
    const all = [sendOnce("/y", "A", send), sendOnce("/y", "B", send), sendOnce("/y", "A", send)];
    all.push(sendOnce("/l/actions/draft-target", "{}", send), sendOnce("/l/actions/draft-target", "{}", send));
    expect(sent).toBe(5);
    hold.done(0);
    await Promise.all(all);
  });
});

/** What the "Working on it" notice sees. */
const working = (): boolean => renderToStaticMarkup(createElement(() => createElement("i", null, String(usePending())))) === "<i>true</i>";

describe("a request nobody pressed", () => {
  it("is not reported as work being waited on, until a press joins it", async () => {
    const hold = later();
    const a = sendOnce("/l/plan-preview", "{}", () => hold.answer, true);
    expect(working()).toBe(false);
    const b = sendOnce("/l/plan-preview", "{}", () => hold.answer);
    expect(working()).toBe(true);
    hold.done(1);
    await Promise.all([a, b]);
    expect(working()).toBe(false);
  });
});
