# Independent review: PR #173, rewind hidden stat weeks exactly (Agent C), 2026-12-30

Head `f7b6420b`. CI `test` and advisory browser job passed; `deploy` skipped. Report only; not merged.

**Verdict: READY TO MERGE.** Fixes I-1. No blocking finding.

- Summing each player's hidden weeks and subtracting once is exact; all numeric game-line fields are the ones accrual
  adds, so removing the zero floor cannot create a stray negative in a consistent document.
- Clearing the ledger in `resetSeasonStats` and `wipePreseason` is safe: both run before a block is simulated (which
  starts a fresh ledger), so fantasy capture loses nothing.
- Low, old saves only: the guard for a pre-reset ledger compares game counts per player, so a stale ledger with no more
  games than the current season holds would still be subtracted (and could now go below zero rather than stop at it).
  It lasts only until that league's next block.

Local, not CI, PostgreSQL 16.16, merged onto `master` `45328b7c`: UI and online typechecks passed; `statLedger` and
preseason UI tests 9 passed; `result-visibility` 14 passed, five runs in a row; online `betting*`, `fantasy*`,
`preseason*`, `random-events*`, `side-games` 328 passed, 1 skipped. That includes the betting tests its author could not
run to completion.
