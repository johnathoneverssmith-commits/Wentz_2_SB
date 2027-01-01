# Frozen simulating book (built c918fd3b, pricing settings 6d3c29b8): review (2026-12-30)

## C-SB1 (High): from the second window on, odds reflect results a GM has not watched. Fails test 1.

A block is simulated in full at its checkpoint and its injuries are written to the players at once. A GM's own view
rewinds them to the week that GM has watched (`index.ts`, `rewindInjuries`). The book does not: `publicCopy`
(`bookSim.ts`) and `rosterMarks` (`book.ts`) use the saved, unrewound league. Betting on the next block is open while
the previous one is still undisclosed (`discloseBlockResults` discloses a block only when the league leaves it).

**Checked** (one league, scratch script, local): in the window for weeks 5-9, before any GM has watched anything, the
book's copy has 52 injured players, the view served to such a GM has 34, and 29 of 32 teams' roster marks differ.
So lines, odds, and which games get suspended carry information about unwatched games. The old linear model did not
read injuries. This applies to every window that follows a simulated, undisclosed block; the first window is not
affected. **Correction:** that was wrong, the first window leaks too; see the re-check below. My pass bar called arm 3's injuries "public", which was wrong.

Fixing it is Agent B's work. Whether odds may instead be allowed to show this, or betting should wait for the block to
be watched, is the owner's decision. Verification needed after a fix: the same comparison must show no difference.

## Test 1, what else was read

Removed from the book's copy: game plans, depth charts, draft stars, unanswered offers, sealed bids, unrevealed hooded
figure bargains. The book draws its own dice from a random per-window secret, so it does not replay the real draws.
Fortune purchases are not loaded into the replays. Training camp plans stay in the copy; I found no read of them in the
block simulation (`blocks.ts`). Not yet done: events rolled at an unwatched checkpoint (same root as C-SB1).

## Confirmation run

