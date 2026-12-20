import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RemovedMembersView, type RemovedMember } from "./ReadmitRemoved";

const m = (over: Partial<RemovedMember> = {}): RemovedMember => ({
  userId: "u1", name: "Priya", teamCode: "BUF", removedAt: "2026-01-01T00:00:00Z", readmitted: false, ...over,
});
const html = (removed: RemovedMember[], note: string | null = null, busy = false) =>
  renderToStaticMarkup(createElement(RemovedMembersView, { removed, busy, note, onReadmit: () => {} }));

describe("RemovedMembersView", () => {
  it("renders nothing when nobody was removed", () => {
    expect(html([])).toBe("");
  });
  it("names each removed member, offers 'allow back', and says it is only permission", () => {
    const out = html([m()]);
    expect(out).toContain("Priya");
    expect(out).toContain("was BUF");
    expect(out).toContain("allow back");
    expect(out).toMatch(/invite code and an open seat/);
  });
  it("marks someone already allowed back and disables the button", () => {
    const out = html([m({ readmitted: true })]);
    expect(out).toContain("allowed back");
    expect(out).toMatch(/<button[^>]*disabled/);
  });
  it("shows a server refusal", () => {
    expect(html([m()], "Only the commissioner can do that.")).toContain("Only the commissioner can do that.");
  });
});
