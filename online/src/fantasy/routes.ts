/**
 * Fantasy football HTTP surface. Registered by importing this module (one line in `index.ts`).
 * Every route needs a signed-in league member; the store re-checks membership under its lock.
 */
import { ActionError, pool } from "../db.js";
import { get, post, requireUser, type Ctx } from "../http.js";
import { enableFantasy, enroll, fantasyView, humanPick, reconcileBlock, requireMember, setAutopilot, settleDraft, startDraft, submitLineup, withdraw } from "./store.js";

function body(ctx: Ctx): Record<string, unknown> {
  const b = ctx.body;
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}
function str(ctx: Ctx, name: string): string {
  const v = body(ctx)[name];
  if (typeof v !== "string" || v.length === 0 || v.length > 200) throw new ActionError(`That request was missing something (${name}) — reload and try again.`, 400);
  return v;
}
function optStr(ctx: Ctx, name: string): string | undefined {
  return body(ctx)[name] === undefined ? undefined : str(ctx, name);
}
function int(ctx: Ctx, name: string): number {
  const v = body(ctx)[name];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 100000) throw new ActionError(`That request was missing something (${name}) — reload and try again.`, 400);
  return v;
}
function bool(ctx: Ctx, name: string): boolean {
  const v = body(ctx)[name];
  if (typeof v !== "boolean") throw new ActionError(`That request was missing something (${name}) — reload and try again.`, 400);
  return v;
}

get("/leagues/:id/fantasy", async (ctx) => {
  const user = requireUser(ctx);
  const week = Number(ctx.url.searchParams.get("week") ?? "");
  // due AI picks and expired human clocks are made lazily, so a reload always shows a settled draft. A non-member moves nothing.
  await requireMember(pool, ctx.params.id!, user.id);
  await settleDraft(ctx.params.id!).catch(() => 0);
  return fantasyView(ctx.params.id!, user.id, Number.isInteger(week) && week > 0 ? week : undefined);
});
post("/leagues/:id/fantasy/enable", async (ctx) => enableFantasy(ctx.params.id!, requireUser(ctx).id, bool(ctx, "on")));
post("/leagues/:id/fantasy/enroll", async (ctx) => enroll(ctx.params.id!, requireUser(ctx).id));
post("/leagues/:id/fantasy/withdraw", async (ctx) => withdraw(ctx.params.id!, requireUser(ctx).id));
post("/leagues/:id/fantasy/start-draft", async (ctx) => startDraft(ctx.params.id!, requireUser(ctx).id));
post("/leagues/:id/fantasy/draft/pick", async (ctx) => humanPick(ctx.params.id!, requireUser(ctx).id, str(ctx, "playerId"), int(ctx, "pickNo")));
post("/leagues/:id/fantasy/autopilot", async (ctx) => setAutopilot(ctx.params.id!, requireUser(ctx).id, bool(ctx, "on")));
post("/leagues/:id/fantasy/lineup", async (ctx) => {
  const b = body(ctx);
  const starters = b.starters;
  const bench = b.bench;
  if (!starters || typeof starters !== "object" || Array.isArray(starters)) throw new ActionError("That request was missing the starters — reload and try again.", 400);
  if (!Array.isArray(bench) || bench.length > 12 || bench.some((x) => typeof x !== "string")) throw new ActionError("That request had a malformed bench — reload and try again.", 400);
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(starters as Record<string, unknown>)) {
    if (typeof v === "string" && v.length < 100) clean[k] = v;
  }
  return submitLineup(ctx.params.id!, requireUser(ctx).id, { blockFirst: int(ctx, "blockFirst"), rev: int(ctx, "rev"), starters: clean, bench: bench as string[] });
});
post("/leagues/:id/fantasy/correct", async (ctx) => reconcileBlock(ctx.params.id!, requireUser(ctx).id, int(ctx, "blockFirst"), str(ctx, "reason"), optStr(ctx, "requestId")));
