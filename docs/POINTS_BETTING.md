# Points betting

Online leagues only. **Points only**: nothing here can be bought, sold, redeemed or transferred, and points have no
cash value. Draft work; **off unless a server sets `BETTING_ENABLED=1`** (`/features` reports it). Every number below
is **provisional, none is owner-approved**.

## Where things live

| Part | Path |
|---|---|
| Shared wallet (accounts + append-only ledger) | `online/src/economy/` (`ledger.ts`, `config.ts`), tables `points_accounts`, `points_ledger` |
| Betting config (one object) | `online/src/betting/config.ts` (`BETTING_CONFIG`) |
| Pricing (public inputs only, own RNG) | `online/src/betting/pricing.ts` |
| Rules: eligibility, parlay, settlement arithmetic (pure) | `online/src/betting/rules.ts` |
| Which markets are open (stage + schedule only) | `online/src/betting/windows.ts` |
| Quote / place / board / settle / exclusion interface | `online/src/betting/service.ts`, `routes.ts` |
| Checkpoint close hook | `online/src/betting/close.ts`, one call in `withLeagueLocked` (`db.ts`) |
| Screen | `ui-source/src/screens/Betting.tsx`, route `/betting` |

Ownership: the wallet is the economy design's; betting is its first client and the only writer with `ref_kind='bet'`.
Fantasy earnings call `grant` with their own key; event purchases call `spend` / `refundSpend`.

## Markets

Single-game moneyline, spread, total; parlays of 2-3 single-game legs in **different** games; futures: division winner
and league champion (NFL-format leagues only), sold only until the season's first block is simulated. A market is open
for the **next block to be simulated** and closes at the checkpoint that simulates it.

Odds are decimal, integer hundredths. `total return = floor(stake * odds)`, capped (`maxPayout`), and the quote says
when the cap applies. A bet is quoted with stake, odds, total return, net profit, lock rule and settlement rules.

### Pricing

Inputs: public rosters (position, overall), the schedule, divisions, the league's talent scale. Never: `state.games`,
injuries, depth charts, plans, seeds, reveal markers, or whether anything was prepared. `PricingInput` has no such
fields. Team strength is a position-weighted roster score standardised to a 5-point league spread; margin sd 13.2,
total sd 13.4, mean total 40.9, no home edge (the engine measures none). Futures: 2,000 season simulations with a private
generator seeded from league + ratings, so the same inputs print the same price (no rerolls) and the live simulation's
stream is never touched. Hold 4.5% games, 15% futures. **Not calibrated against the engine**; that study is open.

### Correlation

Refused rather than multiplied: two legs on one game, any future in a parlay.

## Own team and purchased events

* Own team: back it to **win** only: its moneyline on its own side, its division, its title. Refused: spread or total on
  its games, its opponent, a division rival's title, any other team's league title (one champion exists, so that is a bet
  against it). Every parlay leg is validated.
* Events: buying an event for or against team T records `betting_team_exclusions` (season-scoped, never deleted) and T
  becomes ineligible for that participant's new bets, every leg, every future.
* Reverse order: an accepted unsettled bet whose `affects` set contains an affected team blocks the purchase
  (`assertNoDependentOpenBets`). The bet is never canceled to make room. Wired into the existing Hooded Figure purchase
  (`actions.ts`), in the same transaction.
* `affects`: a game leg: both teams. A division or title future: the backed team's whole division.
* **Limits.** This does not stop collusion between two participants (A buys against T, B bets on T's opponent), and teams
  outside a future's division can still move its price. A third participant's events are not seen.

## Privacy and the checkpoint

Placement takes the league's row lock, the same one every advancement takes. So a bet is accepted before the checkpoint
or refused after it, with nothing debited. `withLeagueLocked` writes `betting_market_locks` rows under that lock, before the
block is simulated and before the commit, from the job list alone. A prepared-result hit, a miss, a failure or no
preparation make no difference: preparation is never consulted, and bet rows live in their own tables and never touch
`league_state`. Settlement is posted when the owner's own reveal marker covers the game (`visibleGames`), not when the
block is simulated.

## Ledger

`reserve` on acceptance, `settle` (payout, or 0 on a loss) or `release` (push, void) once, keyed `bet:<id>`; a repeat
changes nothing. A corrected result posts only the difference (`correct`, floored at zero, shortfall recorded). A game that
will not be played is voided with `voidGame`; its legs return at 1.00. The same idempotency key is the same bet.

## Departure, removal, firing

The wallet belongs to (user, league) and is kept. Open bets stay live and settle by the reveals of every human GM when the
owner has no seat. A bet is never canceled by a seat change. A bet still open when the season rolls over cannot be read against its season's games, so it is returned in full (never lost, never paid); this means a participant who never reveals gets a refund rather than a loss, a known gap. `openBetsAgainst` reports open bets that touch a newly taken
team; nothing is hooked to it yet (see limits).

## Not done / limits

Not calibrated; the exclusion hook covers only the Hooded Figure purchase (no general event shop exists on master);
no per-block stake budget (one total exposure cap); no hot-seat team-change hook; no early settlement of futures when
a team is eliminated mid-season except the title future after the regular season; no humans-only futures; the browser
journey runs by hand (`online/dev/betting-browser-journey.ts`), not in CI.
