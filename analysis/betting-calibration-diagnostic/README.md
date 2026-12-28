# Betting prices: a diagnostic, not a calibration

Quoted probability against this engine's own results, once with the full player pool as the engine's reference
(`full*.json`) and once with the 8-player sample (`samp*.json`), which is what production reported (`referencePlayers: 8`)
when read on 2026-12-27.

- **Code:** the working tree of PR 167 on 2026-12-24, before it was committed (now `eccbcab`). Talent impact Amplified.
- **Sample:** one league (seed 4242), weeks 1-4, 64 games x 120 repeats = 7,680 games per pool. Repeats use different dice.
- **Uncertainty:** only 64 distinct matchups and 7-17 moneyline sides per bucket. Repeats of a matchup are not new evidence
  about other matchups. Roughly 4-5 points on any single side.
- **Result:** `summary.txt`. With the 8-player pool, moneylines are far too extreme (5.4% quoted, 24.9% actual). With the
  full pool they are much closer. Spreads and totals are near even in both.
- **Not measured:** futures, weeks after 4, other leagues, other talent settings. Parlays: one per tier only.

This does not support turning on any market. `node summarize.mjs .` prints the summary. `cal.ts.txt` is the script, kept as
text because `analysis/` is type-checked and it imports the online server; to run it, copy it to `online/dev/cal.ts`
and run it with the `@/` alias, `REPS=60`, `BASE=1` or `2`, and `NFL_POOL_PATH` set to the pool.
