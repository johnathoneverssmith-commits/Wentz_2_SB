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

## The betting draft (owner-approved; numbers marked PROVISIONAL are not)

Betting is an exclusive, turn-based draft, separate from the fantasy player draft. One draft per market window (the block a
checkpoint will simulate); the season's futures ride the first window's draft.

**The board is fixed and built once.** With N participants the board holds exactly **N x 3 offerings**, split equally around
estimated success probabilities of **75%, 50% and 25%** (N per tier). It is built when the draft is created, from public
pricing inputs only (`betting/offerings.ts`, deterministic: the seed breaks only ties), stored in `betting_drafts.offerings`
and never rebuilt or reordered. An offering is a single selection, a **predetermined parlay** or (first window only,
three or more participants, at most one per tier, within 10 points of the tier) a future. A parlay is two legs in different
games whose combined probability is near the tier. **A parlay is one offering and one selection**: its legs are not separate
board offerings and never consume other offerings. The builder prefers selections every participant may take under the
own-team rule, then fresh games.

**Three selections per participant.** On your turn you take one offering with a stake, or **pass**. Passing skips **all** of your
remaining turns. A selection is judged at the turn number you were shown (a stale turn is a 409). Turn, availability, eligibility,
quote and balance are validated in ONE transaction; a rejection leaves the offering available, the turn where it was and every
balance unchanged. A taken offering leaves every other GM's board (`betting_claims` primary key: two simultaneous claims leave
one row). Own team: win-only (moneyline), and a purchased event excludes the markets it touches, in both orderings.

**Order.** The season's first window: a random order (seeded from league and window). Every later window: **worst betting
record first** (ascending net points on bets the league may know, see Privacy below; ties keep the seeded order), then a
**snake** over the three rounds (round 2 reverses, round 3 as round 1).

**No clock.** There is no hours-based auto-pass and no sweep that passes anyone. `betting_drafts.turn_started_at` is
informational. The draft is complete when everyone has used three selections or passed.

**Advancement.** Ordinary advancement (`readyUp`, the commissioner stage buttons, the sweep) waits for the draft to complete.
The one way past an unfinished draft is the commissioner's explicit **close betting and advance** (`forceAdvance` with
`closeBetting`, button `bet-close`, confirmed in the UI): selections already made stand, remaining turns are forfeited, nothing
is bet for anyone, the draft records `completed_by = 'commissioner'`. A checkpoint that closes the window with a draft still open
records `'checkpoint'`; a finished draft `'complete'`. A selection racing the close ends one of two ways (taken before it, or
refused with nothing debited), never in between.

**Lock order.** league row (advance only) -> window row -> draft row -> wallet rows, in every path. Placement takes the window
`FOR SHARE NOWAIT`, then the draft row, then the wallet, and never the league row. The advance creates the window row if
missing before it takes the draft row (a deadlock the close race test found). `ensureDraft` reads before it inserts so a window
an advancement is closing cannot hold a placement up.

**Storage and preparation.** `betting_drafts` and `betting_claims` are outside the league document: a selection never
invalidates a prepared block, and preparation never reads or closes a draft.

## Settlement at the shared checkpoint (replaces owner-reveal settlement)

Bets post inside the advance transaction that leaves a block (`settleAtCheckpoint`, from `db.ts`, under the league row lock, after
the windows close, in a savepoint): every open bet whose legs are decided in the league's SAVED games and bracket posts to the
ledger, in ascending user order, idempotently, whoever has watched what. It reads no reveal marker, no prepared result and no
re-simulation. A game that was never played in a block that was simulated is void (stake returned), not lost. Division futures
decide when the regular season is complete, title futures from the saved bracket's champion. Before the rollover clears the
games, `finalizeEndedSeason` forces whatever was never decided to void. No stake is left reserved indefinitely.

**What a GM is shown (privacy; current behavior, unchanged).** A bet that posted on games its owner has not been allowed to see
(judged only from that owner's own reveal markers) is hidden: it looks open, its stake counts as reserved and at risk, and a
payout it would have made is not in the available points shown or spendable, so no balance, receipt, limit or refusal can reveal
a result. It stops being hidden when the owner's own reveals reach it. Bets of a season the league has left are not hidden.

### The remaining watch-to-spend restriction, and a proposal

Settlement is automatic and shared, but a GM who has not watched the games still cannot **spend** the payout (nor see it), and
the next window's draft order reads only results every human GM may know. So a GM who wants the turn-based betting experience
to keep moving must watch, or wait for the season to roll over. That is a real limit on the requested experience.

**Proposal: a shared disclosure checkpoint.** At a fixed league checkpoint, the **bet-leg outcomes** of the block that has just
been settled become league-public: each bet's result (won, lost, push, void), its payout and the final score of **the games
that carried a bet** are shown in a "betting results" panel to every GM, and the wallet shows the payout as spendable. Nothing
else is disclosed: games no one bet on, box scores, play-by-play, injuries and standings stay behind each GM's own reveal
markers, and the replay and broadcast remain spoiler-optional. Viewing is never required. The disclosed set is exactly what
`publicRecords` already treats as known, so the draft order ("worst betting record first") becomes meaningful in every window.

Candidate triggers (an owner choice): (A) the checkpoint that opens the next betting draft (recommended, so results exist before
the order is set); (B) the checkpoint that simulates the block (earliest; spoils the bet games for everyone at once);
(C) when every human GM has revealed, or the commissioner presses "disclose" (no new spoiler, but needs a human to act).

**Owner decision still needed:** whether the final result of a game that carried a bet may become league-public without the
GM having watched it. That is a change to the reveal rules (the "football is revealed, not spoiled" principle of the off-field
circuit redesign, D7/D14), so it is **not implemented**; with it, no one has to watch in order to spend.

## Ledger

`reserve` on acceptance, `settle` (payout, or 0 on a loss) or `release` (push, void) once, keyed `bet:<id>`; a repeat
changes nothing. A correction posts the **signed** difference (`correct`): a credit first repays any `recovery_due`, a debit takes what the wallet has and
records the rest as `recovery_due` (never silently dropped). Winnings and positive corrections repay it; grants and stake releases do not
(PROVISIONAL). `available + reserved + recovery_due = grants + settled net - spends` always holds. A game that
will not be played is voided with `voidGame`; its legs return at 1.00. The same idempotency key is the same bet.

## Departure, removal, firing

The wallet belongs to (user, league) and is kept. Open bets stay live and settle by the reveals of every human GM when the
owner has no seat. A bet is never canceled by a seat change. A bet still open when the season ends is posted from the saved season at the rollover (above), not refunded. `openBetsAgainst` reports open bets that touch a newly taken
team; nothing is hooked to it yet (see limits).

## Not done / limits

Not calibrated; the exclusion hook covers only the Hooded Figure purchase (no general event shop exists on master);
no per-block stake budget (an exposure cap per bucket); no hot-seat team-change hook; no early settlement of futures when
a team is eliminated mid-season except the title future after the regular season; no humans-only futures; the browser
journey runs by hand (`online/dev/betting-browser-journey.ts`), not in CI.
