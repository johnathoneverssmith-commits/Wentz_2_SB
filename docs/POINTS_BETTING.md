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

## Locking, privacy and the checkpoint

One order everywhere: **league row** (advancement and league actions only) -> **market window row** -> **wallet row(s)**
(ascending user id) -> **exclusion rows** (read as committed).

* **Placement never takes the league row.** It reads the committed league (plain read), prices outside any transaction,
  then in its own short transaction takes each window row `FOR SHARE NOWAIT`, then the wallet `FOR UPDATE`, then reads the
  committed exclusions and open exposure, then inserts the bet and reserves the stake. A window being closed is refused at
  once with a 409 and nothing debited; placement never waits through a simulation, and an advancement is delayed only by a
  placement already holding the window (a few milliseconds).
* **The advancement closes the window.** `withLeague` calls `closeMarketsForJobs` under the league row, before the
  simulation and before commit; it UPDATEs `betting_market_locks.status` to `closed` and holds that row to commit. The job
  list is its only input. A bet is accepted before the checkpoint or refused after it, in every interleaving.
* **An event purchase takes the buyer's wallet row first** (`assertNoDependentOpenBets`), then checks open bets, then records
  the exclusion. Bet-first and purchase-first both end with exactly one of them standing.
* **Preparation (#155).** Betting writes only its own tables, fires no league-commit event, and never reads or changes a
  prepared entry, its version or the debounce. A prepared-result hit, a miss, a failure or no preparation make no
  difference to any quote, acceptance, market or settlement. Settlement is posted when the owner's own reveal marker
  covers the result (`visibleGames`), not when a block is simulated.

## Per-market gates and activation

Every kind of market has its own gate: `moneyline`, `spread`, `total`, `future`, `parlay`. All are off unless named in
`BETTING_MARKETS` (comma list; `all` opens everything and is what tests use). Opening one never opens another; a parlay
needs its own gate and each leg's. A gate that closes later never strands a bet already placed.

Betting also refuses to activate (no quote, placement or market; the board says so; `/features` reports `betting: false`;
no account is opened by looking) unless `prerequisites.ts` finds: private per-league randomness (#152: `hiddenDraws`
module and this league's stored secret) and the precompute interface (#155: `prepare` module exporting `prepareStats`,
`noteCommit`, `invalidate`, `takePrepared`). The probe reads the installed code and the database; no environment variable can
claim a prerequisite. Bets already placed still settle and read.

## Exposure limits

Singles and parlays share `maxOpenExposure` (250). Season futures have their own `maxOpenFuturesExposure` (200) and share
of available (25%), so neither uses the other's room. Both are overridable per server with
`BETTING_MAX_OPEN_EXPOSURE` / `BETTING_MAX_FUTURES_EXPOSURE` (whole numbers; a bad value is ignored). All provisional.

## Finalization before rollover (no blanket refund)

The stage the season rolls over from (`offseasonDepthChart`) is the last moment its games and bracket exist. In that stage,
before any action runs and under the league row, `sealEndedSeason` finalizes every open bet of the ending season:

1. a bet the owner's own reveals already cover is settled as usual;
2. every other bet of a seated owner is **sealed**: its authoritative outcome (from the season's saved games and bracket,
   never from reveal state) is stored on the bet and posted nowhere. The wallet, the ledger, the board, the API and every
   other participant are unchanged by it; the points stay reserved, and a sealed bet does not count toward this season's
   exposure limits. It posts only when the owner reveals it (`POST .../betting/reveal`), which is their own reveal of
   their own bets;
3. a participant with no seat has no one to keep it from, so their outcome posts directly.

A game never played, or a postseason that produced no champion, settles void (the canceled-game rule). A fault in this step
is rolled back to a savepoint and logged; the league still advances, and the bets are held as "unresolved" (open, past
season), never refunded.

## Ledger

`reserve` on acceptance, `settle` (payout, or 0 on a loss) or `release` (push, void) once, keyed `bet:<id>`; a repeat
changes nothing. A corrected result posts only the difference (`correct`, floored at zero, shortfall recorded). A game that
will not be played is voided with `voidGame`; its legs return at 1.00. The same idempotency key is the same bet.

## Departure, removal, firing

The wallet belongs to (user, league) and is kept. Open bets stay live and settle by the reveals of every human GM when the
owner has no seat. A bet is never canceled by a seat change. A bet still open when the season ends is sealed (above), not refunded. `openBetsAgainst` reports open bets that touch a newly taken
team; nothing is hooked to it yet (see limits).

## Not done / limits

Not calibrated; the exclusion hook covers only the Hooded Figure purchase (no general event shop exists on master);
no per-block stake budget (an exposure cap per bucket); no hot-seat team-change hook; no early settlement of futures when
a team is eliminated mid-season except the title future after the regular season; no humans-only futures; the browser
journey runs by hand (`online/dev/betting-browser-journey.ts`), not in CI.
