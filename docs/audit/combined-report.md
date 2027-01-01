# Core audit: combined report

23 December 2026. Base: master `57f51164`. Combined fixes: draft PR #164. Playoff fixes alone: draft PR #161 (`4ff762be`).
Details and evidence for every ID: `opus-core-findings.md`, `lead2-gameplay.md`, `lead2-presentation.md`, `lead2-strategy.md`.
Nothing has been merged or deployed. "Local" means a cloud container, not CI and not production.

## 1. Verdict for three-human play

- **Master as deployed: blocked.** An online NFL-format league cannot play its postseason (REL-001, REL-005). The workarounds are the commissioner's "move on without them" and the phase deadline.
- **With #161: conditionally ready.** The postseason works. The lifecycle defects below remain, and some can stop a league over several seasons.
- **With #164: ready, on these conditions:**
  1. CI is green on its exact head.
  2. The API server has a full reference pool. If it runs on the 8-player sample, ratings barely affect sacks and completions (REL-004). Not known from here.
  3. The API server has at least 0.5 CPU and 512 MB. At 0.1 CPU the longest block does not finish.
  4. The start command is changed so a deploy stops the server cleanly (REL-003, `online/DEPLOY.md`).

## 2. Findings by severity

| Severity | Fixed | Open |
|---|---|---|
| P0 | REL-001 every playoff press refused; REL-005 no button once the commissioner is out | none |
| P1 | LIFE-1 extension erased a guarantee; LIFE-2 practice-squad hole filled by a star at the minimum; LIFE-11 staff cuts that open no room; LIFE-16 fired GM on a reopened seat stops the league; PLAY-101/LIFE-14 humans-only playoffs not credited; PLAY-103/LIFE-15 no job left; UX-101 unsaved game plan wiped; UX-104, 105, 107, 110, 113 | REL-004 sample pool; PLAY-102 offseason CPU trade offers that can never be accepted |
| P2 | REL-002, 006, 007, 008, 009; LIFE-3, 4, 5, 12, 13, 21; PLAY-104, 106; UX-102, 106, 108, 109, 111, 112 | REL-003; LIFE-17 no legal way under the cap; STRAT-101, 102; PLAY-107, 108, 109 |
| P3 | REL-010; LIFE-6, 7; UX-103, 114 | LIFE-8, 9, 10, 18, 19, 20, 22; REL-011; STRAT-103, 104; PLAY-105, 110 to 113 |

Severity is the reporting lead's, except REL-006 and LIFE-14/15, where the leads differed.

## 3. Fixes and integrated version

PR #164 merges #161, #160, #163 and Lead 1's branch `claude/relaxed-einstein-6xgllv` (`fbf7d9f1`), plus the corrections from the independent review.
No change to `src/engine`, the artifacts, `schema.sql` or dependencies: stored replays keep working. The exact head and its checks are on the PR.

## 4. Performance and capacity (Lead 1, local)

512 MB limit, full fixture pool, PostgreSQL on the same machine, median seconds from press to answer, 1 to 3 runs a figure, at `4d3fd6da`. Two or three limited servers shared a 4-CPU machine.

| CPU | Preseason | Weeks 14-18 | Wild Card | Weeks 14-18, prepared |
|---|---|---|---|---|
| 1 | 5.5 | 7.5 | 1.6 | 1.2 |
| 0.5 | 11.9 | 19.5 | 3.2 | 2.8 |
| 0.25 | 28.3 | 52.4 | 7.7 | 5.6 |
| 0.1 | not reliable | stopped at 120 s, nothing saved | 56 | cannot be prepared |

At 1 CPU later rounds took 1.0 to 1.2 s. Memory peaked at 381 MB. Preparation covers preseason and regular season, not the postseason. Leagues share one worker: three pressing together took 4.4, 8.5 and 13.1 s on 4 CPUs.
An earlier claim that 512 MB is not enough was a test error and is withdrawn.