Running (`analysis/economy/betting/run_frozen.sh`, seed base 759384; 48/24/24/24 leagues, 400 replays; 8 test-3
training leagues). One look: the counts are fixed and will not be extended. Scored with the author's `week-score.mjs`
(server's own pricing code) and my `analyze.mjs --bar`. Arm 3 measures accuracy only: C-SB1 stands whatever it shows.
Division and champion are not priced by the book, so they stay off.

## Shop tilt (9c41fc2e)

Read against SHOP_SPEC_SMALLEST.md revision 3. The ladder, Protect prices, 25-75% limits, untilted owner and fan events,
the no-event refund, and the refusal with events Off or the simplified simulator all match. My two zero-chance cases are
closed. With nothing bought, `rollCheckpointEvents` gets no tilt. The no-event refund is still not an owner ruling.

**C-SB2 (Medium, needs a decision): a Boost or Protect buyer can bet their own team at odds that ignore it.** The book
replays events without purchases, a buyer may back their own team to win, and only a Jinx records a betting bar (as
before this change). Boost now tilts the events that the games are played with, so the price is too generous to the
buyer by an amount I have not measured. Options: bar the buyer's own-team bets for the block their purchase lands in
(my recommendation), or the owner accepts it (points only).

## Weekly pay without a lineup (512cb829)

No finding. Matches the owner's approval, the old behaviour is one environment switch away, rewards stay off.

## Checks run for these two (local, in a worktree at c918fd3b)

Online `fortune-shop` and `fantasy-rewards*`: 34 passed. UI `fortune` and `randomEvents` tests: 62 passed. No typecheck,
no full suites, no CI.

## Owner decision, 2026-12-30: no weekly pay; fantasy pay is block based

The owner said to this session: "shoiuld not have weekly pay, should only be block based." This replaces the per-week
rules that 512cb829 keeps (`fantasyRewards.ts`: each week win 20, tie 10, loss 5, top score +10, only released at the
block's end). Season placement is not mentioned and is unchanged. Payment to a GM who set no lineup still applies.

Not yet decided: the size and basis of the block payment. Paying today's numbers once per block would cut that income
to about a quarter (roughly 54 instead of 243 a season for an average team), which the shop ladder was sized against.
My recommendation: one payment per block, from the team's points over the whole block, sized so a season totals the
same as now. Rewards are off, so nothing has been paid under the weekly rules. Runtime change is Agent B's.

**Size answered (owner, 2026-12-30):** "Keep season total". Block pay should total about the same over a season as the
weekly rules do. The basis (one payment per block from the team's points over the whole block) is still only my
recommendation. The exact amounts per block need setting and checking by format, since block lengths differ.

**Relayed by Agent A (2026-12-30), not heard by this session:** the owner chose "Add weekly results" (one fantasy
payment per block, the sum of that block's weekly results at current amounts; supersedes my basis recommendation) and,
for C-SB2, "Block own-team bets". Both are being built by B; I will verify each when it arrives.

## Re-check at 46a5b612 (fixes acf5a7c1, 63306549, ed4cb7f5)

**Correction to C-SB1:** the builder is right and I was wrong. The preseason block is simulated before the first window;
in one league the injured players went from 2 to 32 at that step, unwatched. I had only checked the second window.

**C-SB1: fixed.** The book neither replays nor quotes while any human GM has a played preseason or regular-season game,
or a rolled event checkpoint, left to watch. That covers both windows. Test 1 passes as far as I have read it.
Consequence for the owner: betting cannot start until **every** GM has watched, and the replays then take about 65-70
minutes on the live server (the builder's figure). If the league advances first there is no betting that block, and one
GM who does not watch blocks it for everyone. This may make betting rarely available in play.

**C-SB2: fixed.** A Boost or Protect bars bets that depend on the buyer's team in the window the roll lands in, and is
refused while such a bet (or a season future) is open. Later windows price the drawn events from the public league, so
no further bar is needed.

**Block pay: no finding.** One posting per GM per block, the sum of the weeks; a corrected week posts the difference;
placement is separate. Rewards stay off.

**Confirmation run still valid:** pricing is unchanged, the run does not go through the changed gate, and nothing under
`src/` or `artifacts/` changed.

Checks (local, worktree at 46a5b612): online `betting-book`, `fortune-shop`, `fantasy-rewards*` 41 passed. No typecheck,
UI tests, full suites or CI. Other changes merged from master (stat rewind, repeat clicks) not reviewed here.

**Relayed by Agent A (2026-12-30), not heard by this session:** the owner chose "League should wait": no next block
until the odds are ready and the betting draft is done, with a commissioner skip. Being built; pricing stays frozen.
To check on review: the league can never be stuck (an unwatched GM, an empty or short board, a failed or sleeping book,
betting switched off mid-wait), the skip is commissioner-only, and waiting reveals nothing about unwatched games.

## The league waits for betting (01be2531: 0f22f911): no blocker

**Disclosure on leaving the preseason: no leak found.** It marks the preseason watched only on the move to the
developments screen, where the app offers no preseason viewing (`revealBlocks.ts`), and only in a betting league. It
reveals nothing from a block still to be watched. The wait message names who has not watched and counts replays only.

**Skip:** commissioner only, logged, reachable before and after the draft opens; betting switched off mid-wait also
releases the league. Sweeper and phase timeouts hold, as before for a draft.

| # | severity | finding |
|---|---|---|
| W-1 | Medium | While odds are pending, only the commissioner can move the league. A failing or slow book, a sleeping server or one absent GM stops it until the commissioner acts, every block it happens. This is what the chosen rule does; say it to the commissioner. |
| W-2 | Low | A roster change before the draft opens restarts all 400 replays (`advanceBook`), so the wait starts again (about an hour). |
| W-3 | Low | `GET /betting/wait` is asked every 30 s by every viewer and reads the whole league (and can create the draft). On the small server this competes with the replays. Not measured. |
| W-4 | Low | One book runs at a time, lowest league id first: a second betting league waits for the first. |

Checks (local, worktree at 01be2531): online `betting*` 164 passed, 3 skipped; online typecheck passed. No UI tests, UI
typecheck, full suites or CI. #176 and #177, merged from master, not reviewed. Pricing unchanged: confirmation stands.

## Early start (7a2d7dc1, at 036b931c): no finding

- **Nothing book-derived before all have watched.** `bookFor` is the only read that serves a book, and it still answers
  nothing while anyone has something to watch; the replays only run earlier. The wait sentence then names GMs and gives
  no progress.
- **Keeping unaffected games is not a bias.** Checked in one league, first window, 8 dice: games replayed alone equal the
  same games in a full replay (16 of 16), and removing the best player of one team changed none of the other teams' games
  (0 of 120). Changed games draw new dice, never reused ones. Nothing is visible before the draft, so a roster move cannot
  be used to shop for a better price. Not checked: windows after the first.
- W-2 and W-3 are addressed (only changed games replay; one league read per 20 s). W-4: a failing league no longer blocks
  the next, but books still run one at a time. New, Low, not measured: replays now run while GMs are watching and share the
  small server's CPU with them.

Checks (local, worktree at 036b931c): online `betting*` 166 passed, 3 skipped; online typecheck passed. No UI tests or CI.

## Confirmation, main setting (48 leagues 759384-431, amplified, first window, 400 replays; 2026-12-30)

**Tests 2, 4, 5 and 6: moneyline, spread, total and parlay all clear every line.** Not a pass of the bar yet: the
realistic, extreme and later-window settings and test 3 are still to come.

| market | accuracy above noise, upper bound (limit 2) | signed error (limit 1.5) | full board, 3 GMs |
|---|---|---|---|
| moneyline | 1.9 | -0.3 | **5 of 48** |
| spread | 1.7 | 0.0 | 48 of 48 |
| total | 1.3 | 0.0 | 48 of 48 |
| parlay | 1.7 | 0.1 | 48 of 48 |

With 2 to 6 GMs, spread, total, parlay and the mixed board fill in 48 of 48 leagues at every count (my scratch copy of
`week-score.mjs` with that many teams' exclusions). A moneyline-only board fills 19, 5, 1, 0, 0 of 48 at 2-6 GMs, so
under the bar it is "passing but unusable" on its own; moneylines still appear on the mixed board. Moneyline's tier
lines rest on those 5 leagues.

**Realistic setting** (24 leagues from 760384): all four markets clear tests 2, 4, 5 and 6. Accuracy upper bounds:
moneyline 1.6, spread 1.6, total 1.1, parlay 1.3. A moneyline-only board filled in 1 of 24 leagues.

**Extreme setting** (24 leagues from 761384): **moneyline, spread and parlay FAIL test 5.** Accuracy above the noise
floor, upper bound (limit 2): moneyline 2.4, spread 2.3, parlay 2.8; total passes at 1.5. Tests 2 and 4 pass for all four.

The bar says a market may be turned on only if it passes every test in every setting, and there is one look. So on
this frozen version **moneyline, spread and parlay cannot be turned on**. Total is still a candidate. The later-window
setting and test 3 are pending. Allowing the three markets only in realistic and amplified leagues would change the bar
after seeing results; that is an owner decision, not something this review can grant.

**Later-window setting** (24 leagues from 762384, window 2): all four markets clear tests 2, 4, 5 and 6. Accuracy upper
bounds: moneyline 0.9, spread 0.8, total 0.9, parlay 1.6. A moneyline-only board filled in 7 of 24 leagues. The extreme
failures above stand; test 3 is still pending.

**Keep-awake (439aad46):** read, no finding so far; `keep-awake.test.ts` 4/4 passed and online typecheck passed. The
first attempts at the betting server suites did **not** complete: run while the confirmation job held every core, many tests hit their 60-180 s
time limits and the run was stopped at one hour. That is not a pass; rerun pending on an idle machine.

## Confirmation result for pricing 6d3c29b8 (all settings complete, 2026-12-31)

**Test 3 (a GM who studies): passes** for moneyline, spread, total and parlay in all four settings (best upper bound
-3.0 or lower, limit +5). Model: `analysis/economy/betting/test3.mjs`, ridge regression on quote, line, side and team
ratings rebuilt per seed (`ratings.mjs`), trained on 8 leagues (768384-391, amplified, window 1), so week and talent were
not features. Its fitted weights are near zero: it found no lean to exploit. A cleverer model could do better.

**Harness slip found:** `betting-fit/week.mjs` marks only one team as human, so board exclusions covered one GM, not
three. Rescoring the same replays with all three changes no verdict (`three_gms.mjs`; test 3 used the rescored files; the recorded boards differ only slightly; tests 2, 4
and 6 still pass, test 5 failures identical). Fix before the next confirmation.

| market | tests 2, 4, 6 | test 3 | test 5 main / realistic / extreme / later (upper, limit 2) | verdict |
|---|---|---|---|---|
| total | pass | pass | 1.3 / 1.1 / 1.5 / 0.9 | **passes the pricing bar** |
| spread | pass | pass | 1.7 / 1.6 / **2.3** / 0.8 | fails |
| moneyline | pass | pass | 1.9 / 1.6 / **2.4** / 0.9 | fails |
| parlay | pass | pass | 1.7 / 1.3 / **2.8** / 1.6 | fails |
| division, champion | not priced by the book | | | off |

A total-only board filled in every league at 2-6 GMs (main setting). Opening total would still need the owner's
decision; R167-1 and C166-1 are already fixed. Agent A reports the pricing is now being changed for Extreme; a new SHA
needs the whole confirmation again, including total.

**Keep-awake rerun (2787e08b, real PostgreSQL 16, local, not CI):** `keep-awake` and `betting*` 12 files, 173 passed,
1 skipped, 0 failed, in 5 minutes. The earlier time-outs happened on the PGlite stand-in (`npm run online:db`) and did
not recur here. No finding on 439aad46. Whether a server's requests to itself keep a Render instance awake is still
unverified.

## Owner decision (given directly to this session, 2026-12-31): keep 6d3c29b8, three markets off at Extreme

The owner: "keep the current version, three markets off at Extreme". The Extreme fix (600fd0b4) is dropped. This is the
owner's **exception to the bar's "every setting" rule, made after seeing the results. It is not a pass.**

| league talent setting | total | spread | moneyline | parlay | division, champion |
|---|---|---|---|---|---|
| realistic, amplified | passed | passed | passed (on its own board: usually cannot fill) | passed | off |
| extreme | passed | **off** | **off** | **off** (total-only parlays included) | off |

**Not built yet.** At 2787e08b / 74f802f9 `BETTING_MARKETS` is one server-wide list and nothing in the betting code
limits a market by talent setting. Opening spread, moneyline or parlay today would open them in Extreme leagues too.
Acceptance for the change: in an Extreme league those three are absent from the board and refused on quote and
placement, the books' replays and total are unchanged, realistic and amplified leagues are unaffected, and How It Works
says so. Pricing code must otherwise stay as frozen (checked at 74f802f9: `bookPrice`, `offerings`, `config` unchanged
since c918fd3b; `bookSim` only gained the replay-a-subset option, `rules` only a refusal's wording).

This decides which markets may open, not that betting is switched on.

## Extreme market block reviewed (1a44ef59, at e3be4b25): no finding

- Acceptance above is met. One rule (`marketsFor`) limits a league above Amplified, or with an unknown setting, to
  totals: board list and offerings, quote, placement (re-checked, so an earlier moneyline quote is refused), futures, and
  the no-totals-market case (no betting, no waiting). The talent setting locks once a league starts
  (`cleanConfigPatch`). How It Works and the betting screen say why.
- Pricing is the frozen one: `bookPrice`, `offerings` unchanged since c918fd3b; `config` only adds `marketsFor`; the
  800-replay change is gone.
- A totals-only board filled in every Extreme confirmation league.
- It also blocks season futures at Extreme (beyond the three markets asked for). Futures are off everywhere anyway.
- **For any switch-on:** name `BETTING_MARKETS=moneyline,spread,total,parlay`. Never `all` or `future`: that would open
  futures in realistic and amplified leagues, which the book does not price and nothing here has passed. Leave
  `BETTING_BOOK` at the simulating book.
- Checks (local, not CI): online `keep-awake`, `betting*`, `side-games*` on PostgreSQL 16, 196 passed, 1 skipped; online
  and UI typecheck passed; `howItWorks` 10 passed. The betting screen was not tried in a browser.

## PR #179 browser-check fixes (89b7b16a, 69c8ff6d): one Low

- **No leak.** The card filter in the shop only hides things; the server already removes checkpoints a GM has not
  reached and CPU teams' owner and fan events before the page gets the league. Every event left for a target team has a
  card, so nothing can stay face down with no way to open it.
- **Repeat-click protection intact.** `quiet` changes only the "Working on it" count; an identical request still joins
  the one already out, and a press that joins a quiet one is then counted.
- Purchase wording (jinx: rest of season; boost/protect: the block) matches the server's betting bar.
- **R179-1, Low:** `waiting` treats a revealed purchase with no roll as sealed, and rolls are deleted after two seasons
  (`randomEvents.ts`, `rolloverRandomEvents`). From a league's fourth season, old purchases move back to "Sealed until
  the roll is revealed" and stay there. Fix: apply that only to the current and previous season.
- Checks (local, not CI): UI typecheck passed; UI tests 1572 passed, 4 skipped. CI `test` was still running when read.
  Not tried in a browser.

## PR #179 at 93915d1e: review passed (2027-01-01)

- R179-1 fixed (old purchases are no longer shown as sealed). Nit left: a purchase old enough to have had its roll
  deleted reads "No events." rather than saying the roll is no longer kept.
- CI on this head: `test` passed, both advisory browser jobs passed (`deploy` skipped, as on any pull request). UI
  typecheck passed locally. The branch is not behind `master` (ee89a28c).
- The betting, shop and fantasy-pay code in it was reviewed earlier (`ECONOMY_BRANCH_REVIEW.md`, `PR1*_REVIEW.md`,
  `SIMULATING_BOOK_CHECK.md` and this file). No open blocker; all switches off.
- A merge to `master` deploys both Render services.
