# Points betting

Online leagues only. **Points only**: nothing here can be bought, sold, redeemed or transferred, and points have no
cash value. **On in every new league, off on every server.** Two switches have to agree, and `/features` and
`GET /leagues/:id/side-games` report both:

- the **league's** switch (`league_side_games.betting`): on for a league created since it existed, unless its creator left it out. A
  league from before has no row, which means off; nothing is back-filled. The commissioner may change it until the season's first
  betting draft is created or the regular season starts;
- the **server's** switch: `BETTING_ENABLED=1` **and** at least one kind of market in `BETTING_MARKETS` (none by default) **and** the
  prerequisites below. Until all three hold, a league with betting on issues no points, opens no draft, waits for nothing and shows no
  page; League Setup says it isn't open yet. This is the operator's kill switch.

Every number below is **provisional, none is owner-approved** unless it says so.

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

Inputs: public rosters (position, overall, attributes), the schedule, divisions, the league's talent scale and the engine's reference
pool. Never: `state.games`, injuries, depth charts, plans, staff, seeds, reveal markers, or whether anything was prepared. `PricingInput`
has no such fields. A matchup is priced from the engine's own roster shifts on the default depth charts (`betting/matchup.ts`: rating
families, team strength, synergy, the blitz matchup), mapped to each side's expected points by a linear fit to replays
(`PRICING.model`), so the price follows the reference pool and talent setting. Margin sd 12.0, total sd 12.2. Futures: 2,000 season
simulations with a private generator seeded from league + prices, so the same inputs print the same price (no rerolls) and the live
simulation's stream is never touched. Hold 4.5% games, 15% futures.

**Calibration** (`analysis/economy/betting-fit`): fit on seeds 8101-8108, 8201-8204, 8401-8404 and scored on held-out seeds 9xxx.
Re-run it after an engine change that moves scoring or what ratings are worth. **Every market is still off**, and a calibrated average
is not a safe book: the measured results are below.

### Measured calibration (held-out seeds; before -> after)

Before is the previous position-weighted model. Each league's opening window was replayed 200 times (futures: 100). "Error" is the mean
absolute gap between the quoted chance and the replayed frequency (replay noise alone is about 3 points). "Best 3" is the return of the
three offerings a player would pick after simulating the block himself (picked on half the replays, valued on the other half).

| world (leagues) | total points bias | every over | every under | every underdog | moneyline / spread / total error | best 3, moneyline / spread / total |
|---|---|---|---|---|---|---|
| full pool, amplified (8) | +6.1 -> 0.0 | +28% -> -8% | -37% -> -1% | +13% -> -11% | 10/13/18 -> 7/8/8 | +94/+54/+65% -> +22/+36/+30% |
| full pool, realistic (4) | +4.4 -> -0.1 | +18% -> -8% | -27% -> -1% | +5% -> -5% | 8/9/13 -> 6/6/7 | +67/+40/+52% -> +38/+20/+30% |
| 8-player reference (4) | +2.0 -> +0.1 | +9% -> -7% | -18% -> -2% | +56% -> -3% | 12/14/21 -> 5/5/8 | +426/+70/+67% -> +22/+17/+33% |
| second window (3) | +6.6 -> +0.1 | +32% -> -7% | -40% -> -2% | +16% -> -14% | 10/14/19 -> 6/7/7 | +164/+59/+65% -> +23/+24/+27% |
| weaker pool, not fitted (4) | +7.1 -> +0.6 | +34% -> -4% | -43% -> -5% | +17% -> -10% | 11/14/20 -> 8/10/8 | +136/+58/+72% -> +52/+41/+25% |
| extreme talent, not fitted (3) | +6.7 -> -0.3 | +32% -> -11% | -41% -> +2% | +39% -> -11% | 13/18/21 -> 7/9/11 | +344/+74/+74% -> +34/+37/+50% |

- Blind rules now lose in every world but one ("every under" at extreme talent, +2% [1, 4]).
- **Every market still fails a "no informed edge" test**: a player who simulates the games himself can still pick winners (best 3 above).
  A rosters-only price cannot close this at a 4.5% hold.
