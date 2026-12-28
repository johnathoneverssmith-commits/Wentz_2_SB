# Findings register (open items)

One implementation owner and one reviewer each. B = Agent B, C = Agent C, A = coordinator. "Reproduced" means a run
showed it; "read" means from code only. Nothing below has a fix in master unless stated.

## Betting and fantasy (independent review, `claude/affectionate-bohr-f6l9p2` `1ea30bc9`)

The wallet owner found all of F1–F7 present on master `5c9d145` (2026-12-27).

| ID | Severity | Defect | Evidence | Owner / reviewer |
|---|---|---|---|---|
| F2 | Medium | A season that cannot be finalized strands reserved stakes | reproduced by B; fix in draft #169 (`eca5accf`), reviewed by C: conditionally ready, CI passed; remaining condition is the #167 merge of `store.ts` | B / C |
| F3 | Medium before rewards | Enabling fantasy next season deletes prior fantasy tables and outbox; event dedupe keys also lack the season | reproduced by B; fix in draft #169 (`eca5accf`), reviewed by C: conditionally ready, CI passed; remaining condition is the #167 merge of `store.ts` | B / C |
| F1 | Medium | Declining the Hooded Figure records a season-long own-team betting exclusion | read by the verifier; #167 says it fixes this, not yet verified | B / C |
| F4 | Low–Medium | No production path to void or correct a bet, though the rules text says corrections re-settle | read | B / C |
| F5 | Low | Retrying an accepted wager after the window locks errors (charged once) | reproduced | B / C |
| F6 | Low | An allowance installment is credited only if someone opens betting | read | B / C (policy: A) |
| F8 | Live fantasy on master | A new league's fantasy season never scores: drafted before the season number rolls over, it stays a season behind | reproduced by B's test; fix in draft #169 (`eca5accf`, the head C reviewed) | B / C |
| F7 | **Higher than first rated**: one non-member request ran a fantasy draft from pick 5 to 120 after a pick clock expired | `GET /leagues/:id/fantasy` runs `settleDraft` before the membership check | reproduced by B; fix in draft #169 (`eca5accf`), reviewed by C: conditionally ready, CI passed; remaining condition is the #167 merge of `store.ts` | B / C |

Also: `consumeLeague` has no production runner and would back-pay from cursor 0 if enabled. B / C.

## Playthrough and hosting

