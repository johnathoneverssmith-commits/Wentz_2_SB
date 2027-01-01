import type { ShopKind } from "@/sim/OnlineLeagueClient";

/** What the fortune shop says before it takes points, and when it is shut. */
export const SHOP_CLOSED = "The fortune shop is not open in this league. The commissioner can turn it on in League Setup, under Side games.";

export function shopConfirm(kind: ShopKind, name: string, price: number, team: string, bothBlocks: boolean): string {
  const bar = kind === "jinx" ? `for the rest of the season` : `for ${bothBlocks ? "either block" : "the block"} it lands in`;
  return `Spend ${price} points on ${name} (${team})? It tilts the odds; it does not guarantee a result. You won't be able to bet on ${team} ${bar}.`;
}