- Parlays return -15% to +7% on every offering (positive at extreme talent and in the second window).
- Division futures: error 7 points (before 10); every offering -18% (before -4%). Champion futures: error 1.4; every offering -46%.
- Quoted chances still favour long shots a little, so underdogs are the worse buy.

### The simulating book (what game markets are priced from)

The linear model above fails Agent C's pass bar (`BETTING_PASS_RESULTS.md` on `claude/funny-pascal-7pz3rz`), so moneyline,
spread, total and parlay are now priced by replaying the games (`online/src/betting/{bookSim,bookPrice,book}.ts`). The linear model
is left in place for season futures and behind `BETTING_BOOK=linear`.

* **What is replayed.** The first week of the window's block, on a public copy of the league: no game plans, depth charts, camp or
  draft choices, unanswered trades or sealed bids, and every team playing its default. The book presses the advance itself, so the
  preseason's random events are drawn by its own dice. Its dice come from a per-window secret unrelated to the league's.
* **What is offered.** Moneylines between 30% and 70%; spreads and totals at half-point lines set near 25, 29, 50, 71 and 75%; parlays
  of two of those from different games. A bet request may name a listed line. Only the window's first week is on the board.
* **Settings** (`BETTING_CONFIG.book`, none owner-approved): 400 replays (800 at Extreme talent), 10% margin, a board offering within 9.5 points of its tier.
* **Unwatched results, and the early start** (owner: "Start odds early"). A block's injuries are written to the players the moment it
  is simulated, and a preseason's carry into the season, so **nothing** of a book is read (lines, odds, progress, suspensions,
  draft, allowance) until every human GM has watched every game already played and can see every checkpoint's events
  (`bookFor` is the one read). The replays themselves run from the moment the block is played; a test shows an early replay equals
  the one made at publish time. The window after the trade deadline cannot start early: its rosters are not set until the midseason
  depth chart. Progress is saved per replay.
