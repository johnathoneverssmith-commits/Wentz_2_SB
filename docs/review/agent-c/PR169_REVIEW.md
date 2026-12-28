# Independent review: PR #169 (side-game integrity)

Reviewer: Agent C. Head reviewed: `ee88b3c94624c87ac22620caebe6b1881db6b7a9` (first pass at `a4521697`). Base `5c9d145`.
No fix was authored here. Written 2026-12-28.

## Verdict: CONDITIONALLY READY

No blocker or high finding. CI (`test` and both advisory browser jobs) later passed on `ee88b3c9` (`a4521697` had failed
it on the database-suite list). The remaining condition: R169-1 handled if #167 is also merged. Merging deploys.

## Findings

| id | severity | finding | evidence |
|---|---|---|---|
| R169-1 | Medium (with #167) | #169 and #167 conflict in `online/src/fantasy/store.ts` and `docs/fantasy_football.md`. #167's side still **deletes** the `fantasy_leagues` row when a new season is opened and when it is switched off, which cascades the history away. Resolving the conflict with #167's text brings F3 back. The resolution must keep the reset in place, and `side-games-integrity.test.ts` must pass on the merged tree | trial merge of `ee88b3c9` with `eccbcab4`; #166 merges cleanly |
| R169-2 | Low | The new season-follow rule requires `!regSeasonStarted`, which the old enrollment rule did not. If every fantasy commit hook from the rollover to kickoff failed, a catch-up run after kickoff no longer moves an enrolled competition into the season, and nothing is captured for it. Before, it did | code reading, not reproduced. **Fixed at `eca5accf`** (verified below) |
| R169-3 | Low now; decide before rewards | Keeping history means the first reward consumer, starting at cursor 0, would pay **every** retained past season, not only the current one. The start cursor needs a decision before rewards are switched on | code reading (`consumeLeague`) |
| R169-4 | Info | A competition drafted before a new league's first rollover carries its pre-offseason player pool into the season; drafted players may retire or move in between. A product choice | code reading |
| R169-5 | Info | `fantasy_corrections` and repair request ids carry no season. The fact readers `currentSeasonFacts` (uses the current plan's week count for old seasons) and `weekFactHistory` (mixes seasons) are now wrong across seasons, but only tests call them | code search |
| R169-6 | Info | History already deleted and stakes already stranded are not recovered (the PR says so) | |

## What was checked

- **F2.** The saved record reproduces what forced finalizing does for game, division and title legs (voids, unplayed
  games, missing standings or champion all void). Each held bet settles under its own savepoint, and only an open bet
  can post, so a repeat is a no-op.
- **F3.** Events, facts, cursors, journals and repairs survive; event keys carry the season, so a new season's events are
  not swallowed. Existing keys without a season cannot collide with the new form, and week finalizing is also guarded
  by the facts already stored.
- **F7.** Membership is checked before due draft picks run.
- **Schema.** One additive table, `CREATE TABLE IF NOT EXISTS`. It needs the owner's approval as a schema change.

## Tests run (local, PostgreSQL 16.16, not CI)

| tree | what | result |
|---|---|---|
| `5c9d145` + the PR's new test file | the four integrity tests | **4 of 4 fail**, each on the defect it names, so they do detect them |
| `a4521697` | betting, fantasy, economy, prepare-db, integrity, plus my probe (24 files) | 312 passed, 1 skipped |
| `ee88b3c9` | fantasy and integrity, plus my probe (12 files) | 125 passed |
| `ee88b3c9` | `test/verify-selector.test.ts` | 219 passed |

My probe (`analysis/review/pr169_two_seasons_probe.test.ts.txt`) plays two real fantasy seasons in one league on
`a4521697` and `ee88b3c9`: the second season keeps the first's 22 events and appends 22 more with no gap in `seq`, and
both seasons' week and season facts are present.

Not run: full online suite, engine suite, UI, browser, anything on Render.

## Re-check at `eca5accf` (R169-2)

The one-line rule change restores the old behaviour for an enrolled competition and keeps the kickoff limit for a drafted
one; a test covers it. Local, PostgreSQL 16.16: fantasy and integrity suites 125 passed (11 files), `verify-selector`
219 passed. CI on `eca5accf` later passed (`test` and both advisory browser jobs; `deploy` skipped). **R169-2 is closed.** The verdict is otherwise
unchanged; R169-1 (the #167 conflict) still stands for whoever merges second.
