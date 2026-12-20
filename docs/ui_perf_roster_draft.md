# Frontend performance: roster and draft screens

Measured on a production build with full, populated leagues. One demonstrated
bottleneck was fixed; the rest are recorded as "no material JS cost" or
inconclusive, with no speculative changes.

## Method
- Build: `npm --prefix ui-source run build` (production, minified), served by `vite preview`.
- Data: the e2e fixture leagues (`e2e/fixtures/build.ts`, seed 4242), real 2026 NFL pool
  (~2,000 players): `fantasy-draft` (640-pick board, human on the clock), a rookie draft
  (temporary `offseasonDraft` fixture entry, 7-round class), `preseason` (53-man rosters),
  `midseason-fa` (318 unsigned).
- Browser: Chromium 1243 headless (software compositing, no GPU), 1280x900, local loopback.
  Runs at CPU throttle 1x and 4x (CDP `Emulation.setCPUThrottlingRate`). Server time is
  excluded: all leagues are local saves and the Mock engine, no network.
- Metric: "sync ms" = input/change event dispatch until React has committed (JS + reconcile),
  excluding browser raster/paint. The double-rAF "to next frame" figure was also taken; in
  this headless software-rendered browser it adds 100-200 ms of paint with no script, style or
  layout cost (long-animation-frame shows 0 ms script/style/render), so it is **not** treated
  as a frontend JS cost and can't be attributed to the app.
- Single runs, medians of per-keystroke values; run-to-run noise is roughly +/-20-30%.

## Finding (fixed)
`DraftRoom` called `bestAvailable(s)` (the AI-style suggestion: need per position over every
player, surplus lines, shortlist) in render whenever it was the viewer's pick. It depends only on
the store, but ran on every search keystroke, sort and filter change: ~236 ms of 325 ms DraftRoom
render time per profile at 4x. It is now a once-per-state lazy value (`useMemo` keyed on the
store state), so it is recomputed after any pick/trade/sign and not while typing.

Repeated measurement: 7 interleaved before/after runs per cell on the same machine and
fixtures, each run = per-interaction median over 3 repetitions (10 keystrokes, 4 position
changes, 4 sort changes). Cells are median of the 7 run-medians [min-max]. "Commit" = event
dispatch to React commit (JS + reconcile). "Visible" = event to the second animation frame
after it (includes browser style/layout/paint; in this GPU-less headless Chromium that is
dominated by software raster, so treat it as indicative only). Production build, before =
`origin/master` DraftRoom, after = this branch.

| Fantasy draft, ms | 1x before | 1x after | 4x before | 4x after |
|---|---|---|---|---|
| keystroke, commit | 9.2 [8.2-10.2] | 4.4 [3.8-4.8] | 41.4 [37.6-47.8] | 20.3 [16.3-22.8] |
| keystroke, visible | 25.1 [23.4-26.8] | 21.1 [19.8-24.4] | 95.5 [86.3-118.0] | 74.9 [64.5-83.0] |
| position filter, commit | 9.5 [9.2-10.1] | 5.8 [4.6-6.3] | 43.2 [40.3-46.5] | 22.4 [20.1-25.8] |
| position filter, visible | 27.6 [25.9-29.6] | 25.5 [21.8-29.0] | 124.8 [115.9-137.4] | 104.6 [96.7-113.7] |
| sort, commit | 10.7 [10.0-11.3] | 6.4 [5.8-7.2] | 48.1 [43.5-55.2] | 28.1 [26.3-31.6] |
| sort, visible | 29.5 [28.5-32.2] | 25.0 [23.0-31.1] | 134.6 [118.8-146.3] | 113.4 [106.5-127.1] |

| Rookie draft, ms | 1x before | 1x after | 4x before | 4x after |
|---|---|---|---|---|
| keystroke, commit | 7.2 [7.1-8.1] | 4.1 [3.8-5.0] | 31.7 [31.2-35.9] | 18.0 [16.5-19.7] |
| keystroke, visible | 24.6 [20.2-28.1] | 19.9 [18.3-23.5] | 57.2 [52.4-70.8] | 42.0 [35.0-42.8] |
| position filter, commit | 9.0 [7.4-10.5] | 5.6 [5.3-7.4] | 37.7 [35.5-44.8] | 28.3 [24.5-35.4] |
| position filter, visible | 30.2 [28.8-34.6] | 28.0 [26.3-30.1] | 147.5 [120.0-167.5] | 131.2 [127.5-159.6] |
| sort, commit | 9.8 [8.9-13.3] | 7.4 [6.6-9.4] | 45.8 [44.4-65.0] | 32.7 [31.0-37.0] |
| sort, visible | 34.8 [32.2-49.6] | 33.1 [31.0-38.6] | 173.1 [164.7-237.7] | 162.4 [145.0-176.4] |

Commit time drops about 25-50% with non-overlapping ranges in every cell except rookie sort at
1x (ranges touch). Visible response improves less (about 5-20%) because paint/raster is
unchanged and large; the rookie 4x visible position/sort ranges overlap, so no visible gain is
claimed there. Measurements are not asserted in CI.

## Memoization audit
The suggestion is memoized on the store state object `useStore()` returns. Every update path
replaces it: immer producers (picks, the CPU sweep, autopick, signings, trades) and shallow
`setState` merges (online snapshots, saves), so `s` is a new object each time and the value is
recomputed lazily on the next render that needs it. `bestAvailable` reads only `s`. In-place
mutation would also not re-render the screen, so it cannot show a stale value that an unmemoized
version would not. `ui-source/src/state/draftSuggestionFreshness.test.ts` pins each path and the
replacement suggestion after a pick.

## Measured, no material JS bottleneck (not changed)
- Free-agency board search: 2-14 ms/keystroke at 1x, 15-50 ms at 4x. It re-derives its list
  every render but that totals a few ms.
- Roster & Cap: selecting a player 0.2-3 ms; switching position group 0.1-2 ms; tab changes
  ~15 ms of script per switch (profile). League Rosters team switch: ~10 ms of script.
- Remaining time in these interactions is raster/paint in a GPU-less headless browser: not
  reproducible as a JS cost here, and **inconclusive** for real hardware.
- Initial draft screen render (about 0.9 s at 1x, 3-3.5 s at 4x to first table, including app
  boot, save parse and the draft's own sweep) and a pick's round trip (about 0.3-0.5 s at 1x, 1.1-1.5 s
  at 4x: the AI picks sweeping in the store) were not split further; they are store/sim work,
  out of scope here.
- Virtualization was not added: the board already caps at 100 rows ("Show more"), and the
  measured cost was not row count.

## Regression guard
`e2e/specs/draft.spec.ts` ("the suggested pick is stable while searching, and follows the
board after a pick") pins that the suggestion does not change with the search box, that after
the pick I am on the clock again with a different suggestion that is on the board, and that a
reload (fresh mount, no memo) shows that same player.
