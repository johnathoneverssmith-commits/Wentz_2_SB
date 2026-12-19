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

| Fantasy draft (full pool, on the clock), sync ms | before 1x | after 1x | before 4x | after 4x |
|---|---|---|---|---|
| keystroke, 1st char (median of "jackson") | 13.5 (7.3) | 7.5 (2.5) | 48.9 (33.7) | 29.7 (12.6) |
| position filter -> QB | 11.6 | 5.7 | 36.7 | 18.5 |
| sort change (4 orders, median) | 10.0 | 5.6 | 46.9 | 26.2 |

| Rookie draft, sync ms | before 1x | after 1x | before 4x | after 4x |
|---|---|---|---|---|
| keystroke ("jackson" median) | 6.6 | 3.2 | 54.1 | 29.7 |
| position filter | 12.3 | 6.9 | 72.6 | 27.4 |
| sort change (median) | 10.2 | 6.5 | 45.4 | 36.1 |

Roughly 40-50% less per-interaction JS in the draft room; unchanged behaviour (e2e regression
below).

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
board after a pick") pins that the memoized suggestion does not change with the search box
and does not go stale after a pick.
