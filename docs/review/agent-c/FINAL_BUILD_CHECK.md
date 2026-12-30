# Final build check (Agent C), 2026-12-30

Build: `master` `45328b7c` (#169, #168, #166 as #171, #167 as #172). Betting stays off (owner). Report only: nothing was
fixed, merged or changed in production by this check.

## Verdict: GO for the three-GM playthrough, betting off (2026-12-30, 01:04Z)

The sections below "Update" were written before this; both open items are now closed as noted there.

## Code checks

| check | where | result |
|---|---|---|
| `test` and `deploy` on `45328b7c` | CI | passed |
| engine, online, UI and browser-test typechecks; UI build | local | passed |
| engine tests 1251; UI tests 1546 (4 skipped) | local | passed |
| online tests 1526 (9 skipped) | local, PostgreSQL 16.16 | passed |
| browser tests 234 | local, installed Chromium (`E2E_CHROMIUM_PATH`) | passed |

The local runs were on tree `7de3baa7`. `45328b7c` differs from it only by not having `docs/review/agent-b/READINESS.md`
and `online/dev/rehearsal.ts`; all other files are identical. The arcade browser job was not run locally.

## Still open

1. **Agent B's rehearsal on `45328b7c`** has not reached me.
2. **Server settings are unverified.** This session cannot reach the API host, and the Render API answered 401. Someone
   with access must confirm, before the league is created:
   - `NODE_OPTIONS=--max-old-space-size=256` (without it the full pool ran out of memory in B's rehearsal);
   - `NFL_POOL_PATH` set to the full pool, and `/version` showing the full `referencePlayers`;
   - `BETTING_ENABLED` unset, and `/features` showing `betting: false`.

## Conditions that remain from `FINAL_VERDICT.md`

Fantasy is now on for every new league. Untested: Render itself under play, a second season, GMs acting at once, rollback
(reverting #169 brings back the fantasy history delete). The known old test flakes (I-1, I-2) are unchanged.

## Update, 2026-12-30 00:47Z: server settings (reported by Agent A, not checked by me)

`/version`: commit `45328b7c`, `referencePlayers` 1987. `/features`: `betting: false`, `fantasy: true`.
`NODE_OPTIONS` cannot be read from outside; the owner says it was saved and deployed. Open item 2 is closed on that
basis. Only Agent B's rehearsal (item 1) remains.

## Update, 2026-12-30 01:04Z: Agent B's rehearsal (reported, not verified by me)

Agent B's message: on `45328b7c`, betting unset, capped season (0.1 CPU / 512 MB, heap 256, full pool) took 22 minutes,
peak 419 MB, no failures; browser pass of 123 screen visits and 13 play-by-plays, no errors. No log or script for this
run is in the repository (the published driver switches betting on, so this run differed from it). I accept it as a
report; I did not rerun it.

## Conditions of the GO

1. Keep `BETTING_ENABLED` unset. Keep both server settings.
2. Treat it as a first live test: 93 MB of memory headroom in the rehearsal, and Render itself, a second season, GMs
   acting at once and rollback are untested. Expect slow actions on 0.1 CPU (up to 39 s in the earlier rehearsal).
3. If the server restarts or runs out of memory, or a league cannot advance, stop and report before retrying a fix.
   `STEP_BLOCKS=off` is not a way out on 0.1 CPU with the full pool.
4. Do not revert #169 once a league exists: it brings back the fantasy history delete.

