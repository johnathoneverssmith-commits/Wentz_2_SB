# Past-season replay

**Status: not offered.** A past-season game (`LeagueState.gameArchive`) cannot be re-simulated faithfully, so the UI
never offers a replay for one. `state/gameHistory.ts` `archivedGameView` is the single source of what is shown:
the recorded trace (last season only) as recorded, else the scoring summary or box score plus the line
"Replay is unavailable for past seasons...". Current-season replay (`online/src/blocks.ts` `regenerateBroadcast`)
is unaffected.

## Why the archive is not enough
A replay is `broadcastGame(seed, ...)` with the rosters, depth charts, weather, plans, staffs, scale and event
state of that day. The archive keeps (from `GameResult`): score, totals, scoring plays, player lines, `plans`,
`staffs`, `weather` (display string only), `sidelined`, `eventRatings`, and, for the previous season only, the
stored `broadcast`. It does not keep what ages and changes after the season: player ratings, depth charts, who
was on each roster, the league seed the game seed derives from (`gameSeed` hashes `state.season` etc., and the
live state has moved on), the engine version, and `talentImpact`/`offenseAdjust`/other config at the time.

## What a future archive must store per game to replay exactly
- the exact game seed (or every input of `gameSeed`) and the engine version/`simEngineVersion`;
- both full dressed rosters as simulated (ids, ratings after `eventRatings`, positions) and the depth order used;
- weather inputs (the `weatherFor` result, not the display string), neutral-site and `mustDecide` flags;
- `talentScale`, `offenseAdjust`, overtime rules, league format/season shape;
- plans and staffs (already stored), the `sidelined` list (already stored) and `eventRatings` (already stored);
- random-event availability/squad state in force that week (absences, hooded-figure unavailability);
- a regression test that replays an archived game and compares byte for byte with the original trace.
