import { ActionError } from "../db.js";
import { get, post, requireUser } from "../http.js";
import { bettingEnabled } from "./config.js";
import { board, passDraftTurn, placeBet, quoteBet, revealSealed } from "./service.js";

/** Betting endpoints. Every one needs a signed-in member with a seat; identity comes from the session, never the body. */
const on = (): void => {
  if (!bettingEnabled()) throw new ActionError("Betting is not enabled on this server.", 404);
};

export function registerBettingRoutes(): void {
  get("/leagues/:id/betting", async (ctx) => (on(), board(ctx.params.id!, requireUser(ctx).id)));
  post("/leagues/:id/betting/quote", async (ctx) => (on(), quoteBet(ctx.params.id!, requireUser(ctx).id, (ctx.body ?? {}) as { legs?: unknown; stake?: unknown })));
  post("/leagues/:id/betting/place", async (ctx) => (on(), placeBet(ctx.params.id!, requireUser(ctx).id, (ctx.body ?? {}) as { token?: unknown; key?: unknown; turn?: unknown })));
  post("/leagues/:id/betting/pass", async (ctx) => (on(), passDraftTurn(ctx.params.id!, requireUser(ctx).id, (ctx.body ?? {}) as { turn?: unknown })));
  // the owner reveals their own sealed bets (a season's, or all): the only thing that ever posts a sealed outcome
  post("/leagues/:id/betting/reveal", async (ctx) => (on(), revealSealed(ctx.params.id!, requireUser(ctx).id, (ctx.body ?? {}) as { season?: unknown })));
}