* **A sleeping free server** (owner: "no free pinger"; `online/src/keepAwake.ts`). While a book has replays left the server asks for
  its own public `/ping` (`RENDER_EXTERNAL_URL`) every 10 minutes; it stops when the books are done, gives up after 3 hours without a
  replay or an answer, and does nothing with betting off or the variable unset. **Unconfirmed:** Render documents a spin-down after 15
  minutes without inbound traffic, but nothing found says whether a service's own requests count, or whether this is allowed on the
  free plan (Render's site could not be read from the build session; web search only). Time awake counts against the free instance
  hours. If it does not work, the book resumes whenever someone visits.
* **A roster change before the draft** replays only the games of the teams that changed (about a fifth of the cost of a full replay).
* **When it runs.** In the background, one replay at a time in the simulation worker while that worker is idle, saved after each
  (`betting_books`), so a restart carries on. A press waits for at most one replay. Until the replays are done there is no draft and no
  allowance.
* **The league waits** (owner: "League should wait"; the one rule is `betting/gate.ts`). A press that plays a block is held
  while the book is not ready, a draft is due, or someone is on the clock. The commissioner's skip passes it: selections made
  stand; a block skipped before its draft opened has no draft and no allowance. No wait with betting off, no market, a season that
  started without betting, nobody seated, or a board that cannot be filled. `GET /leagues/:id/betting/wait` gives every GM the
  sentence shown beside the advance button. Leaving the preseason for the developments screen now discloses the preseason.
* **Rosters.** A trade or injury change before the draft opens starts that team's game again (above); once the board is frozen the
  changed teams' games are taken off it.

**Cost.** One replay is about 1 s of CPU (16 games), about 10 s on a server held to 0.1 CPU, so **a window takes about 65 to 70 minutes of the
server's whole CPU**. A server that sleeps when idle only works while awake. Fewer replays fail the accuracy test (below).

**Evidence** (own leagues; 3 GMs, first window; Agent C's `analyze.mjs`). This is not Agent C's confirmation.

| replays | accuracy above noise (moneyline / spread / total / parlay, limit: upper bound 2 points) |
|---|---|
| 200, 32 leagues | 2.2 / 2.2 / 1.7 / 2.3: moneyline, spread and parlay fail |
| 300, 32 leagues | 1.9 / 1.9 / 1.3 / 1.7: moneyline, spread and parlay fail on the upper bound |
| 400 with the blended moneyline, 32 leagues | 1.7 / 1.8 / 1.1 / 1.0: all pass tests 2, 4, 5 and 6 |

The settings were chosen on those 32 leagues, and moneyline and spread sit on the limit (upper bound 2.0). Part of the error cannot be
removed by any book: the block's random events are drawn after betting.

**Fresh check** (16 leagues not used for any choice, realistic talent setting, settings frozen at commit `6d3c29b8`): spread and total
pass tests 2, 4, 5 and 6. Parlay is unbiased (signed error +0.1, limit 1.5) and passes tests 2, 4 and 6, but its accuracy upper bound is
2.2 against a limit of 2 (point 1.2). Moneyline passes tests 2, 4 and 5 (upper 1.7), but no moneyline-only board filled, so test 6 has
nothing to judge and Agent C's scorer prints it as a failure. No fresh leagues were run at the amplified setting with these settings.

Not run: tests 1 and 3, the extreme and later-window arms, futures (**division and champion are not priced by the book: leave `future` out
of `BETTING_MARKETS`**). A moneyline-only board rarely fills; moneylines appear on the mixed board.

**Extreme talent** (owner: "fix extreme too"). Agent C's confirmation of `6d3c29b8`: total passes every setting; spread, moneyline
and parlay failed only the accuracy test at Extreme (upper bound 2.3 / 2.4 / 2.8, limit 2), with no lean in either direction.
Cause: the first window closes on the press that draws the preseason's random events, so the book averages over events while the
games are played after one draw. An injured starting quarterback in that draw moved games by 8 to 14 points on development leagues;
the second window, whose events are drawn before betting, is far more accurate. More replays do not remove that part, only the
book's own noise. On 24 development leagues (seeds 9601-9624, three GMs):

| replays | accuracy above noise, upper bound (moneyline / spread / total / parlay) | wait at 0.1 CPU |
|---|---|---|
| 400 | 2.1 / 1.9 / 1.5 / 2.5 | 65-70 min |
| 600 | 2.0 / 1.7 / 1.3 / 1.6 | about 100 min |
| 800 (chosen) | 1.9 / 1.7 / 1.2 / 1.8 | about 130-140 min |

The margin on moneyline is 0.1 and Agent C's leagues scored worse than these at 400, so **this may not be enough**; it needs a new
confirmation (Extreme arm with `--book 800`). Blending spread and total with a normal curve did not help. Removing the rest would
take drawing the preseason events before betting opens, which is a game-rule change and the owner's to make. Only the Extreme
setting changed: Realistic and Amplified quote exactly as before.

To switch on (owner approval needed): `BETTING_ENABLED=1`, `BETTING_MARKETS=moneyline,spread,total,parlay`, and the league's own switch.

To reproduce: `analysis/economy/betting-fit/week.mjs` (one league's book and truth replays) then `week-score.mjs` (writes the files
Agent C's scorer reads).

### Correlation

Refused rather than multiplied: two legs on one game, any future in a parlay.

## Own team and purchased events

* Own team: back it to **win** only: its moneyline on its own side, its division, its title. Refused: spread or total on
  its games, its opponent, a division rival's title, any other team's league title (one champion exists, so that is a bet
  against it). Every parlay leg is validated.
* Events: buying an event for or against team T records `betting_team_exclusions` (season-scoped, never deleted) and T
  becomes ineligible for that participant's new bets, every leg, every future.
* Fortune shop, own team (owner: block own-team bets): a Boost or Protect buyer cannot bet on anything that depends on their
  own team in the block the purchase's roll lands in (preseason roll: the first block; deadline roll: the block after the
  deadline; a two-roll Boost: both). The purchase is refused while an open bet depends on their team there, or a season
  future on it. A refunded purchase bars nothing.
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
* **While a block is being played** week by week (#166), that transaction has been rolled back, so quotes, placements and passes
  are refused for as long as `block_runs` says the block is being played.
* **Betting starts only at a preseason.** A block played while betting could not be (server switch, league switch or no market),
  in a season with no betting draft yet, marks the season (`nobet:<season>` in `betting_market_locks`). A switch turned off
  part-way through a season that has drafts leaves no mark, so betting resumes when it is turned back on. A league that was
  already mid-season when this arrived is marked at its next block.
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

**It fails closed.** If the open markets cannot fill all 3N places, there is no draft for that window: no allowance, no hold, and the page
says so. The board is never shortened, and an unapproved kind of market is never opened to fill it. When a tier has no parlay (parlays not
open, or a small format) the page says that too (`boardNote`).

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

**A due draft is always opened.** The press, sweep or force that would play a block first opens that window's draft if nobody has looked at
the board yet (`betting/gate.ts`), so no window's draft or allowance is skipped because nobody visited the page. Only advances that play a block
wait (including `midseasonDepthChart` and `leagueDevelopments`); entering the trade deadline plays nothing and does not wait.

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

If finalizing fails at rollover (the fault is logged and the league still advances), the ended season's scores, division winners and champion are saved (`betting_season_records`) and the open bets are settled from them at a later checkpoint. A bet left open by a rollover made before this record existed has nothing to be judged by and stays held.

### Disclosure, settlement and spendability: exactly where each happens

All three happen in ONE transaction, the advance that leaves a block (`withLeagueLocked` in `db.ts`, under the league row lock), in this
order: (1) the advance's own action runs (stage change, block queued); (2) the windows of the block about to be simulated close
(`closeMarketsForJobs`); (3) `settleAtCheckpoint` settles every open bet whose legs are decided in the games ALREADY SAVED, which
are the blocks before the one now starting (never a prepared result, never a re-simulation); (4) `discloseBlockResults` moves every
human GM's regular-season reveal marker to the end of the blocks already left (and every playoff round when the league leaves the
playoffs), so the block's results are shown to ALL GMs whether or not they watched; (5) only then is the new block simulated. Payouts
land in `available` in step 3, so they are spendable from the commit. Only leagues that are actually betting (betting on and a draft
or bet exists) are touched: any other league's reveal markers do not move.

Futures: division futures settle and disclose at the advance to the playoffs; championship futures at the advance out of the
playoffs. A title future is NOT disclosed merely because the regular season ended (`betDisclosed`, tested). A bet is shown as open
until its leg rule says disclosed: a game leg when its week is before the window open now; division when the league is in the
playoffs or later; champion when the league has left the playoffs; void when the game is cancelled (public).

**Window timeline (supported formats; asserted on REAL stage transitions in `betting-timeline.test.ts` for the NFL and humans-only leagues of 4, 6, 8 and 10 teams).**
The checkpoint that LEAVES a block settles and discloses it, whether or not that checkpoint simulates a block. Every advance
(commissioner press, sweep, delegated or ready-up) ends in the same `withLeagueLocked` transaction, which runs settlement whenever a block
starts OR the stage changes; so entering the trade-deadline stage (no block simulated) settles the block that ended at the deadline.
Settlement itself needs no new stage and no new code path; the shipped timeline is the approved one.

| Format | Window opens / events (in order) |
|---|---|
| NFL; humans-only 4 or 10 teams (ends 4, 9, 13, 18) | W1 (weeks 1-4) closes at the advance into the regular season. W2 (5-9) closes at the advance that starts block 2, which also settles block 1 and opens W3 (10-13) with block 1's proceeds spendable. Entering the trade-deadline stage settles and discloses block 2 (W3 stays open: turns taken after it spend block 1 + block 2). W3 closes at the advance that starts block 3 (W4 opens: block 1 + 2 proceeds). The advance that starts block 4 settles block 3 and closes W4 (the accepted gap: block 3 funds next season's W1). The advance to the playoffs settles block 4 and division futures; championship futures settle when the playoffs are complete. |
| Other humans-only (6, 8, 12 teams: two blocks) | W1 closes at the advance into the regular season, which opens W2. Entering the trade-deadline stage settles and discloses block 1 (W2 stays open: turns after it spend block 1). The advance to the playoffs settles block 2 (next season's W1). |

Disclosure (the reveal markers of every human GM) moves at the same checkpoint, in the same transaction, to the end of the block just left.
No part of this depends on anyone watching. Where the next window closes at the very advance that settles a block (block 1 into W2, block 3
into W4) the proceeds wait for the next window that opens: the accepted funds gap.

Earlier text in this document and in one relayed timeline said block 2 could only fund window 4. That was wrong: it settles on entering
the deadline stage, which does not close W3. `betting-timeline.test.ts` drives the real transitions and pins this.

## Ledger, recovery and the allowance

`reserve` on acceptance, `settle` (payout, or 0 on a loss) or `release` (push, void) once, keyed `bet:<id>`; a repeat changes nothing. The same
idempotency key is the same bet.

**Corrections** (`correct`) post the full signed difference, once per key; the settled net takes all of it. A debit takes what the wallet holds
(never a reserved stake); the rest is not dropped: it becomes `recovery_due`, attributed to the corrected reward in `points_recovery_items`
(`reward_key`, oldest first). A positive correction first cancels the recovery attributed to the SAME reward at 100%; only the remainder is
spendable. An unrelated positive correction is spendable whole and collects nothing. A non-integer correction is refused. Conservation:
available + reserved - recovery_due = starting grant + grants + settled net - spends, and the attributed items always sum to `recovery_due`.

**Collection (owner-approved).** Only an ELIGIBLE grant collects: category `block_allowance`, `fantasy_weekly` or `fantasy_placement`;
50% of it (`ECONOMY_CONFIG.recoveryRate`), rounded down, capped at what is still owed, oldest obligation first. Wager payouts (stake and
profit), stake releases, event refunds, relief grants and unrelated corrections never repay it. No automatic forgiveness or expiry.
Fantasy grants and outbox consumption remain OFF: nothing here calls `grant` for them; #157's interface is the caller when it is enabled.

**Seasonal allowance.** `ECONOMY_CONFIG.seasonAllowance` (240, a config value), the same total for every eligible human, split exactly across
the format's windows: installment i of n = floor(S*i/n) - floor(S*(i-1)/n) (NFL 60/60/60/60; two-window formats 120/120; S=250 gives
62/63/62/63 and 125/125; S=241 gives 60/60/60/61 and 120/121). One idempotent `block_allowance` grant per participant per installment, keyed
`allowance:<league>:<season>:i<i>:<user>`, credited as the window opens (when its draft is created), so it can fund that window.
`BETTING_ALLOWANCE=0` switches it off. Eligibility is the draft's participants at that moment (the seated human GMs); late joiners,
inactivity, departure and delegation are NOT decided here and are open owner choices.

**Exposure.** A future's stake counts toward BOTH the seasonal futures budget (`maxOpenFuturesExposure`, 200: the CUMULATIVE stake on
season futures this season, which does not fall at settlement; a voided one is not counted) and the overall outstanding limit
(`maxOpenExposure`, 250: currently reserved on unsettled bets of every type, which falls on settlement). Both numbers are provisional.