| ID | Item | Status | Owner / reviewer |
|---|---|---|---|
| REL-004 | Production uses the 8-player sample pool | **confirmed live** (`referencePlayers: 8`) | B / C |
| REL-003 | Render start command should change so deploys stop cleanly (`online/DEPLOY.md`) | production setting unverified | B / C |
| CAP-2 | **With the full pool, the server is killed for memory at 512 MB in the first season**, on master too and with betting and fantasy off. `NODE_OPTIONS=--max-old-space-size=256` completed the season (peak 402–410 MB, 2 of 2 at full CPU) | B's local measurement; 0.1 CPU run, second season, two leagues, Render and the 8-player pool not tested | B / C |
| CAP-1 | Instance below the audit's 0.5 CPU minimum | confirmed: Free, 0.1 CPU / 512 MB (owner inspected Render) | B / C |
| CAL-1 | **Betting odds are exploitable with no knowledge**: every over returns +27.9% per unit, every moneyline underdog +13.5% (full pool; sample pool also fails). Totals posted near 40.9 while replays average about 46.8; favourites overrated | C's interim calibration, window 1 only (`BETTING_CALIBRATION_RESULTS.md` on `claude/funny-pascal-7pz3rz`, `0cedb16b`). Pricing fix not assigned | C (calibration), B (any fix) / the other |
| UI-1 | Commissioner message says "Nothing changed" when only the reply was lost | Lead 3 report; #166 may change it | B / C |
| UI-2 | The normal button gives up near 245 s while the server can save until about 270 s | Lead 3 report; same | B / C |
| REV-166 | Independent review of #166 at `86cdbcad` | **done**: conditionally ready, no blocker or high (`docs/review/agent-c/PR166_REVIEW.md` on `claude/funny-pascal-7pz3rz`, `d8810470`). 0.1 CPU timings not reproduced | C / B |
| C166-1 | With #166 and betting on, the betting window and draft stay open while the block is played, even after "close betting and advance". Decide before betting is activated | C's probe and code reading; draft picks during a run not exercised | B / C |
| C166-2 | With #166, a press that did not move the league can be reported as moved if a GM withdraws "ready" mid-run | probe (server), code reading (client) | B / C |
| C166-3 | With #166, membership changes, seat claims and trade offers are also refused (423) while a block plays | code reading | B / C |
| REV-167 | Independent review of #167 at `eccbcab4` | **done**: conditionally ready as code; merging it turns fantasy on for every new league. `docs/review/agent-c/PR167_REVIEW.md` on `claude/funny-pascal-7pz3rz` (`53abb711`; its test section was not yet filled in) | C / B |
| R167-1 | **High before any betting market is opened**: with #167 a league made while betting is off stores betting on, so opening markets mid-season holds the next block and cannot be switched off until preseason | C's probe at `eccbcab4`; not reproduced by B | B / C |
| R167-4 | With #167, a window whose board cannot be filled gives no draft and no allowance installment | code reading | B / C (policy: A) |
| R169-1 | #167 conflicts with #169 in `fantasy/store.ts`; taking #167's text brings F3 back. Keep #169's in-place reset and run `side-games-integrity.test.ts` on the merged tree | trial merge | B / C |
| R169-2 | After #169, if every fantasy commit hook from rollover to kickoff fails, an enrolled competition no longer moves into the new season | code reading | B / C |
| R169-3 | With history kept, a first reward consumer starting at cursor 0 would pay every past season. Decide the start cursor before rewards | code reading | B / C |
| TEST-1 | `rewindSeasonStats` clamps week by week, so negative yardage leaves a few hidden yards visible; makes `result-visibility.test.ts` fail now and then. Older than these PRs | reproduced by C | B / C |
| TEST-2 | `hidden-draws.test.ts` fails about 1 run in 100. Older than these PRs | measured by C | B / C |
| REPLAY-1 | Changing `NFL_POOL_PATH` changes the engine stamp: games with stored replay inputs refuse to replay (scores remain); older games might replay differently | code reading | B / C |
| INT-1 | #166 and #167 conflict (`online/schema.sql`, `risk-map.json`) and have never been tested together | conflict confirmed by trial merge | B / C |
| BET-1 | On master a due betting window can be skipped if nobody opens the betting page before the block press. In the rehearsal, open it before each press | from #167's text, not reproduced | B / C |

## Economy (analysis, not defects)

C's approved-versus-pending reconciliation: `docs/review/agent-c/ECONOMY_RECONCILIATION.md` on
`claude/funny-pascal-7pz3rz` (`6442c407`). No document was merged.

Owner C, reviewer B. Findings from the balance analyst (`claude/dreamy-wozniak-ksdsf9` `b2960b25`): paying absent
managers is the biggest balance lever (inactive mean 1652 against 855); a bet has positive value when the true chance
exceeds the quoted one by more than the hold allows. Raw probe output: `artifacts/economy/economy_probe_raw.tar.gz` at `a44e9669` on that branch, sha256
`73533459c2c1fc9602ba5d3db94205d56f0cdba5f15254a4dbe4cd0037b85aea`.
Some JSON outputs were not regenerated after later edits.

## Earlier core audit (`docs/audit/combined-report.md`, merged by #164)

Its fixed items are in master. Still open there, backlog unless the rehearsal hits them: PLAY-102, LIFE-8, 9, 10, 17,
18, 19, 20, 22, REL-011, STRAT-101 to 104, PLAY-105, 107, 108, 109, 110 to 113. Owner B, reviewer C. REL-003 and REL-004
are listed above.
