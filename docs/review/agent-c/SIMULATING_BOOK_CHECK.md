# Simulating book (pricing branch ef290c89): fresh-league check

**Claim:** at a 10% house margin, half-point lines and 150 replays per game, moneyline, spread, total and parlay all
pass tests 2, 4, 5 and 6 of BETTING_PASS_BAR.md.

**Verdict: not confirmed. Only spread passes all four on fresh leagues.**

Settings and seeds were fixed and pushed before the run (`analysis/economy/betting/run_confirm.sh`, 50d5d84e): 8 leagues,
seeds 544809-544816, 800 replays per game (400 the book's, 400 held-out truth), amplified talent, window 1, full pool.
Their scorer and mine agree. Limits are the unchanged bar: the upper end of the 95% interval must be inside the limit.

| market | their leagues 9801-9808 | fresh leagues 544809-544816 |
|---|---|---|
| moneyline | pass | **FAIL** test 2, board 25 tier: -1.2% [-10.5, +6.9], limit upper 0 |
| spread | pass | pass |
| total | pass | **FAIL** test 2, board 25 tier: -3.9% [-10.8, +3.8], limit upper 0 |
| parlay | pass | **FAIL** test 5, error above noise 1.4, upper 2.3, limit 2 |

The three failures are narrow. Every point estimate is inside its limit; the interval crosses it. They mean "not shown
with 8 leagues", not "shown to be exploitable". On every other test-2 line the blind bettor loses 6 to 19%.

On the author's leagues (where the 10% margin was chosen after trying 4.5, 8, 10 and 12%) all four reproduce.

## Not covered, so this is not yet an activation recommendation

- Tests 1 and 3, the GM-count part of test 6, and the realistic, extreme and later-window arms.
- The book replays the same prepared league state it prices. Whether a real book may use private plans and depth
  charts is test 1, and undecided.
- Spread and total need alternate lines; the bet request cannot name a line today.
- Server cost: the author's estimate is 75-85 CPU-minutes per window at 0.1 CPU. Not measured by me.
- A 10% margin replaces the approved 4.5% and needs the owner's approval.
