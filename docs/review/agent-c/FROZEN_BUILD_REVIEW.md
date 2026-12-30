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
affected. My pass bar called arm 3's injuries "public", which was wrong.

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

## Still to review

Shop tilt (9c41fc2e) and weekly pay without a lineup (512cb829).