## Departure, removal, firing

The wallet belongs to (user, league) and is kept. Open bets stay live and settle by the reveals of every human GM when the
owner has no seat. A bet is never canceled by a seat change. A bet still open when the season ends is posted from the saved season at the rollover (above), not refunded. `openBetsAgainst` reports open bets that touch a newly taken
team; nothing is hooked to it yet (see limits).

## Not done / limits

Not calibrated; the exclusion hook covers only the Hooded Figure purchase (no general event shop exists on master);
no per-block stake budget (an exposure cap per bucket); no hot-seat team-change hook; no early settlement of futures when
a team is eliminated mid-season except the title future after the regular season; no humans-only futures; the browser
journeys run by hand (`online/dev/betting-browser-journey.ts`, and `side-games-browser-journey.ts` for three GMs in a new league with
both side games on by default), not in CI.

## Fantasy rewards: the wallet's reader (OFF)

`online/src/economy/fantasyRewards.ts` is the wallet's side of fantasy's facts outbox (#157: `fantasy_events`, read through
`readEvents` / `getCursor` / `advanceCursor`). Fantasy states facts only; this module computes Credit entitlements under pinned playtest
rules and posts them to the one shared wallet. **Nothing is enabled**: `REWARDS_APPROVED` is `false`, and neither `consumeLeague` nor the
runner reads the outbox or moves a cursor unless it is flipped and the server sets `FANTASY_REWARDS_ENABLED=1`. Activation needs the owner's approval of
the reward rules; agreeing the interface changes nothing.

