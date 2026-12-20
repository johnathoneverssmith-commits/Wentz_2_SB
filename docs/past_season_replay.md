# Past-season replay

**Status: offered online, for the games the archive keeps.** An archived game (`LeagueState.gameArchive`: the human
teams' games of the last `ARCHIVE_SEASONS_KEPT` = 5 seasons, preseason games of the last 2) keeps its server-only
simulation inputs (`GameResult.replayInputs` + the content-addressed `LeagueState.replayBook`,
`online/src/replayBook.ts`) exactly as long as the archive keeps the game. `pruneReplayBook` runs after the archive is
trimmed (rollover, preseason wipe, block start) and keeps only squads referenced by a game in `state.games` or the
archive; a dropped archived game takes its squads and players with it. Solo (offline) leagues keep no inputs and are
unchanged: stored trace, else summary, else score (`archivedGameView`).

**Route.** `GET /leagues/:id/games/:gameId/broadcast` finds the game in `state.games`, then the archive. Visibility is not
widened: a current game needs the GM's reveal markers (`visibleGames`); an archived one must be in `visibleArchive` (the
GMs who had revealed it when it was archived). A CPU-only game is not archived and so not replayable after rollover.

**Compatibility.** Each game's `replayInputs.engine` is a stamp (`online/src/engineStamp.ts`): sha-256 (16 hex) of the
engine artifacts (`REQUIRED_ARTIFACTS`), the reference pool version, every `src/engine/*.ts` file's bytes and
`REPLAY_FORMAT`, computed once per process. If the running stamp differs, or a game has no stamp, the route answers 409
("recorded with a different engine version ... score and box score stand") instead of producing a different game. Any
edit to `src/engine/*.ts`, even a comment, therefore refuses older replays; UI-side adapter code is not hashed, so a
change that alters what it feeds the engine must bump `REPLAY_FORMAT`. An archived game saved without inputs is refused.

**Privacy.** `privacyView.stripReplayInputs` removes the book and every reference (games and archive) from each
client copy; replay and refusal paths log nothing of the inputs (tests spy on console and scan pull, poll, feed, errors).

**Storage (measured, 32 teams, 2 human GMs, full 17-week season + playoffs, 5 archived seasons).** Per season the book adds about
0.45 MB raw JSON (about 20 squads, about 1,000 rating lines) plus ~5 KB of references. At full retention: 2.2 MB raw JSON
added to a 3.8 MB league (6.0 MB total); JSONB `pg_column_size` 1.36 MB -> 2.20 MB; `withLeague` round trip about
404 ms -> 505 ms, read 22 -> 47 ms. More human GMs mean more archived games and more distinct opponents; the cost is
bounded by 32 teams x seasons kept x distinct ratings.

## History: why the archive alone is not enough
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
