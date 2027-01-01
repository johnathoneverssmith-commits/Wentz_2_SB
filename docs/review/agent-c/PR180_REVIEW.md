# PR #180 review (Agent C), head 94f2664c

Asked to check four things. Report only. CI was still running when this was written.

## Result: no blocker found in the four areas; three Low items and two notes for the owner

**1. New off-season stages.** Turn order, stale turns (the screen sends a turn token; finish and hand-to-staff are safe
to repeat), restarts (state is in the league document, opening is idempotent per season and window), forced advance,
absent GMs, vacant seats and inbox/push all read correctly. A probe of 12 generated leagues with every team on CPU
turns: 2676 staff moves, none refused by the rules, every window finished, no team over the cap afterwards.

**2. Out-of-window limit.** Enforced on the server for restructure, extend and release.
- **R180-1, Low:** a batch release is judged by its first cut only (`actions.ts` `releasePlayers`, `decideRelease`
  `inBatch`). A team one player over the limit can release any number of players in that one call, outside the window.
  Fix: let later cuts skip the gate only while the team is still over.

**3. Scheme fit off by default and betting.** Every simulation, replay and the book's public copy get their staffs from
`engineStaffFor`, so book and games agree. Not measured: the confirmation was run with scheme fit on, and `src/engine`
changed. Recommendation: rerun the full bar on the merged engine before betting is switched on.
- **Note for the owner:** leagues that already exist also switch to off, and settings lock once a league starts, so a
  running league cannot turn it back on.

**4. Updated tests.** 
- **R180-2, Low:** `e2e/support/offseason.ts` accepts any logged re-signing by team: it does not check the player's
  deal expired from that team, or the guarantee and cap hit.
- **R180-3, Low:** the PR text says 37 database tests were skipped and one failed locally; only CI covers them.

**Note for the owner:** a new online league defaults to 3 rounds by hand in each window. From round 4 the staff
re-signs, releases and restructures for a GM without asking.

## Not reviewed
The events screen, scouting screens, trade and pick projection screens, injuries tab, job review and wording changes
were not reviewed beyond a scan for unrevealed results (records are recomputed per viewer; the draft headline and job
review use only public or watched information). Nothing was tried in a browser.

## Re-check at 7449b213: passes

R180-1 fixed (every cut is judged; one refusal saves none of the batch, online and solo). R180-2 fixed (the browser test
checks the expiring club, cap hits and guarantee bounds). CI on this head: `test` and the advisory Chromium job passed,
`deploy` skipped; mergeable clean. Local: UI and online typecheck passed, `releaseBatch.test.ts` passed. The two owner
notes above and the betting-bar rerun before any switch-on still stand. A merge deploys both services.

## Delta 7449b213..695090e2 (traded draft picks): the fix works; one Low item

The rollover now judges the pick cleanup by the stage being entered. Local probe: this season's picks are still there
through the contract window and into the draft, and `tradedPicks.test.ts` passes.

- **R180-4, Low:** `coachingHiring` is not in `PICKS_SPENT_STAGES` (`saveMigration.ts`), so after a season's rookie
  draft the new backfill recreates the picks just used while the league sits at that stage (probe: 2028 reappears).
  Training camp removes them again and trading is closed then, so the effect is display only. Fix: add the stage.
- **For the owner:** leagues that already lost traded picks get the picks back for their original teams; the lost
  trades are not restored.
- The browser test now returns the fixture's traded picks before checking draft order; new-owner use is covered by the
  unit test only. A new league also lists its first year's picks, which no draft uses, until training camp.

## Head 232a4540: R180-4 fixed, CI `test` failed (looks intermittent)

The one-line fix is right. CI: 2 online tests failed of 1584 (`fantasy-rewards-runner` "pays once", `hidden-draws`
draft-class mean 1.5625, limit 1.5); browser job passed. Neither test is touched by the one-line change. Both files
passed 3 of 3 runs locally on PostgreSQL 16. `hidden-draws` draws from a random key each run, so it can fail by chance.
The rewards failure is a concurrency test that I have not explained. Not mergeable until CI is green.