- **Rules (approved for playtesting only):** a human's week win 20 / tie 10 / loss 5, +10 for every holder of the week's top score; season
  placement 200 120 70 70 40 20 10 10 0 0 by the unique rank, only for an account that was a member at the completion checkpoint
  (`memberAtCompletion`, frozen by fantasy). AI and ownerless teams never create an entitlement; their share is unissued, not redistributed.
- **The runner** (`economy/rewardsRunner.ts`): a pass once a minute, started only when rewards are on, over every league with unread events.
  A league that fails is logged and retried; the others are paid. Repeating or overlapping passes change no balance.
- **No back pay:** the first time a league is seen with rewards on, its current season is written to `reward_floors` and never moved; events of
  earlier seasons are passed over. Turning rewards on mid-season therefore pays that whole season, including weeks already played. Turning them
  off and on again later keeps the first floor (delete the league's row to reset it, before turning them on).
- **One payment per game block (owner-approved, 2026-12-30: "Add weekly results").** A block pays each GM once, the sum of its weeks'
  results at the amounts above, so the season total is unchanged. Entitlements are still recorded per week; `block_first` (a new column on
  `reward_entitlements`) groups them. A later correction of a week posts the block's difference once.
- **Unset lineups are paid (owner-approved, 2026-12-30).** A GM who set no lineup still earns those weeks' results (and top scores): the
  carried-over or default lineup counts (rule `fantasy-playtest-v2`). `FANTASY_REWARDS_PAY_UNSET_LINEUP=0` withholds it unless the owner
  submitted that block's lineup or switched autopilot on themselves (rule `fantasy-playtest-v2-set-lineup`). The rule is pinned per reward,
  so a correction uses the rule it was first computed under. Placement is unaffected. Lineups are one per game block, never weekly.
- **Disclosure, not availability:** `week.finalized` / `season.completed` only record the entitlement as pending. The credit is made when
  `block.disclosable` arrives (the checkpoint that leaves the block, including the deadline entry and the advance to the playoffs), so a balance
  never moves before the league has moved past the block. A `*.revised` batch for a block already disclosed applies at once.
- **Revisions:** every revision is a complete restated fact; the highest wins, an older one is a zero `stale_revision` audit entry, an equal one
  is a duplicate. The wallet posts `entitlement(latest) - recognised` once under `reward:<league>:<season>:w<week>|final:<user>:r<n>`: the first
  posting is a grant of an eligible category (50% of it repays unrelated recovery), later differences are signed corrections attributed to the
  SAME reward (a decrease the player cannot cover becomes attributed recovery; an increase cancels it at 100%).
- **Atomic and idempotent:** one transaction per event (entitlement rows by logical id, wallets by ascending user id); the cursor advances after the
  commit, so a crash replays the event as a no-op; a hole in `seq` stops the reader; an incomplete fact is refused with nothing posted.
- **Tests:** `fantasy-rewards.test.ts` (fixtures built to the documented shape; not producer output). The joint contract test runs the
  reader through fantasy's real read API on its real output (a full humans-only season with a real audited correction); it needs both branches,
  so it is kept as `online/dev/joint/fantasy-rewards-joint.test.ts.txt` (a copy of #157's journey test plus the wallet section) and was run in a
  local, unpushed merge of the two branches. CI on this branch cannot run it until #157 is merged.
- **Merge note:** `online/schema.sql` and `online/src/db.ts` both change at the same lines in #157 and in this branch; the textual conflicts are
  keep-both (verified in the local merge).

## A four-team humans-only league

`betting-small-league-board.test.ts` (real pricing, four seated GMs, the real two-games-a-week schedule): the first window (weeks 1-4) fills the
fixed 3N board with 12 selections, four per tier, no repeat, each of the four GMs able to take at least three. Futures are priced for the 32-team
league only, and a parlay is only built from selections every participant may take (the own-team rule leaves none on a four-GM board), so this
board is singles. The tiers are filled with the closest selections there are; no probability is invented. With the calibrated prices four
closely matched rosters have nothing far from one in two: the measured board lands at 51-54 / 49-50 / 43-47 against the 75 / 50 / 25 targets
(before calibration it read 71-80 / 49-51 / 18-27, on prices replays did not bear out). The proposed small-format parlay exception needs a
likely leg, so it adds nothing between evenly matched teams. The first window sells only the first block (weeks 1-4), not up to the deadline.


## Joint regression, equal-area placement and the small-format parlay proposal (playtest only; everything stays OFF)

- **Placement by competition size.** `placementTable(F)` in `online/src/economy/fantasyRewards.ts` implements the owner-approved equal-area mapping
  (formula version `equal-area-v1`): F=10 is the approved ten-place table; for F<10, rank r takes the average of that table over
  `[10(r-1)/F, 10r/F)`, whole Credits by largest remainder (ties to the better rank), scheduled total 54F. It is exact integer arithmetic, and at
  every F in 1..10 the remainder step is a no-op. F outside 1..10 is refused. 54F is the *scheduled* total, not a guaranteed human payout: AI-held
  and non-member ranks are unissued and never redistributed. Examples: F=4 `142/58/14/2`, F=6 `168/80/52/16/8/0`, F=8 `184/100/70/46/18/10/4/0`.
  Approved for first-playtest modelling and playtesting only; **it does not authorize enabling payouts.**
- **Pinning.** The reward rule version (`fantasy-playtest-v2`), the formula version and the competition size are written to `reward_entitlements`
  when the reward is first recognised. A correction is computed under them and posts only the difference; a changed size is refused. Competition
  size comes from an explicit, immutable `competitionSize` field on the season facts, never from a count of what arrived; a season that is not the
  complete competition (as many facts as the size, ranks exactly 1..F) is refused whole.
- **Joint regression.** The executable test is `online/test/fantasy-rewards-joint.test.ts`, on the draft integration branch `integration/betting-fantasy`
  (this branch + #157), because #156 alone does not contain the fantasy producer. It runs a real 10-, 6- and 4-team humans-only season and feeds the
  producer's own outbox to the wallet's reader. The old `.txt` artifact is gone.
- **Small-format parlays (PROPOSED, OFF, not approved).** On a four-team board every game involves a seated GM's own team, so no parlay exists whose
  every leg every GM may take, and the board is singles only. `BETTING_SMALL_FORMAT_PARLAYS=1` lets the board include the parlay that the most
  GMs may take (at least one); eligibility is still evaluated for the selecting user at selection and own-team restrictions are unchanged. 3N offerings and N per
  band are preserved. Needs an owner decision before it is turned on anywhere.

## Fortune shop (tilts on the random events)

Built for the playtest, **off** unless the server sets `FORTUNE_SHOP_ENABLED=1` and the commissioner switches it on before the season
(`POST /leagues/:id/side-games {"fortune": true}`). Rules and every number: `ui-source/src/state/fortune.ts` (`FORTUNE`) and
`TILT_LIMITS` in `randomEvents.ts`. Server: `online/src/fortune/`. The ladder is approved as a playtest starting point (spec: Agent C's
`SHOP_SPEC_SMALLEST.md`, revision 3).

* A purchase tilts the league's **existing** random events at the end of the preseason or the trade deadline: how likely a team's events
  are to be good or bad, and how big. It adds no event. A team nobody bought anything on draws exactly what it would with no shop.
* There is no shop where there are no events: random events Off, or the simplified simulator. Turned Off mid-season, unresolved
  purchases are refunded. On Low a team can draw no event at all (1 in 3); everything bought on it is then refunded at the reveal.
* The 1100 Boost covers both rolls of a season as two rows of 550, so one empty roll returns half.
* A purchase is a row in `fortune_purchases`, not part of the league document. The draw happens in the advance that enters the regular
  season or the trade deadline, before the next block, with dice from the league's hidden key. Buyers are told after the reveal.
* Only a Jinx bars betting (on its target, for that season). A Boost or Protect does not, though its buyer knows about it before the
  league does.
* Background preparation does not know about purchases, so in a shop league the press that rolls plays its block itself.
* Not measured: what each tier is worth in wins.