## 5. Several seasons: accounting and lifecycle (Lead 3)

- Seven leagues (seeds 7101 to 7707; both formats; casual to master; 1 to 3 humans, some passive), 5 to 8 seasons played, real rules and engine, books recomputed after every step.
- Master: **4 of 7 got stuck**. The combined version, after the review's corrections (`50ed1bd6`), full pool: **7 of 7 finished, 0 violations**.
- PostgreSQL 16, humans-only: passed with every request sent twice, failures injected at rollovers, and 5 forced kills. NFL, 3 seasons: played to the end but failed its check on repeated extensions (LIFE-18), and was not repeated.
- No free-cut route, double dead money, or repeated aging, development, retirement or awards.

## 6. Strategy and presentation (Lead 2)

- No game-plan dial at the tested settings is a detectable gain for every roster; fit matters for passing, blitzing, quarterback runs and returns. No CPU philosophy's plan is detectably better or worse. No tuning proposed.
- Four late-game decisions are questionable (STRAT-101 to 104). A patch exists, not applied and not run against the engine suite.
- NFL-format leagues stayed competitive: 5 to 7 champions in 8 seasons.
- 14 presentation defects fixed, most on phones. Contrast below 4.5:1 was repaired where measured.

## 7. Evidence and limits

- CI was green on #161 (`4ff762be`), #160 (`36932d33`), #163 (`447724f9`) and on #164 at `a2ce0a32`, before the review's corrections. The current head's CI is on the PR and is the authority.
- Browser: Lead 1 played a whole postseason in three browsers at `4ff762be`, commissioner out from the start. The browser suites are part of CI (advisory).
- Independent review of `a2ce0a32`: approve with two conditions, both met. It found a regression in Lead 3's own LIFE-11 fix (a starting quarterback cut over a $0.5M overage), now corrected and tested.
- Failures explained: a deadlock in a local run (the test setup, which led to REL-006); a local PostgreSQL that stopped by itself (cause not found; the suites were rerun and passed); a red shutdown test in Lead 1's CI (a real defect, fixed in `fbf7d9f1`).
- Not tested: production, real phones, Safari, Firefox, screen readers, 200% zoom; two live servers on the final head; real old saves; NFL format beyond 3 seasons on PostgreSQL.
- The online CI suite runs on the 8-player sample pool, so its statistics baseline includes REL-004.

## 8. Decisions and merge order

**Order**
1. #161, at a quiet moment. A press during any deploy of today's server can fail without saving.
2. Check the reference pool (below) before trusting ratings or tuning anything.
3. #164. It contains #161, #160 and #163; close #160 and #163 afterwards. Do not merge #160 alone.
4. Close #137: it conflicts with master and plays rounds nobody pressed for.
5. Balance changes (REL-004, STRAT) together, between seasons: they stop older replays and need a new baseline.
6. Design step 1, on its own branch, after #164.

**Needed for #164**
- REL-006: the server waits briefly and retries when applying its schema. Recommended.
- LIFE-11: staff and CPU teams cut only where it opens cap room, bench first. Recommended.
- LIFE-16: a reopened seat's team is not offered to a fired GM. Recommended.

**Needed from the hosting side**
- REL-004: is `NFL_POOL_PATH` set, or does the log show `engine: non-finite M04 shift on SACK`? If affected, load a committed full pool in the server.
- REL-003: change the Render start command as in `online/DEPLOY.md`. Confirm the instance has at least 0.5 CPU.

**Can wait**
- PLAY-102: stop offseason CPU trade offers (recommended) or open an offseason trade window.
- LIFE-17: give a GM a way out when they cannot get under the cap, or a penalty for being forced through.
- LIFE-8, 9, 10, 22: what rollover, restructures, retirement and long extensions do to guaranteed money. LIFE-19: CPU cut and re-sign churn.
- STRAT-101 to 104, PLAY-105, 107, 108, 109, 113, and the remaining DESIGN items.
