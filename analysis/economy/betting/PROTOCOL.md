# Calibration protocol (fixed before any held-out league was simulated)

Written 2026-12-28. Follows `docs/BETTING_CALIBRATION.md` (`976dd73b`); where this narrows it, it says so.

**Pinned inputs** (Agent A's provisional baseline, not an owner decision): code `5c9d14571683e1cdc4b479d2cbe731122e57be39`,
roster and reference pool `ui-source/src/data/pool-2026.json`, sha256
`136d2e5e284d95edad6b32490cf98376fce97570732f6184da57c686fa4660fa`. NFL format, three human GMs.
Second arm: the engine reference left at the 8-player sample, which is what production reports today.

**Truth** is `runBlockJob` on the document the server would simulate, under random study-only keys. **Quotes** are the
betting module's pricing and board builder. Harness: `calibrate.mjs`.

**Held-out league seeds** (never simulated before this file was committed; the harness pilot used 9001 only):

| Arm | Seeds | Replays | Talent | Window |
|---|---|---|---|---|
| main | 7101-7112 | 400 | amplified (new-league default) | 1 (weeks 1-4) |
| realistic | 7201-7208 | 400 | realistic | 1 |
| second window | 7301-7308 | 400 | amplified | 2 (weeks 5-9, injuries public) |
| sample reference | 7401-7404 | 300 | amplified | 1 |
| futures | 7501-7503 | 200 whole seasons | amplified | 1 |

**Split within a league.** Replays are split in half. Any "best-priced" selection is made on half A and valued on half B, so
the selection does not flatter itself.

**Unit of replication** is the league. Intervals are bootstraps that resample leagues.

**Reported per market** (moneyline, spread, total, parlay, division and champion future):

1. quoted chance against replayed frequency, by tier: signed and absolute error;
2. bettor expected value per unit staked: all offerings, the board's offerings, and the best one and three on each board;
3. share of board offerings whose true chance is within 5 and 10 points of the tier they are sold under.

**Decision rule** (from the method document; **not owner-approved**): a market is recommended only if the upper 95% bound of
expected value is at or below zero both on average and for the best-priced selections, in every arm that applies to it.
Anything else stays off.

**Not covered:** humans-only formats, fantasy-drafted rosters, mixed CPU strategies beyond what the league seeds vary,
later windows than the second, the deadline window, own information a GM has about plans. These stay unvalidated.
