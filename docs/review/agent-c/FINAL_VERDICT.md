# Release verdict (Agent C), 2026-12-28

Proposed build: `claude/playthrough-integ` `9cb15f63` = `master` `5c9d145` + #169 `eca5accf` + #166 `86cdbcad` +
#167 `eccbcab4` (draft PR #170, CI only, not for merging). Nothing was merged, deployed or enabled.

## Owner decision, 2026-12-29: betting off

The owner first chose a spread-only trial, then withdrew it ("wait pause. betting off"). Leave `BETTING_ENABLED` and
`BETTING_MARKETS` unset. The spread-only check started for the trial was stopped then. The owner later asked for it as a test only, with betting
still off for the playthrough (below).

**Spread-only test run** (local, not CI, `eccbcab4`, full player pool, `BETTING_MARKETS=spread`, three GMs, one season;
`analysis/review/pr167_spread_only_probe.test.ts.txt`): passed. Four windows, each with a board of 9 spread selections and
no other kind; 36 bets placed, all settled (22 won, 14 lost, none left open); no errors; the season reached the playoffs.
It tests that the flow works, not that the odds are fair (they are not: `BETTING_CALIBRATION_RESULTS.md`), and 36 bets
say nothing about returns.

## Verdict

| what | verdict |
|---|---|
| Three-GM season with fantasy and football, betting off | **CONDITIONALLY READY** |
| Points betting, any market | **BLOCKED** |
| Fantasy rewards | **BLOCKED** (not approved, no runner) |

**Conditions for the playthrough**

1. Owner approves each merge as a deploy, and #167's merge as turning fantasy on for new leagues.
2. Merge order #169, #166, #167, with the integration branch's resolution of the fantasy conflict (R167-2).
3. Before the league is created: the heap cap and the full player pool, as in Agent B's `READINESS.md`; `BETTING_ENABLED`
   unset. Check `/version` shows the full reference pool.
4. Accept what is untested: Render itself, a second season, GMs acting at once, rollback. The only run at production
   limits peaked at 436 MB of 512 and had a 39 s request.

## Evidence

| check | where | result |
|---|---|---|
| `test` and advisory browser jobs on `9cb15f63` | CI | passed |
| typechecks, UI build, engine tests (1251), UI tests (1534, 4 skipped) on `db56d0bc` | local | passed |
| online tests on `db56d0bc` | local, PostgreSQL 16.16 | 1524 passed, 9 skipped, **2 failed** (below); both files then passed 5 runs in a row |
| side-game suites on #167 | local | 498 passed, 1 skipped |
| three-account season at 0.1 CPU / 512 MB | Agent B's machine; not rerun by me | passed once |
| betting calibration, 35 held-out leagues | local | exploitable on every market |

`9cb15f63` differs from `db56d0bc` only in one document.

## Open findings, most severe first

| id | severity | what | blocks |
|---|---|---|---|
| Calibration | High | every market, futures included, pays a bettor who picks well; blind rules such as "every over" win | betting |
| R167-1 | High before markets open | enabling markets mid-season holds running leagues, with no switch-off | betting activation |
| C166-1 | Medium | betting window stays open while a block is being played | betting activation |
| R167-2 / R169-1 | Medium | merging #167's own text brings back fantasy history loss | resolved on the integration branch |
| R169-3 | Medium before rewards | a first reward run would pay every retained past season | rewards |
| I-1 | Low, older than these PRs | `rewindSeasonStats` clamps at zero week by week, so negative yardage leaves residue: a GM who has watched nothing can see a few hidden yards. Reproduced: lines 0 and -3 rewind to 3 | nothing; makes `result-visibility.test.ts` fail now and then |
| I-2 | Info, older than these PRs | `hidden-draws.test.ts` compares a random draw with a 1.5 bound and fails about 1 run in 100 (39 of 4000) | nothing |
| R167-3 to 8, R169-4 to 6, C166-2 to 6 | Low / info | see the per-PR files | nothing |

## Owner approvals still needed

1. Merge (and so deploy) #169, including its new table.
2. Merge #166.
3. Merge #167, including fantasy on by default.
4. Set `NODE_OPTIONS=--max-old-space-size=256` and `NFL_POOL_PATH` (changes results of any league already in progress).
5. Betting stays off (recommended). Before it ever opens: decide R167-1, and fix and re-measure pricing.
6. Rewards stay off. Before enabling: the start cursor, inactive-GM pay and allowance (`ECONOMY_RECONCILIATION.md`, section 2).
7. The other economy decisions in that section, none of which blocks the playthrough with betting off.

Details: `PR166_REVIEW.md`, `PR167_REVIEW.md`, `PR169_REVIEW.md`, `BETTING_CALIBRATION_RESULTS.md`,
`ECONOMY_RECONCILIATION.md`.
