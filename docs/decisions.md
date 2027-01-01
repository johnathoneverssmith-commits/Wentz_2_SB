# Design decisions & open questions

Running log. Each entry: **status** (open / decided / deferred), the question,
and — once decided — what and why. Convert relative dates to absolute.

---

## OQ-8 — Simulation engine architecture
**Status:** decided (2026-09-08); Phase A (audit) done, Phase B not started.

The engine follows `docs/engine_spec.md` (the empirical modeling build
contract): a stochastic play-by-play engine in three separated layers —
empirical nflverse baseline → current-player rating modifiers → calibration of
how far ratings may move the baseline. 25 numbered resolvers; strict
no-leakage rules; `overall` never touches a play outcome.

**Decisions:**
- **Split toolchain.** The §28 data audit is pure inspection → done in
  TypeScript in this repo (`analysis/`, `hyparquet`). Model fitting (Phase B+)
  needs scikit-learn → Python venv, added when Phase B starts. See
  `analysis/README.md`.
- **Layout.** `analysis/` (pipeline) + `artifacts/` (committed — the runtime
  loads these) inside this repo. `data/*.parquet` git-ignored. The existing TS
  project becomes the runtime engine that consumes `artifacts/`.
- **Seasons.** 2023–2025 only for the production baseline (spec §6.5).
  2020–2022 parquets exist locally but are unused.

**Audit findings that feed later models** (full report:
`artifacts/schema/data_quality_report.md`):
1. All 3 seasons: identical 372-col schema, all §1.1 required fields present.
2. `goal_to_go` physical type changed INT32 (2023) → DOUBLE (2024–25); values
   unaffected, but a typed Python load must coerce.
3. `run_gap` is ~26% missing within `play_type == "run"` → Model 13 fits
   LEFT/MIDDLE/RIGHT from `run_location` (≈0% missing) as the V1 target.
4. Kickoffs: 2023 ≠ 2024 ≠ 2025 (touchback 73%→64%→21%). Model 22 trains on
   2024–25 only *and* likely needs a 2024-vs-2025 regime indicator; onside
   kicks (`desc` "kicks onside", ~53/yr in 2025) are a separate event.
5. `roof == "open"` appears in 2023 (1,999 rows), gone by 2024 — models must
   accept the category. `temp`/`wind` structurally null indoors (§17.1).
6. ~72–86 scrambles/yr have `qb_scramble == 1 & qb_dropback == 0` — Model 04's
   `qb_dropback == 1` population misses them; use the derived `qb_player_id`.
7. `players_local_final.csv`: `free_agent` is `true` for all 1,987 players
   (fantasy-draft pool) — **not** a roster-status signal. Build the active-role
   reference pool from `nfl_team` + `overall` (spec §3 fallback), which
   `artifacts/ratings/attribute_reference_stats.json` now does (1,024-player
   pool, per-attribute mean/SD).

**Phase B started (2026-09-08).** Python 3.12 venv at `analysis/.venv`
(`analysis/requirements.txt`). This machine is Windows-on-ARM — no `pyarrow`
wheel — so the pipeline uses **polars** for parquet I/O + dataframes and feeds
sklearn numpy arrays. `analysis/lib_py/` mirrors `lib/filters.ts` (§6) and adds
§7 split / §8 metrics / §8 model builders / §20 report scaffold.

- **Model 01 (fourth-down action)** done — `analysis/02_fourth_down.py`,
  `artifacts/models/fourth_down.*`, `artifacts/models/m01.report.md`.
  Multinomial GO/FG/PUNT. Chosen: `HistGradientBoostingClassifier`
  (2024-val log loss 0.271 vs 0.304 for spline+logistic — a decisive gap, not
  a marginal one; HGB is a §8-sanctioned calibrated tree). 2025 locked-test
  log loss **0.241**, per-class calibration slopes 0.90–1.07, ECE ≤ 2.5%.
  Environment (`roof`/`temp`/`wind`) adds ~nothing (Δ log loss < 0.001) —
  kept but prunable. Conditional diagnostic: the 2023–24-trained model
  **under-predicts 4th-and-short GO by ~7pts in 2025** (league aggressiveness
  drift — spec §16 territory, not a bug; do not tune the baseline on 2025).

**Phase B complete (2026-09-08).** All 15 league-baseline resolvers fitted,
validated on the 2025 locked holdout, refit for production, and reported per
§20 — see `analysis/README.md` for the table. Rating modifiers = 0 throughout.

- **Toolchain gotcha:** scipy-openblas oversubscribes threads on Windows-ARM
  (a 20k-row multinomial lbfgs fit: 92 s → 0.03 s once `OPENBLAS/OMP/MKL/
  NUMEXPR_NUM_THREADS=1`). `lib_py/__init__.py` sets these before numpy loads;
  every `NN_*.py` imports `lib_py` first.
- **`lib_py/pipeline.py`** — one `run_resolver()` for every binary/multiclass
  model (dev C-grid + HGB challenger, HGB only wins by >0.003 log loss;
  locked test; production refit; §21 auto-slices; §20 report). **`lib_py/
  yardage.py`** — category multinomial + empirical exact-yard PMF + full
  mixture-sampler holdout (NLL vs global-PMF, PIT coverage, mean/var, tails).
- **Recurring finding:** M04/M13/M11 sit at the marginal rate because the
  signal is post-snap (matchup) — exactly what the spec expects; these
  resolvers supply the calibrated baseline, Phase D supplies discrimination.
  M01/M08/M09/M20 clearly beat marginal on legitimate context.
- **Portability note:** several models chose HGB. The TS runtime can't load a
  joblib pickle — Phase D/E must export chosen HGB models to a portable form
  (compact JSON trees, or fall back to the logistic where the gap is small).

**Phase C complete (2026-09-08).** Empirical usage-role share priors
(`analysis/lib_py/roles.py` + `08_target_roles.py`, `13_carry_roles.py`),
96 team-seasons, ratings never used (§15 usage≠ability).

- **M07 target roles** (51,102 targets): overall shrunk shares ROLE_1..4 +
  ROLE_5_PLUS = 0.236 / 0.175 / 0.133 / 0.105 / 0.350. DEEP throws concentrate
  hard on ROLE_1 (0.355); short/checkdown spread to the tail.
- **M12 carry roles** (39,152 carries): ROLE_1..3 + OTHER = 0.547 / 0.241 /
  0.092 / 0.120. Short-yardage (≤2) pulls ROLE_1 down to 0.482 (goal-line
  back vultures); late-lead spreads carries to ROLE_3.
- Artifacts: `artifacts/distributions/{target,carry}_role_shares.parquet`
  (tidy: dimension × level × role → league/mean/shrunk-mean/sd/p10/p90 share).
  The engine ranks current players into roles from the depth-chart system,
  then draws which role gets the ball from these shares (+ a per-team spread
  draw from sd/p10/p90). `artifacts/models/m07.report.md`, `m12.report.md`.

**Phase D V1 complete (2026-09-08).** `analysis/22_rating_calibration.py`
(+ `lib_py/residuals.py`).

- **Step 1 (§13.2/§13.3) — historical residual variance.** Per-unit mean of
  (actual − Phase-B-expected), empirical-Bayes shrunk by opportunity count.
  p10↔p90 shrunk spreads (`artifacts/validation/residual_variance_targets.json`):
  QB adj completion **±5.2 pp** (65 QBs), defense adj completion 3.3 pp, QB adj
  INT 1.5 pp, receiver adj YAC **1.34 yd/rec** (154), rusher adj **0.78 yd/carry**
  (105), defense rush 0.46 yd, kicker adj make 7.7 pp (42), offense sack 2.1 pp,
  defense sack 1.3 pp. These match known cpoe / YAC-OE / rush-EPA ranges.
- **Step 2 (§13.4) — coefficient set.** 11 attribute families
  (`artifacts/ratings/rating_effect_coefficients.json`), `beta_per_z` per
  family split by weight so a synthetic 90th-percentile player moves the
  outcome by ~half the historical p10↔p90 span for that matchup side.
  Sign-constrained per §23.
- **Step 3 (§13.5) — synthetic percentile sensitivity.** All 11 families
  monotonic; no ≥3-attr family dominated by one attribute; elite-vs-average
  spreads plausible (e.g. runner ±0.78 yd, qb_accuracy ±0.23 logit).

**Phase E V1 complete (2026-09-09).** `analysis/engine/` (game loop in §4
chronology, consuming the joblib resolvers + empirical PMF parquets) +
`23_full_sim_validation.py`. Rating modifiers = 0 (§22 baseline check).

- **14/16 league metrics within 10%** of the empirical 2023–25 baseline
  (100 sim games): dropback rate, completion % (.628 v .647), YPA (7.07 v
  7.06), air yd/att, INT rate, sack rate, YPC (4.43 v 4.28), explosive
  rush/pass, FG %, plays/team-game (65.6 v 62.0), drives/team-game (10.6 v
  10.7), pass/rush att.
- **Iteration 2 (2026-09-09):** the −19.5% points miss was a **clock bug** —
  M24's elapsed model is trained on *same-drive* snap gaps (~35 s incl.
  huddle) and the engine applied that to drive-*ending* plays too
  (~250 s/game overrun → too few plays/drives). Fix: drive-ending plays
  elapse ~65% of the sampled gap. Also fixed: air-yd cap near the goal line
  (uncapped deep balls from the 8 inflated INTs), the sack fumble check
  passing `qb_hit=0` (M15's `qb_hit=0` main effect drove P(fumble) to ~0.5
  for sacks), TD counts as a first down, pick-6 / scoop-6 added.
  **points now −10.7%** (20.2 v 22.6).
- **Residual misses:** points −10.7% and points_sd −13.9%. Initially blamed on
  the penalty module + RZ finishing; both turned out not to be the driver
  (penalties are ~net-neutral on points; RZ TD rate matches at 0.556 v 0.560
  once measured consistently). See the "diffuse points gap" note below the §23
  entry. points_sd is low because the average-rating engine runs two identical
  teams (scores regress to the mean); variance widens with rating modifiers on
  — the §23 check.
- Engine is **Python** (loads joblib directly). Per-play `predict_proba` is
  cached on a bucketed context key → ~2.5 s/game.
- V1 gaps: no penalties (V1.5); `qb_hit`/`pass_location` from marginals
  (Models 06/08 not wired); kickoff/XP/sack-yd hard-coded (Models 22/23 not
  fitted); running-clock only; no per-player attribution (so §24 stat-integrity
  tests are deferred to the shippable engine).

**Phase E V1 §23 rating-layer validation complete (2026-09-09).**
`analysis/24_rating_layer_validation.py`; artifacts
`artifacts/validation/rating_layer_validation.json`,
`artifacts/models/m24b_rating_layer_validation.report.md`. Rosters loaded from
`data/players.local.json`, depth charts ranked by `overall` (roles only, §3/§15),
per-play lineups → attribute z-scores → Phase D coefficients as
`baseline_logit + Σβᵢ·attr_z` (`engine/roster.py`, `engine/ratings.py`,
`engine/sim.py`).

- **§12 centering bug found + fixed.** `attribute_reference_stats.json` means are
  over the whole 1,024-player pool, but the engine only fields *starters* (above
  that mean) → every matchup carried a non-zero net shift and league scoring
  drifted. Fix: each family subtracts its league-mean modifier over the on-field
  slot (`engine/ratings._offsets()`, computed once from the 32 depth charts), so
  an average real matchup → ≈0 shift. Paired invariant tests are unaffected (the
  offset is common to both cells and cancels).
- **Invariants (n=35/cell, paired CRN):** the analytic `designed_magnitude` is
  the trustworthy check — **all 11 families land at 0.99–1.0× the historical
  p10↔p90 anchor** (logit and yard scales in common units), Phase D calibration
  confirmed sound. The Monte-Carlo directions are 5/7 with only qb_accuracy
  clearing z≥2 (Δ +0.054, MCratio 1.02); the yardage channels (runner,
  run-defense) have such large per-game YPC variance that even n=35 paired
  can't resolve them — `runner` flip-flops sign run-to-run (noise, not a bug).
- **Larger §23 run (2026-09-09): the pinned picture is softer than the n=32
  read.** League (120 pairs, modifiers on): completion +2.5%, YPA +2.0%, YPC
  +4.1%, sack +4.4% (the n=32 "+14.5%" was sample noise). Favourite-by-summed-
  `overall` win rate **55%**; by net-modelled-channel-edge **62%** (below the
  NFL point-spread favourite's ~66–70%). **Paired ON vs OFF (100 pairs): the
  centred rating layer costs ~1.2 pts/team-game and score-margin sd *shrinks*
  (11.29 v 11.99)** — §12 predicts ≈0 and a widen. Best-vs-worst roster still
  → favourite 73% both directions.
- **This is the same "correct per-play, compounds wrong through the drive
  model" pattern as the §22 points gap** — the analytic magnitudes are exactly
  1.0×, so it's not a centering or sign bug; the shifts just don't aggregate to
  the right league-level effect. It's a **§13.6 joint-calibration** item (tune
  βᵢ against the engine's *emergent* points/wins, not just per-play residual
  spreads). Not blocking A1/season-sim; do it before rating-layer magnitudes
  surface in franchise-mode UX.

**Wider residual window (2018–2025) ADOPTED (2026-09-09).** The user supplied
2018–2022 pbp (`data/*.parquet`, git-ignored; same 372-col schema, all
Next-Gen fields present). `22_rating_calibration.py` now runs step 1 on the
8-season window; `--compare-wide` keeps the 3-vs-8 diff tool and writes
`residual_variance_targets_wide.json`. Two changes: `step1_residuals(seasons=…)`
is parameterised, and the four **team anchors now use team-SEASON as the unit**
(a franchise's pass D in 2018 ≠ 2025) — a better estimate on its own, and it
lets the wide window add units (32 team codes → 256 team-seasons), not just
plays.
- **Anchor spreads (`residual_variance_targets.json`, re-derived):** player
  anchors gain data (QBs 65→97, receivers 154→345, rushers 105→211) and the
  thin tails firm up — `m09_qb_completion` +8.4%, `m14_rusher_yards` **+22%**
  (0.779→0.951), and the *defensive* team anchors, which were the worst-counted
  at n=32, move most: `m09_def_completion` +20%, `m04_defense_sack` **+31%**,
  `m04_offense_sack` +14%. Era drift is negligible (completion flat 0.636–0.655
  across 2018–25; 2023–25 M09 per-season bias on 2018–22 ≤1pp; season-de-meaning
  the rush residual leaves the spread at 0.951→0.954), so the 3-season anchors
  were under-powered, not era-biased. **1999–2017 not needed** — no Next-Gen
  pre-2016, huge scheme drift.
- **βᵢ (`rating_effect_coefficients.json`, re-derived):** family p10↔p90 effects
  grow in step: qb_accuracy +8%, receiver/coverage +20%, protection +14%,
  pass_rush +31%, runner +22%; the well-sampled ones barely move
  (yac ±2%, kicking 0%, ball_security/run_D −3%). No invariant violations
  (monotone, no single-attr dominance). `test/fixtures/rating_cases.json`
  regenerated to match; full TS suite + typecheck green.
- **§22 re-run (200 games):** unchanged — it's the rating-layer-OFF baseline
  check, so re-deriving βᵢ can't touch it. Still 15/20 within 10%, points
  −11.9% (the diffuse drive-aggregation gap, unrelated).
- **§23 re-run (40/cell, 120 league, 100 impact):** the paired ON-vs-OFF
  **points cost halved, −1.22 → −0.67 pts/team-game** (closer to §12's ≈0),
  and INT-rate drift shrank. Still open: margin sd *narrows* under the layer
  (11.85 on vs 13.13 off) where §12 predicts a widen, and the per-channel
  invariant sims (coverage, pass_rush, runner) don't resolve the right
  direction at n=40 — `designed_magnitude_ratio` is 0.99–1.0× for all 7, so
  the per-play magnitude is right; the emergent sim signal and the sample
  size aren't. Still a **§13.6 joint-calibration** item (tune βᵢ against
  emergent points/wins/margin, and bump the invariant sim count); not
  blocking A1.

**§13.6 joint-calibration harness — and the §23 hash-seed bug (2026-09-09).**
`analysis/26_joint_calibration.py` measures the *simulation-level* targets the
per-play §13.2 anchors don't constrain (points neutrality, score-margin
variance) and carries the loss ingredients to tune βᵢ if a real bias shows.
- **The committed "margin narrows / costs 1.2 pts" §23 reads were an unlucky
  hash draw.** `24_…validation.py` `league()` seeded games from Python's string
  `hash()` (randomised per process); through a cache it warms before
  `layer_impact()`, the paired ON/OFF numbers drifted run-to-run — Δpoints
  −0.67 / −0.94 / −0.96, margin "narrows" 11.85÷13.13 in one draw and "widens"
  13.9÷12.5 in another. **Fixed:** `zlib.crc32` game seed; the full script is
  now byte-reproducible (also run it and `26` with `PYTHONHASHSEED=0`).
- **Clean picture (wide βᵢ, deterministic):** score-margin sd **widens** under
  the layer (12.4 vs 11.3 at n=100/§23; 12.3 vs 11.5 at n=320/`26`) — the §12
  direction. Points delta converges to **≈ −0.8 ± 0.4 pts/team-game** (z≈1.9,
  ~−4%): small, borderline, and **diffuse** — `diagnose()` masks each channel
  and none carries it; `curvature_probe()` shows the per-play logit-Jensen gap
  is ≤0.2pp, so it is a drive-level aggregation effect (same family as the §22
  gap), not a per-play miss.
- **No coefficient change.** At z≈1.9 with no identifiable lever, tuning βᵢ
  against −0.8 pts would fit noise; the per-play magnitudes are exactly right
  (designed 1.0×) and the margin behaviour is now correct. `26` writes
  `artifacts/validation/joint_calibration_probe.json`. Revisit if A1 season
  sims surface a compounding wins/points bias. The material scoring gap stays
  the **§22 −12%** (rating-layer *off* — drive model, out of §13.6 scope).

**Headless season loop (A1 regression guard, 2026-09-09).** `src/engine/season.ts`
— `simulateSeason(seed, opts?)` plays a balanced 17-round circle-method round
robin through `simulateGame` (rating layer ON) and rolls it into a standings
table (W-L-T, PF/PA, point diff, winPct, sorted with point-diff tiebreak).
`roundRobinSchedule()` is the schedule generator; `SeasonOptions.schedule`
takes an explicit `[home, away]` list so the **real NFL division/conference
schedule + playoffs (A1 proper) plug in without touching the loop** — deferred
to pair with the franchise UI, per the owner. `test/engine-season.test.ts`
(gated on the generated pool): 272 games / 17 per team, ΣW=ΣL, ties paired,
leaguewide PF=PA, deterministic in the seed, ~19 pts/team-game, and
Pearson(winPct, summed-roster-overall) ≈ 0.2–0.5 across seeds (better rosters
win more). ~11 s/season, so the full-season assertions run once at module
scope and determinism uses a 3-round mini-season.

**Penalty module (§25 V1.5) — models fitted (2026-09-09).**
`analysis/25_penalties.py` (M25a pre-snap dead-ball hazard, M25b live-ball
hazard by play family — both logistic, ~marginal rate, well-calibrated;
locked-test log loss 0.141 / 0.193) and `analysis/25c_penalty_enforcement.py`
(M25c — 40+ raw `penalty_type` strings → 9 engine buckets with per-bucket
off/def share, yardage, auto-first-down rate; DPI spot-foul yardage PMF by
field-position band). All use the RAW play stream (a bespoke mask that keeps
`no_play` rows — penalties negate the play they occur on, so `load_clean`'s
`admin_exclusion_mask` would drop the target population). Full plan in
[`penalty_module_plan.md`](penalty_module_plan.md).

**Wired into `engine/sim.py` (2026-09-09).** Pre-snap M25a rolls before the
play call (capped 2/snap, replay down); live-ball M25b rolls after the physical
outcome with deterministic accept/decline (the non-penalised side takes the
better outcome), an accepted foul nullifies the play via a stat
snapshot/restore, DPI is enforced to the spot capped at the 1, `p_auto_first`
overrides the down logic, punt fouls are marked off from the new spot. §22
validation gains penalties/, penalty-yд/ and DPI-per-team-game targets.

- **Finding — penalty volume vs the scoring effect are in tension, so
  `PENALTY_HAZARD_SCALE` is left at 1.0.** The raw hazard runs penalties
  ~15–20% light (the engine's scrimmage-snap population is smaller than the
  per-row training stream). Scaling up to hit the empirical 6.16/team-game
  hits that metric exactly (DPI 0.52 v 0.52) **but drops points/team-game from
  −10% to −16%** — the physical-outcome resolvers are fit penalty-FREE (§6.2)
  and this engine's drive model over-punishes offensive fouls, so more
  penalties = less scoring rather than reproducing the league mean.
  Reconciling the two needs gained-conditioned penalty hazards (V1.6). At scale
  1.0 the module is ~net-neutral on points and modeled directionally.
**Diffuse points gap (2026-09-09).** After the penalty module and a round of
scoring fixes (`XP_RATE` 0.940→0.958, kick/punt return TDs, `rz_td_rate` added
as a §22 metric), the engine sits at **16/20 within 10%**, points/team-game
still **−9.4%** (20.4 v 22.6). It is *not* one cause:
- RZ TD rate **matches** (0.556 v 0.560) — the earlier "~54 v 57" was a noisy
  n=24 read against an inconsistent empirical method; RZ-bucket splitting in
  the exact-yard PMFs is **not** needed.
- Penalties are ~net-neutral on points at scale 1.0.
- The engine runs **more** plays/team-game (67 v 62) but scores ~1.9/drive vs
  ~2.1, and punts more (0.38 v 0.35/drive) while reaching the RZ less
  (0.30 v 0.36/drive).
- **Diagnosis (2026-09-09):** 3rd-down conversion *by distance bucket* matches
  (0.39 v 0.395 — the earlier "0.33" was `third_conv/third_att`, which
  undercounts penalty-driven conversions); M01 4th-down calls are reasonable
  (66% go on 4th-and-3 from the opp 40, 77–90% FG inside the 35).
- **Pass depth investigated + calibrated (2026-09-09).** Air-yд *bucket shares*
  match empirically (M05 is fine), but the completion RATE was wrong by depth:
  M09 regresses toward the pass mean → under-completes behind-LOS/checkdowns by
  ~7pp, over-completes intermediate/deep by ~3pp; and `qb_hit` was a flat 0.135
  vs the empirical 0.065 / 0.084 / 0.113 / 0.132 by depth (quick releases get
  hit less). Fixed with `QB_HIT_BY_DEPTH` + a point-of-use `M09_COMPLETE_CALIB`
  per depth. Completion, YPA, air-yд and explosive-pass now all within ~6%.
  **This *raised* the points miss −9.6% → −11%** — the old deep-ball
  over-completion was inflating explosives that masked ~1.7 pts of a scoring
  deficit elsewhere. So pass depth is a real fidelity fix but **not** the
  points-gap lever.
- **Points gap (~−11%) — deep diagnostic (2026-09-09), no single lever.**
  What *matches* empirically: down-and-distance distribution on 1st/2nd/3rd
  down; 3rd-down conversion by distance bucket; 1st/2nd-down run-gain shape
  (neg/stuff/solid/chunk/explosive); 1st/2nd-down dropback outcome shape
  (engine slightly hot post-calib); RZ-trip rate (36.5% v 36.4%); RZ TD rate.
  What's *off*: **first downs/drive 1.58 v 1.75** while **plays/drive 6.27 v
  5.69** — the engine grinds (more plays) but moves the chains less, and
  **drives that never cross midfield are 37% v 18%**. The gap is emergent from
  compounding ~2–7% misses: plays/team-game +7% (clock ~2 s/play fast),
  penalties −20% (documented tradeoff), and **no "end of half / game" drive
  outcome** — empirically 7.3% of drives (0.8/team-game) just expire; the
  engine forces every drive to a real result and its half/game clock
  transitions are ad hoc.
- **Fixes tried (2026-09-09), none closed it:** a late-game kneel-out model
  (`_can_kneel_out` / `_kneel_out` — leading team near a half boundary burns
  the clock; kept, it's correct football and will matter once the rating layer
  produces blowouts, but in the average-rating engine it fires <0.3
  drives/team-game); and raising the drive-end clock multiplier 0.65→0.78
  (plays +7.6%→+5.4% but points −11.5%→−12.2% — **fewer plays just means fewer
  scoring chances**; reverted). Every lever trades against another metric: with
  correct yardage / downs / conversions the engine's *points-per-play* is ~10%
  low, so nothing short of raising points-per-play helps. Treating −11% as the
  V1 ceiling for a strictly-marginal-calibrated average-rating engine; a real
  fix needs drive-level EPA / points-per-drive modelling — out of V1 scope.
  2-pt tries are EV-neutral.
- **SUPERSEDED IN PART (V1.6 diagnostic, see
  [`v16_points_gap_plan.md`](v16_points_gap_plan.md)).** Two of the numbers above
  are wrong or unreliable: **"drives that never cross midfield 37% v 18%" — the
  empirical figure is 42.76%**, so the engine is *better* than the baseline, not
  2× worse; and empirical plays/drive is 6.75 (all plays) / 5.80 (run+pass), not
  5.69, so the "engine grinds" reading is a definition mismatch. Separately, a
  drive-level *momentum* layer is ruled out: measured intra-drive residual
  correlation is ρ ≈ 0 (lag-1 +0.03), so real plays are conditionally
  independent given state and the engine's sampling assumption is sound. The
  live hypothesis is now that the engine **under-produces opponent-territory
  drive starts** — 9.7% of real drives start at the opponent 49 or better and
  carry ~16.5% of all offensive points, and nothing in §22 measures drive start
  field position.
- **V1.6 step-4 (2026-09-09): confirmed, and two punt bugs fixed.** New tooling:
  `analysis/29_drive_baseline.py` (empirical drive table), `lib_py/drives.py`
  (one shared summariser used by both sides), and per-drive metrics in
  `23_full_sim_validation.py`; `engine/sim.py` keeps a `drives_log` (mirrored in
  `src/engine/sim.ts`). Bugs in `_fourth_down`'s punt path: a touchback did
  `_flip_field(1 - 20)` → the receiving team started at the *opponent's* 1
  (fixed → own 20); and a punt return *added* the return yards to `yardline_100`,
  moving the returner **backward** (fixed → `100 - landing - ret`). Result:
  drive start_yl mean 71.9→71.1 (emp 70.1); "opp 0–9" starts 2.5%→0.4% (emp
  0.5%); "own 90–99" 14.5%→10.3% (emp 8.2%); points/drive −6.8%→−4.2%;
  points/team-game −13.1%→−11.8%. `never crossed midfield` 43.8% v 42.8%.
- **Residual −11.8% ≈ −4% drive conversion + −3% fewer drives (clock hot) +
  ~1pp return TDs.** The −4% conversion concentrates in drives starting ≥ own 30
  (69% of drives): FD/drive 1.70 v 1.91.
- **Long-field-drive probe (2026-09-10) → it's the PENALTY-VOLUME gap, not
  per-play football.** Added an opt-in per-scrimmage-play trace
  (`Game.play_trace`). On drives starting ≥ own 30, the engine matches empirical
  on: down/distance state mix (±0.6pp), dropback rate by FP, designed-run yards
  by `gl`/`opp`/`own` bucket (−0.15 yд), first-down conversion by (down,
  distance) (±2.5pp), and turnover rate per play (±0.4pp). But empirical
  long-field drives get 1.913 FD/drive = **1.742 rush+pass + 0.171 PENALTY**;
  the engine's 1.70 ≈ the rush+pass-only figure. **The whole FD/drive gap is the
  ~0.17 defensive-penalty first downs/drive the engine doesn't produce** (it
  runs penalties at −25% volume). Fixed two stat-counting mismatches:
  `auto_first_pen` now also increments `first_down`; a dead-ball foul now counts
  a play in `_dplays` (matches nflverse's no-play row) — both mirrored to TS.
  Momentum stays ruled out (ρ≈0).
- **`PENALTY_HAZARD_SCALE` sweep (2026-09-10) — NOT the points lever.** Swept via
  `NFLSIM_PEN_SCALE` (dev override, defaults 1.0), field position fixed. Scale
  1.30 hits the empirical penalty count exactly (6.17 v 6.16) and the
  defensive-penalty first downs materialize (long-field FD/drive 1.79 → 1.86,
  ppd 1.846 → 1.866) — **but points/team-game does not improve** (−12.4% →
  −12.9%): the offensive fouls that scale up alongside cancel the drive-
  extending defensive fouls. Above 1.3, points and penalty *yards* both run
  away. The old "scaling → −16% points" finding **still holds** post-punt-fix.
  Left at 1.0.
- **Revised: the residual points ≈ red-zone TD conversion + clock.**
  points/team-game −12.4% ≈ ppd −5% × drives/tg −3.4%.
- **Red-zone probe (2026-09-10) → it's the PASSING game.** M13/M14 rushing at
  the goal line is correct (fed the resolver real contexts: P(rush TD) within
  1–2pp at every band — yl 1–2 .54 v .53, yl 3–4 .27 v .30, yl 5–10 .11 v .13).
  But TD rate **on a completed pass** runs far low: yl 3–4 **0.56 v 0.86**, yl
  5–9 **0.32 v 0.60**. The `ay = min(ay, yardline_100 + 3)` cap forces every RZ
  throw SHORT — depth mix inside the 10 is **DEEP 0.00 v 0.07 emp**, SHORT 0.85
  v 0.77 — so the engine throws shorter/easier passes (comp% 0.575 v 0.485) but
  a 1–2 air-yard completion from the 3 stops short of the goal line where a real
  goal-line throw goes *into the end zone*.
- **RZ air-yards fix (2026-09-10, partial).** The `air_yards` table now splits
  the RZ into `gl1`(≤2)/`gl2`(3–4)/`gl3`(5–7)/`gl4`(8–12)/`rz`(13–20) — the old
  pooled `opp_rz` bucket was a flat 0–9 SHORT draw, but empirically RZ air-yards
  spike at the exact yardline (from the 3 you throw it ~3). `sample_air_yards`
  (both engines) walks a widening fallback chain. Effect (n=200–250):
  `pass_comp TD/pl` yl 3–4 0.56→0.63; points/drive −4.2%→~−3.5%;
  `never_crossed_mid` now exact; drive outcome mix all within ~1.7pp.
  Tradeoff (`explosive_pass_rate` +9→+10%) resolved once the clock fix landed
  (back to +5%). **Not closed:** yl 5–20 pass-TD still ~−20pp — a diffuse
  M05/M09/M10 RZ interaction, deferred.
- **Exotic return TDs at IRL rates (2026-09-10).** Empirical `opp_touchdown`
  drives = pick-6 + strip-sack scoop + **punt-return TDs** (nflverse labels the
  punting team's drive "Opp touchdown") + run-fumble returns. The engine
  already had the right per-event rates; the bug was a punt-return-TD drive
  being labeled `punt`. Relabeled → `opp_touchdown` 0.72% → 1.06% (emp 1.11%).
  Blocked-kick / muffed-punt return TDs are ~0 in 2023–25 — not modelled.
- **End-of-half clock management (2026-09-10; play-by-play prerequisite).**
  New `Game.clock_stopped` running-clock state (reset on possession change,
  incompletion, OOB; running after an in-bounds gain). 2-minute drill
  (`_hurry_up`): timeout after a fresh set of downs, then spike, then the kick
  unit on `_end_half_fg` (in FG range as time expires) via a shared `_kick_fg`.
  Dropped the OT phantom drive. `end_of_half` 8.8% → 7.9% (emp 6.85%), spikes
  0.31/tg (emp ~0.3), **points/team-game −2.6% → −2.0%**, §22 16/20.
- **RZ passing recalibration (2026-09-10) — `rz_yac` table.** M10 regresses
  goal-line YAC toward the league mean and misses the reach/dive: a completion
  caught at the opp 3 scored ~25% in the engine vs ~48% empirically. Added
  `11_yac.write_rz_yac` → `artifacts/distributions/rz_yac.parquet` → portable
  JSON: the empirical YAC PMF for a RZ completion caught *short* of the goal,
  keyed by catch position (`catch_yl` = yardline_100 − air_yards, bands
  1/2/3/4-5/6-8/9-12/13-18/19-25). `sample_rz_yac` in both engines; used when
  `yardline_100 ≤ 20` and the ball is caught short. `pass_comp TD/pl` yl 3–4
  0.63 → 0.77 (emp 0.86), yl 5–9 0.40 → 0.50 (emp 0.60). **points/team-game
  −4.9% → −2.6%**, §22 16/20. Residual ~10 pp short at yl 5–20 = the engine's
  RZ completions still skew to shorter throws (M05 depth mix), small.
- **Return-TD rate fix (2026-09-10).** `PICK_SIX_RATE` / `SCOOP_SIX_RATE` were
  ~5× too low (0.018 / 0.012 vs empirical 0.088 / 0.064 — 111/1254 INTs, 55/863
  lost fumbles returned for TDs). Fixed → `opp_touchdown` drive share 0.17% →
  0.65% (emp 1.11%), **points/team-game −6.2% → −4.9%**. drive-table
  `points_per_drive` reads *worse* (−2.5% → −4.2%) because those drives now
  score −7 for the offense — but the +7 shows up in actual team points.
- **M24 clock fix (2026-09-10) — the big one. points/team-game −11.8% → −6.2%.**
  The "engine runs +7% plays" belief was a §22 definition mismatch (5th):
  `plays_per_team_game` compared the engine's all-plays counter to a
  scrimmage-only empirical filter. Like-for-like, the engine was *low* (65.8 v
  68.1) — M24 snap gaps run ~1 s/play long, so drives ate ~8 s more wall clock
  and ~0.5 fewer fit per team-game. Fix: `CLOCK_SCALE = 0.958` on
  `sample_runoff` (both engines; swept 0.955–0.968, 0.955–0.958 lands plays and
  drives on empirical with the best points). Result (n=250): drives/team-game
  −3.3% → +1.2%, points/drive −3.5% → −2.5%, `rz_td_rate` −7.7% → −2.3%,
  **§22 16/20 within 10%**. Remaining fails all expected: `points_sd` (rating
  layer OFF) + 3 deliberate penalty-volume metrics. Also fixed the §22
  `plays_per_team_game` empirical filter to be like-for-like (62.0 → 67.8).
  TS parity: N 120 → 220, `int_rate_per_att` own 0.18 band (rare-event, sfc32
  vs PCG64). Residual −6.2% is now `end_of_half` (8.8 v 6.85%) + the diffuse
  RZ passing + return-TD rate. Full plan:
  [`v16_points_gap_plan.md`](v16_points_gap_plan.md)

**Portable HGB export done + wired into the engine (2026-09-09).**
`analysis/27_export_portable.py` + `lib_py/hgb_portable.py`. The 7 HGB
resolvers (M01/M02/M03/M05/M09/M10/M14) flatten to
`artifacts/models/portable/<mid>.json` — baseline + per-class regression-tree
forests, categorical splits resolved to string sets, sklearn 1.9's internal
`[categoricals][numerics]` feature reorder captured. `predict_proba_portable`
(pure Python, no sklearn) reproduces `sklearn.predict_proba` to **< 1e-6** on
real 2025 rows for all 7 (machine-epsilon). ~3.8 MB, ~1900 trees / ~119k nodes.
- **All 16 classifier resolvers are portable and the engine loads only those.**
  The 6 spline+logistic ones (M04/M08/M11/M13/M15/M20/M21/M25a/M25b —
  `linear-portable-1`) collapse each numeric feature's spline→coef pathway to
  an **exact per-segment cubic** (the contribution IS a piecewise cubic between
  the spline's knots) + one-hot weight rows — 2–9 KB each, machine-epsilon vs
  sklearn. `engine/loaders` has **no joblib / sklearn / pandas import** now.
- §22 unchanged (16/20 within 10%, core metrics identical) and the engine runs
  **~25× faster — 0.35 s/game vs ~10** (200-game §22 in 70 s). The pure-Python
  tree walk / cubic eval has none of sklearn's per-call `check_array` /
  DataFrame overhead.
- **Fixed a latent bug in passing:** M01 trained `goal_to_go`/`qtr`/
  `temp_missing` as int8 categories; the old `loaders._row` stringified every
  cat col, so `'0'` ≠ `int8(0)` → NaN → the live engine ignored those three
  M01 features. The portable eval string-normalises, so M01 now uses them.
- **`src/engine/hgb-portable.ts` + `linear-portable.ts`** — TS ports of both
  evaluators, verified in `test/portable-resolvers.test.ts` against
  Python-computed fixtures. These are the spec the shippable runtime consumes.
- The 16 `*.joblib` files stay on disk as the fitting artifact +
  `27_export_portable.py`'s source; nothing at runtime reads them.
- **Empirical PMF tables portable too (`28_export_distributions.py`).** The
  seven parquet lookups the engine sampled from (air-yд, m10/m11/m14
  exact-yardage, clock runoff, punt distance/return, penalty enforcement + DPI)
  export to `artifacts/distributions/portable/*.json` (123 KB total) as
  pre-cumsummed `{v[], cum[]}` leaves — sampling is one `searchsorted`.
  **`engine/loaders.py` now imports only `numpy` + `json`** (no polars / pandas
  / joblib / sklearn); §22 unchanged. The runtime is fully portable — every
  input is JSON.

**TS engine ported (2026-09-09).** `src/engine/` — a line-for-line port of
`analysis/engine/`:
- `hgb-portable.ts` / `linear-portable.ts` — the two resolver evaluators
  (machine-epsilon vs sklearn on fixtures).
- `roster.ts` — pool → depth charts (by `overall`) → offense/defense/kicker
  lineup slots.
- `ratings.ts` — `familyModifier` (Σβ·z, ±3 clip), §12 `offsets()` over all 32
  depth charts, the six resolver shift functions (matches Python to 8–10 dp).
- `rng.ts` — seeded PRNG (sfc32); `random()` / `choice(items, probs)` /
  `normal(loc, scale)`. Not a numpy PCG64 bit-match — statistical equivalence.
- `loaders.ts` — `predictProba` / `sampleClass` + the PMF samplers (replay
  Python's exact draws bit-for-bit given the same `r`); no bucket-cache (the TS
  eval is cheap and un-cached is strictly more accurate).
- `sim.ts` — the ~650-line `Game` loop (§4 chronology, clock, scoring,
  penalties, kneel-out, rating shifts, OT).
- `test/engine-parity.test.ts` — 120 TS games; every core §22 metric within
  12% of the empirical baseline and **points/team-game 20.2 ≈ the Python
  engine's ~20** (same known ~−11% gap). Runs at ~37 ms/game (vs Python's
  ~300). 120/120 tests pass.

**Still deferred:** §13.6 joint calibration loss (Phase D iteration, needs the
engine loop); a larger §23 league sample; the diffuse points gap above; the TS
franchise/game layer on top of `src/engine/`; switching the Python engine to
the portable models (fixes the M01 dtype bug, drops joblib) — the TS engine
already runs on them.

**The engine spec's full arc (A→E) now has a working V1 end to end, with the
rating layer wired and §23-validated.**

### A1 — real NFL schedule, standings, playoffs (2026-09-10)

`src/engine/{nfl-structure,schedule,standings,playoffs}.ts` +
`simulateNflSeason` in `season.ts`. Headless; the franchise UI wires on top
later. Round-robin `simulateSeason` stays as the pool-independent regression
guard.

- **Schedule** — the current (2021–) 17-game formula, `nflSchedule({ year,
  priorRank })`. Same-place games use prior-year division finish rank (defaults
  to 4 / roster order when there's no history). Matchup construction is exact;
  the parity of the same-place home/away split is chosen so each team gets
  1 home + 1 away there (the naïve `(k+r)%2` gave two divisions both-home).
- **Rotation anchored to reality (2026-09-10 revision).** The intra-conference
  4-game block (3-year cycle) and both inter-conference pairings — the 4-game
  block and the 17th game (each a 4-year cycle) — are hard-coded from the NFL's
  published pairings for 2023–2026 (`INTRA_CONF_CYCLE`, `INTER_CONF_CYCLE`,
  `SEVENTEENTH_CYCLE`, keyed on `year % 3` / `year % 4`). AFC hosts the 17th
  game in odd years. So `year: 2026` reproduces the actual 2026 slate
  (division-block and 17th-game opponents verified against
  operations.nfl.com / Wikipedia) and later years roll the same cycles
  forward. Default year is now **2026**.
- **Week assignment** — an 18-week balanced edge-colouring with byes confined
  to weeks 5–14 (`BYE_WEEK_RANGE`); weeks 1–4 and 15–18 are full 16-game
  slates. **Decision:** backtracking, most-constrained game first, mandatory
  (non-bye) weeks packed ahead of the bye window, per-team forward checks
  (can't run out of games for the 8 mandatory weeks or overfill the 9 window
  weeks), seeded randomised restarts. Deterministic per season, ~50–150 ms
  typical (worst seen ~650 ms). Every team: 17 games, one bye in weeks 5–14,
  8–9 home, 6 division / 12 in-conf / 5 inter-conf, no opponent 3×. Bye
  spread per week is a little lumpy (2–8 teams) but inside the real range.
- **Calendar constants** — `TRADE_DEADLINE_WEEK = 9` (deadline is the day
  after Week 9), `BYE_WEEK_RANGE = [5, 14]`. Exported for the franchise layer;
  surfaced in the text report header.
- **Standings tiebreakers** — full chain: head-to-head (combined for
  divisions, sweep-only for wild cards), then division / common / conference
  records, strength of victory, strength of schedule, net points, then team
  code standing in for the coin toss. The obscure "combined ranking of points
  scored and allowed" steps are folded into net points — they'd change a
  result only in vanishingly rare cases. Division winners always seed 1–4
  above wild cards, even with a losing record. When a tiebreaker actually
  decided a team's placement, `StandingRow.tiebreaker` records it in plain
  English ("conference record over BAL, PIT") — `breakTie` returns
  `{ order, notes }` and the note goes to the team that finished ahead; the
  cross-division seeding note wins over a within-division one. Shown in the
  report under each affected row.
- **Playoffs** — 7 seeds/conf, #1 bye, 2v7/3v6/4v5, re-seed each round, higher
  seed hosts, Super Bowl neutral (better seed listed home). A playoff game
  can't tie: a drawn sim is replayed with a bumped seed up to 24× and, failing
  that, awarded to the higher seed (`decidedBySeed`). Per-game seed offsets are
  fixed (`CONF_BASE` + round offset), so the round-by-round stepper
  (`startPlayoffs` → `playPlayoffRound` → `finishPlayoffs`) and the one-shot
  `simulatePlayoffs` — now defined as `finishPlayoffs(startPlayoffs(…))` —
  produce byte-identical brackets. `games` are grouped by round (all Wild Card,
  then Divisional, …), Super Bowl last.
- **Clinch / elimination tracker** (`clinch.ts`) — from games-so-far + the full
  schedule, tags each team `berth` / `division` / `bye` / `homefield` /
  `eliminated`. **Decision: conservative, bounds-only.** It reasons purely from
  each team's win floor (loses out) and ceiling (wins out) plus the pigeonhole
  on 7 spots, and it accounts for weak-division-winner displacement
  (`threats = record-catchers + 3` for a non-locked team). It never claims a
  clinch or elimination that remaining games or tiebreakers could overturn, so
  it can lag the NFL's official scenarios by ~a week and on rare completed
  seasons leaves a tiebreaker-decided team untagged — acceptable for a "never
  wrong" mid-season indicator. Surfaced by `formatStandingsThrough` /
  `npm run season -- --through W`.
- **Week-by-week loop** (`season.ts`) — `startSeason` → `playWeek` (pure step,
  returns advanced progress + that week's games) → `finishSeason` (plays out
  the rest + the playoffs). `progressStandings` / `progressClinches` /
  `remainingOpponents` read the partial state; `playoffPicture(p)` folds
  standings + clinches into a per-conference "if the season ended today"
  (7 seeds with clinch tags + tiebreaker notes) plus `inHunt` (games back from
  the #7 seed) and `eliminated`. `formatPlayoffPicture` /
  `npm run season -- --picture W`. `finishSeason(startSeason(seed,
  opts))` is byte-identical to `simulateNflSeason` (same schedule, same per-game
  seed offset = index in the 272-game slate), which is now defined as exactly
  that. This is the surface the interactive franchise UI drives.
- **Box scores** (`boxscore.ts`) — `boxScoreFor(progress, {home, away})`
  re-sims one scheduled game by its slate index (deterministic, reproduces what
  `playWeek` played) and returns a flat `BoxScore`: per-team yardage / downs /
  turnovers / red-zone / TOP plus the drive log. `fourthDown` reports
  `[conv, conv + fourth_att]` because the sim only counts `fourth_att` for
  *failed* fourth downs. `formatBoxScore` + `npm run season -- --box AWAY@HOME`.
- **Save / load** (`serde.ts`) — `SeasonProgress` / `PlayoffProgress` are plain
  JSON, so `serializeSeason` / `deserializeSeason` (and the playoff pair) are a
  version-tagged envelope + a shape check on load: rejects a stale
  `SAVE_VERSION`, the wrong kind, non-JSON, a non-272 schedule, or a
  results/`nextWeek` mismatch. `priorRankToObj` / `priorRankFromObj` bridge the
  one `Map` in the option bags.
- **`scheduleMatchups`** — the 272 `{ home, away }` pairs with no week
  assignment (no solver), for a "who plays whom" view.

### A1 add-on — coaching / coordinator layer (2026-09-10)

`src/engine/staff.ts` + `staff-shift.ts` + `staff-data.ts` (mirrored in
`analysis/engine/staff{,_shift}.py`). Fits spec §16: coaching is another
additive contributor to the same resolver-shift layer the player ratings use
(`ratings.ts`).

- **Model (hybrid, per the chosen approach)** — HC `{gameManagement, discipline,
  aggression}`, OC `{rating, scheme, passBias, tempo}`, DC `{rating, scheme,
  blitzBias}`. `Staff` per team; 32 authored on a compressed ~40–66 scale in
  `staff-data.ts` (real HC names, placeholder coordinators, schemes/biases
  loosely tracking real identity) — **v0, meant to be tuned / edited in
  franchise mode**, not a ranking.
- **Magnitude = subtle (the chosen dial).** Coefficients in `staff-shift.ts`
  sized so a best-vs-worst *authored* staff moves a game's margin ~1–2 pts and a
  contrived 95-vs-10 staff gap ~6–8 — individual games barely move, §22
  untouched. `leagueAverageStaff` (all 50s / zero biases) produces **exactly
  zero** from every shift function, so a staff-on game with neutral staffs is
  byte-identical to staff-off (verified TS + Python).
- **Wired levers (v0)** — HC discipline → penalty-hazard scale (avg of both
  HCs); HC aggression + game-management → M01 GO_FOR_IT logit; OC rating → M09
  COMPLETE + M14 rush; DC rating → opp M09 (−), M04 SACK (+), M14 rush (−); OC
  tempo → `advanceClock` runoff; DC blitzBias → M04 SACK (+) & M09 allowed (+).
- **Scheme fit** (`staff-fit.ts`, added 2026-09-10) — a unit's fit = fraction of
  starters whose `scheme_tags` overlap the coordinator's scheme, *centred* on
  the league-mean fit for that scheme (computed once over all 32 depth charts,
  the `ratings.ts` `offsets()` pattern), times a small coefficient → M09
  COMPLETE + M14 rush. `pro_style` (OFF) / `multiple` (DEF) are treated as
  scheme-agnostic and contribute **nothing** — which is also what keeps a
  neutral staff (those two schemes) an exact no-op. Verified: neutral-staff
  games stay byte-identical to staff-off with scheme fit wired (TS + Python).
- **Still deferred to v0.1** — OC passBias → M02 (needs new play-call shift
  plumbing), challenge/timeout modelling, and per-*player* (rather than
  per-unit) scheme fit.
- **Wiring** — `simulateGame(seed, home, away, { homeStaff, awayStaff })`;
  staff rides on the rating layer (no rosters ⇒ no staff). `simulateNflSeason`
  / `startSeason` / `simulateFranchise` default **staff ON** with the authored
  data (`staff: false` to disable); `SeasonProgress.useStaff` persists it.
  `npm run season -- --staff KC` prints a staff card; `--no-staff` disables.

## OQ-1 — Full player pool: source vs generate
**Status:** decided + implemented (2026-09-07) — **generate from public stats.**

Options were: (a) license/source a real ratings dataset, (b) generate
attribute values ourselves from public stats + heuristics, (c) hybrid.
Chose (b): licensing is not realistic for a hobby project, and copying a
commercial ratings database (Madden) into the repo is the IP concern the
README flags — fine to *use* privately, not to redistribute.

**Implemented:** `npm run generate:pool` (`src/data/generate-pool.ts` +
`src/model/`). Fetches an nflverse season roster + per-game snap counts
(openly licensed, factual), then:
- **tier** = snap share (when the player has one) blended with draft capital
  and years survived; rookies / deep bench fall back to draft capital + tenure
- **overall** = position prior (`POSITION_OVERALL_PRIOR`) + spread·tier +
  age adjustment (`AGING_CURVES`) + seeded noise
- **physical attrs** centred on `POSITION_PHYSICAL_BASE`, nudged by overall/age
- **skill attrs** tracked to overall with one strength + one weakness
- deterministic per `--seed`; ~1,900 players; every record passes the schema

Output is `data/players.local.json` (git-ignored — large + regenerable, not an
IP issue). The Madden CSV importer (`import:madden`) stays as an alternative
for anyone who already has such a file.

**Known gap (feeds OQ-2):** snap share saturates at 1.0, so the model can rank
starters vs backups but not good starters vs great ones. First calibration
step in Phase 1: add an efficiency/grade signal (EPA per play, or a public
grade) to separate the top tier. Overlaps with the rookie-`overall`
generation model (Phase 3).

**Current pool (2026-09-08):** `data/players.local.json` is a hand-reviewed
pass over the generated 2025 pool (revised in a spreadsheet, re-imported via
`pool:import-csv`). ~1,987 players. Treat it as the working pool; regenerating
overwrites it.

**Position taxonomy change (2026-09-08):** `LB` split into `ILB` + `OLB` to
match the reviewed data (most 3-4 rush OLBs are filed under `EDGE`, so `OLB`
is sparse). `POSITION_ATTRIBUTE_KEYS` was also widened per position to cover
every attribute the reviewed pool actually uses, so `strictAttributes` stays
meaningful. Enum is now 15 positions.

## OQ-2 — Attribute → `overall` weighting
**Status:** deferred to Phase 7 (polish)

v0 `overall` values in the sample are hand-picked, not computed. Needs a
per-position weighting function, benchmarked against something. Do not treat
any interim formula as final.

## OQ-3 — Scheme-fit modifiers
**Status:** unit-level done (2026-09-10); per-player still open.

The coaching layer (`decisions.md` → A1 add-on) defines the OC/DC scheme
vocabularies (6 each) and `OFF_SCHEME_TAGS` / `DEF_SCHEME_TAGS` mapping them to
the populated `scheme_tags`. `staff-fit.ts` wires the **unit-level** in-scheme /
out-of-scheme term: a unit's fit fraction minus the league-mean fit for that
scheme (`schemeFitBaseline()`, the `ratings.ts` `offsets()` pattern) × a small
coefficient. `pro_style` / `multiple` contribute nothing (scheme-agnostic),
which keeps a neutral staff an exact no-op.

**Still open:** the per-*player* multiplier — scaling an individual player's
rating-z contribution by their own tag match rather than the unit average. That
needs threading a per-player scale into `familyModifier` / `centered`.

## OQ-4 — Aging curves
**Status:** substantially addressed (2026-09-11)

`RETIREMENT_AGE` (`ui-source/src/sim/roster-template.ts`) is now cross-checked
against recent (2023-2025) positional aging-curve research and real recent
veteran retirements rather than being purely hand-set (WR nudged 33→34 per
that research showing later receiver decline in the modern rules era).
`retirementOutcomes` (`MockSimulationService.ts`) replaces the old flat
`injury_history.length * 0.04` penalty with `injuryAgeReduction`: a real
type/severity-weighted, diminishing-returns reduction to a player's effective
retirement-age norm, grounded in recent sports-medicine findings (concussion
history costs the most, per Kuechly/Luck-era precedent; knee/ACL-pattern
injuries cost a real but more moderate amount per RTP-rate literature;
soft-tissue injuries cost little except at high severity).

**Update (2026-09-11):** found, while implementing the above, that this was a
bigger gap than "hand-set constants" - `dev_age_threshold`/
`decline_age_threshold` were set on every player at creation but nothing in
the franchise loop ever *read* them, and `RetirementReview.tsx` only ever
displayed who'd retire without actually removing them from the roster.
Neither aging nor retirement execution existed as a mechanism at all. Added
both: `agingDelta` (`MockSimulationService.ts`) is the per-player
season-over-season `overall` drift (growth while developing, tapering as the
dev threshold nears; a small random walk in the prime window; accelerating
loss past the decline threshold - same v0-heuristic caveat as the engine's
own `AGING_CURVES` in `src/model/positions.ts`, a plausible shape rather than
one fit to real year-over-year rating deltas, since no reliable public
dataset of that exists for a heuristic 0-99 scale). `applySeasonAging`
(`seed.ts`) applies it to every active player, seeded per (season, player
id), at the real season-rollover transition. `commitRetirements`
(`store.ts`) actually retires the players `RetirementReview` showed, using
the identical seed/filter so the commit matches what the human GM was shown,
fired when leaving the `offseasonRetirement` stage. Still open: the
per-position development/decline magnitudes themselves are still a
reasoned-but-unfit curve shape, same as the engine's own OQ-4 gap.

## OQ-5 — Trade value model
**Status:** substantially addressed (2026-09-11), cap situation still open

`ui-source/src/sim/MockSimulationService.ts`: player value is now overall
*and* position-weighted (`POSITION_VALUE`, researched 2026 contract
reference points, not memorized); pick value now uses real per-round
averages from the Jimmy Johnson chart (fetched + parsed from drafttek.com,
not recalled) instead of a flat `(8-round)*6` — the real chart is sharply
convex (round 1 ≈ 2.8x round 2) where the old formula was nearly flat.
Accept-likelihood also factors in whether the deal fills/leaves a real
positional need (OQ-9). Still open: a team's actual cap situation isn't
part of the trade math itself (separate from the cap now being *enforced*
on new contracts — see OQ-9's note); the vote-safeguard threshold (`>= -3`)
is still an arbitrary constant, not derived from anything.

## OQ-6 — Free-agency demand model
**Status:** substantially addressed (2026-09-11)

`contractValueFor` is now position-weighted (same `POSITION_VALUE` table as
OQ-5). Which competing offer a free agent/coach actually accepts now uses
their own stated priorities (`playerPriorities`/`coachPriorities` — team
rating for "winning now", `positionalNeed` for "a starting role", the real
`computeSchemeFit` for "scheme fit" — see OQ-9), not just the highest dollar
figure. Team context (cap room) is now enforced on the *offering* side too.
Still open: "location"/"market size" priorities have no real signal in this
data model and are left neutral; age isn't yet a direct input to demand
beyond what's already baked into `overall`.

## OQ-7 — `severity` vocabulary for injuries
**Status:** open (low stakes, easy)

Schema accepts any string. The hand-reviewed pool uses
`minor | moderate | major | severe` in `injury_history`. Likely pin to that
set (plus `season_ending`?) once the aging model consumes it — until then the
free string is fine.

## OQ-9 — AI GM decision objective (draft / FA / trades / coach hiring)
**Status:** decided (user, 2026-09-10) — **implemented across free agency,
coach hiring, draft-pick selection, trade evaluation, and which competing
offer a free agent/coach actually accepts** (`ui-source/src/state/store.ts`:
`aiOfferForPlayer`/`aiOfferForCoach`/`bestAvailable`/`offerScore`, all need-
and/or scheme-fit-weighted; `MockSimulationService.evaluateTrade`'s AI
accept-likelihood similarly need-weighted — 2026-09-11). Along the way:
- Found and fixed a real sign bug in `evaluateTrade`'s original formula (the
  AI was *more* willing to accept a trade the worse it got for itself).
- Found the salary cap was never enforced anywhere (`team.cap.used` was
  never computed, and `cap.total` used a different unit than every contract
  field around it) — `aiOfferForPlayer`/`aiOfferForCoach` now check cap room
  before picking a team. Deliberately did **not** extend this to the human's
  own `signStandingFreeAgent` action that night — a silent no-op on a blocked
  sign is worse UX than no enforcement, and doing it properly needs a real
  error path back to `FreeAgencyBoard.tsx`, not just a guard clause. Left as
  a clearly-scoped follow-up rather than shipped half-done.
  **Closed (2026-09-11):** `checkStandingSign` (`store.ts`) is a pure,
  read-only cap-room gate `signStandingFreeAgent` now runs first; on
  rejection the action returns `{ ok: false, reason }` instead of silently
  no-opping, and `ContractNegotiation`/`FreeAgencyBoard.tsx` show the reason
  inline in the negotiation modal (verified live: an over-cap offer is
  blocked with the reason shown and the modal stays open; a fitting offer
  succeeds and closes it).
- Player/coach *value* itself (positional value, draft-pick trade value) was
  also ungrounded — see OQ-5/OQ-6, now substantially addressed too.

**Update (2026-09-11):** `generateDraftClass`'s prospect *composition* (which
positions get drafted in which round, and at what age) is now grounded in
real data too. The user supplied nine years (2018-2026) of
Pro-Football-Reference draft-listing PDFs directly (the earlier "not reliably
fetchable" note was specifically about live web-fetch access, which was
hitting a bot-detection wall — not about the data not existing); those PDFs
had no text layer (print-to-PDF rasterizations), so they were OCR'd
(Tesseract, with a word-bounding-box row-reconstruction pass — the naive
`image_to_string` extraction badly scrambled PFR's wide stat table into
column-major garbage on denser pages) and parsed into 1,961 individual picks.
See `ui-source/src/sim/draft-history.ts` for the resulting
`POSITION_BY_ROUND`/`AGE_BY_POSITION` tables, sourcing detail, and the
fractional-split methodology used for years where PFR's own table only gives
a broad OL/DL/LB/DB group instead of the specific position (each broad pick
is split across its specific members using the empirical ratio from years
that do give the specific code — documented per-split sample sizes, since
the ILB/OLB split in particular rests on a thin n=31). `generateDraftClass`
now draws each pick's position and age from these real distributions instead
of a flat, round-agnostic heuristic. retirement-age curves are addressed
above (OQ-4). Still an honest gap: prospect *grade*/overall distribution by
pick slot is still a synthetic decay curve, not fit to real draft-outcome
data — PFR's Approximate Value columns didn't OCR reliably enough (misaligned
digits, 0/O confusion) to trust for that purpose, so it was deliberately left
alone rather than shipped on shaky data.

Every AI-driven roster decision (draft-class evaluation and pick selection,
free-agency bidding, trade proposals/acceptance, coach hiring) must optimize
for **winning** — a team's actual competitiveness (needs by position, scheme
fit against the roster's existing scheme, cap-efficient value, positional
scarcity/replaceability, depth-chart construction) — **not** for maximizing
the sum/average of roster `overall`. A naive "always take the highest-overall
player available" AI is explicitly wrong: it ignores position need, drafts
3 QBs before a starting OL, overpays scheme-mismatched free agents, and
produces unrealistic, unwinnable-looking rosters. This applies to OQ-5
(trade value: a trade's value to an AI team is about the roster it produces,
not raw point totals) and OQ-6 (FA demand: which team a player picks from
competing offers factors in likely playing time / scheme fit / team
competitiveness, not just the highest number) equally — and to the
not-yet-modeled draft-class evaluation and coach-hiring logic. Any
`ui-source/src/sim/MockSimulationService.ts` replacement (or the UI's own
AI-GM logic once real-backed) should be evaluated against this before
shipping, not just "does the roster's average `overall` look plausible."

## OQ-10 — Home-field advantage

**Status: closed.** The engine gives the home team a measured advantage, fitted
to the league's own home win rate. `src/engine/home-field.ts`, mirrored in
`analysis/engine/home_field.py`.

### How the gap was found

Measuring what a rating gap is worth (`analysis/30_win_probability.ts`,
47,616 games) answered a question it wasn't asked. Fitting

    P(home win) = 1 / (1 + exp(-(A + B * gap)))

returned **A = -0.013** — 49.7% for an even matchup. And that residue was not
a small home-field edge: 1.0% of games end tied, a tie is not a home win, and
scoring ties against the home team moves an even matchup from 0.500 to about
0.495. The intercept *was* the tie rate. The engine gave the home team
nothing.

### How big it should be, and where it lives

`analysis/31_home_field.py` reads both off the same 2018-2025 play-by-play the
engine is calibrated against — 2,127 regular-season games:

- **54.02%** of games won by the home team (ties as half), by a mean margin of
  **+1.573**. Worth measuring rather than quoting: the historical figure is
  nearer 57%, and the answer for the era this engine models is not.
- And, by splitting each channel on `posteam_type`, *where* the advantage
  shows up. Every channel favours the home offense:

  | channel | home | away |
  |---|---|---|
  | completion rate | 0.60811 | 0.59647 |
  | sack rate per dropback | 0.06196 | 0.06473 |
  | interception rate per dropback | 0.01999 | 0.02056 |
  | field goals made | 0.85023 | 0.84177 |
  | yards per carry | 4.557 | 4.496 |
  | pre-snap fouls per play | 0.01857 | 0.01964 |

Two of those readings carry weight beyond their size. Field-goal *distance*
attempted is 39.15 at home against 39.21 away, so the kicking gap is kickers
kicking better rather than an easier set of attempts. And the foul gap is
almost entirely pre-snap: subtract those and the live-ball rate differs by
0.7%, which is nothing. That is the crowd-noise story appearing exactly where
the story says it should, in the snap count.

One column points the wrong way. Raw EPA per play is *higher* for the away
offense, which is score-state confounding rather than a finding: the home team
leads more often, so it runs more and throws shorter. The same confound
suppresses every other column, which matters for reading the fit below.

### The design

Each channel's home-away difference is halved and applied as `+half` to the
home offense and `-half` to the away one, through the same shift points the
coaching layer already uses — M09 COMPLETE and INTERCEPTION, M04 SACK, M20
MADE, the rushing modifier, and the dead-ball penalty hazard.

**Symmetry is the load-bearing part.** Because the split is symmetric and
every team plays half its games at home, the league average does not move.
Measured across scales that shift the home win rate by twelve points, points
per team-game reads 20.84, 20.82, 20.84. Nothing §22 measures league-wide
changes.

**And it is gated on the rating layer**, so a pool-free `simulateGame(seed)`
is byte-identical to the pre-OQ-10 engine. That is not a detail:
`23_full_sim_validation.py` sims with no team codes, so the validation the
engine was signed off against is untouched rather than re-run.

The Super Bowl passes `neutralSite` and gets nothing, which is what a neutral
site means.

### The fit, and the one target it misses

`analysis/32_fit_home_field.ts` sweeps the one scalar over every ordered pair
of the 32 teams — a design where roster strength cancels exactly, so the home
win rate that comes out is the home-field effect and nothing else.

| scale | home win % | mean margin | points/team-game | games |
|---|---|---|---|---|
| 0 | 50.18% | +0.13 | 20.84 | 3,968 |
| 1.00 | 53.62% | +1.19 | 20.70 | 19,840 |
| **1.11** | **54.23%** | **+1.36** | **20.77** | **19,840** |
| 2.00 | 57.27% | +2.53 | 20.82 | 3,968 |
| 4.00 | 62.51% | +4.31 | 20.84 | 3,968 |

Anchored on the scale-1 point, the league's 54.02% wanted **1.11**, and a
second 19,840-game run at that value returned **54.23% — 0.21pp high, inside
the 0.36pp standard error**. So the measured per-channel gaps need scaling by
a tenth and no more: the mechanism is doing essentially all of the work, which
was not the expected result given the score-state confound above would have
justified a scale of two or three.

**Win rate was fitted; mean margin was not, and misses.** The league's +1.573
margin would want a scale of 1.32, which puts the win rate at 54.8% — two
standard errors *above* the league, trading a miss inside the noise for one
outside it. So the engine's home teams win as often as the league's (54.23%
against 54.02%) by a smaller margin than the league's (+1.36 against +1.57). Efficiency shifts convert into wins more
readily than into points; closing the rest would mean modelling the part of
the advantage that isn't efficiency — field position off returns, and
fourth-down nerve in front of a crowd.

### What the UI does with it

`ui-source/src/sim/win-probability.ts` has a venue term again, and the team
hub, the bracket and the Mock's own playoff coin-flip all pass home, away or
neutral. The advantage is worth about 1.1 rating points, so a one-point
underdog at home is a coin flip and a two-point underdog is not.
## OQ-10 addendum — the engine as validated vs the engine as played

The §22/§26 work settled on a residual of **≈ −0.8 ± 0.4 points per team-game**
against the real league — "small, borderline, and diffuse", and left open.
Worth recording alongside it: the franchise game does not run the engine in
the configuration that residual was measured in.

Measured over 500 games per configuration, real rosters:

| configuration | points/team-game |
|---|---|
| staff on, injuries off — the validation path | 21.17 |
| neither | 21.09 |
| injuries on, staff off — **what `server/index.ts` runs** | 20.71 |
| both on | 20.52 |

So in-game injuries cost about **0.46 points per team-game**, and the
franchise adapter has them on while the validation harness does not. That is
not an error in either — a game with injuries in it *should* score slightly
less — but it means the played game sits about half a point below the
calibrated one, which roughly doubles the known residual for anyone reading
the box scores rather than the validation report.

Two things follow, neither urgent:

- Any future re-calibration should decide which configuration it is
  calibrating, and say so. Closing the −0.8 gap against the no-injury path
  would leave the played game still low.
- The coaching layer is very nearly free in aggregate (+0.08 without
  injuries), which is what `leagueAverageStaff` being exactly zero predicts.
  It shifts individual matchups, not the league's scoring.

## Synergy — position groups that are more than their average

**The gap.** Every rating family reads a unit through its *mean*, so the
engine was exactly additive: five great linemen were worth five times one,
one bad lineman cost exactly his fifth, and two great edge rushers were worth
exactly twice one. The run game had it worst — `rushYardsShift` took the
offensive line as an argument and ignored it, so blocking did nothing for the
run at all. A fantasy draft lets a GM build units no real team could afford,
which is where additivity reads most wrong.

**The design** (`src/engine/synergy.ts`). One pairwise term over per-player
skill z-scores, `J(a, b) = min(a, b) · |max(a, b)|`: superadditive when both
are good, a drag when one is bad (the weak link), compounding when both are
bad. Groups are weighted means of `J` over their pairs, with the pairs that
work together weighted up (adjacent linemen, the corner pair, the edge pair).
Units covered: OL pass protection and run blocking (with the TE), RB × line,
QB × each receiver, the pass rush (edge pair dominant), the secondary, LBs
who cover × the secondary, the front four's run defense, LBs who fit the run
× the front, pressure × coverage — and one term that reads *both* teams, this
defense's rush against this offense's protection (weak-link-weighted), which
feeds sacks, completions and interceptions. It rides the same three channels
as the rating layer and team strength (M09, M04, M14) plus interceptions;
nothing touches the scoreboard directly.

**Keeping the calibration.** Every term is centred on the 32 reference depth
charts (the matchup term on every ordered pair of different teams), so an
ordinary roster nets ~0. Each channel's total is soft-capped with `tanh` so
compounding can't run past real-world extremes. TS-only (no Python mirror);
pool-free paths never reach it and stay byte-identical.

**The fit** (`analysis/33_synergy.ts`, every ordered pair of reference teams):

| | synergy off | on | real |
|---|---:|---:|---:|
| points / team-game | 20.45 | 20.44 | — |
| completion % | 64.4 | 64.3 | — |
| sack % | 7.17 | 7.00 | — |
| YPC | 4.43 | 4.42 | — |
| points sd | 9.32 | 9.90 | 9.93 |
| margin sd | 14.47 | 15.13 | 14.33 |
| favourite win % | 68.8 | 67.2 | 66–70 |

Means sit still; the spread moves toward real (points sd lands on it; margin
sd +5.6%, inside the ±10% bar).

Unit experiments on the median team (sack %, YPC, completion % — linear → synergy):
five elite linemen 4.31 → 2.53 sacks and 4.38 → 4.77 YPC, where three elite
went only to 3.71 / 4.48 and four elite plus one bad to 5.06 / 4.37; elite line
+ elite back 5.63 YPC; two elite edges force 2.6× the sacks of one over
baseline (linear: 1.6×), one elite next to a bad one is *below* baseline;
great QB + great WR 71.6% completion, horrible QB + great WR ~50%. The
matchup: the league's weakest starting line against its two best rushers
goes 18.2% sacks / 53.1% / 5.76 YPA / 4.7% INT, against 6.8 / 63.0 / 6.85 /
2.7 for an ordinary matchup — +2.4 points of sacks beyond the two sides
summed (linear: +0.3).

**Knobs.** `SYNERGY_WEIGHTS` (per channel), `SATURATION` / `SACK_CEILING_UP`,
and `setSynergyScale` for A/B runs. `test/engine-synergy.test.ts` pins the
*shape* — superadditive, weak-link, >2× edge pair, bad QB tanks a great WR,
matchup compounds, centring — not the sizes, which may be retuned.

## Unit links — each channel read from the units that play in it

The team-strength index used to be one number per side, so an elite running
back made his quarterback complete more passes and get sacked less, and an
elite corner stopped the run as well as an elite tackle. `CHANNEL_UNITS`
(`src/engine/team-strength.ts`) now builds a separate index per channel from
the positions that decide it: the passing game (QB, receivers, protection vs
the secondary, the linebackers and the rush), sacks (line and QB vs the rush
*and* the coverage that makes him hold it), interceptions (QB decisions vs
ball-hawking DBs and a rush that forces throws — a channel with no
team-quality term before), and the run game (line and back vs the front seven
and the safeties). `PER_POINT` was rescaled by each channel's real-team spread
so games swing as much as before; what changed is who swings them.

Each channel's league offset is fitted per talent setting
(`analysis/40_channel_calibration.ts`): sacks and INTs to their rates, and
completions and the run game together to scoring, because the engine's red
zone converts short and all-four-rates-exact scores ~20 a game.

Measured on the median team with each unit swapped for elite starters
(`analysis/38_unit_links.ts`, talent 1.5, 248 common-seed games):

| elite | margin | opp cmp | opp INT | opp sack | own |
|---|---:|---:|---:|---:|---|
| QB | +8.2 | | | | cmp +12.1, INT −2.0 |
| OL | +9.0 | | | | sack −3.8, ypc +1.4, INT −0.9 |
| RB | +5.4 | | | | ypc +1.3 (was +6.2 margin, nearly a QB) |
| DL | +14.0 | −6.8 | +0.67 | +12.7 | ypc against −1.0 |
| DB | +10.5 | −14.4 | +1.97 | +2.7 | |

A great rush makes the secondary intercept more; a great secondary produces
coverage sacks. Defense / offense sum of unit margins: 0.95.

League (`analysis/39_league_metrics.ts`, talent 1, 1,984 games): points 22.9
(+1.4%), points sd −2.0%, margin sd +4.1%, favourite 68.8%, INT −1.3%, sack
−2.2%, completion +6.8% and YPC +8.9% (the price of the scoring fit).

**Credit follows skill** (`creditWeight` in `synergy.ts`): sacks, picks,
breakups, tackles and forced fumbles tilt each slot's share by the player's
skill *against his own position's starters*, so it never changes a result,
only whose line it lands on. Incompletions are now a breakup about a third of
the time (passes defended read zero league-wide before), batted balls
included. Season leaders at talent 1.5 (`analysis/41_defensive_leaders.ts`):
sacks 23, INT 11, PD 33, tackles 174.

The Master AI's unit weights and the price table were re-measured from the
same harness; Master vs Expert margin went +1.0 → +1.7 (talent 1) and
+0.5 → +1.8 (talent 1.5). DPOY scoring now favours splash plays over tackle
volume.

## The 2026-10 realism pass: rotation, blitz, weather, calibration, contracts

**Engine.** `RUNNER_OWN_SHARE = 0.65` on the fitted runner family: the
family had no line term, so the back took the line's credit, and with the
line now carrying its own run-game channels the back was counted with it
(an elite back was worth ~QB). The defensive front rotates (`Game.rotation`,
a hash of the snap, never the RNG): starting DTs rest ~30% of snaps and edges
~20%, more on long drives, so line depth matters. A coordinator's blitz bias
now depends on the personnel around it (`blitzContext`: coverage left behind,
protection, quarterback). Weather (`weather.ts`) by venue and week: wind,
cold, rain/snow, domes, Denver's air, deterministic from venue/week/seed and
threaded through every franchise game and replay (`weatherFor`).

**Calibration** (`CALIB_BY_TALENT`, `analysis/40_channel_calibration.ts`).
With completions, INTs, sacks and YPC exact, a game scored ~20. The causes
were measured (`analysis/39_league_metrics.ts`): the red zone (TD rate
0.50 vs 0.56), no long-run tail, third downs (35% vs 39%), kicking. Each got
its own fitted term, and a final shared nudge closes the remaining ~1.3
points. At talent 1, over 1,984 games: points +0.1%, points sd −2.9%, margin
sd +4.0%, favourite 68.7%, completion +3.2%, INT +1.1%, sack +1.2%, YPC
+4.2%, red-zone TD +6.7%, third down +3.3%, FG −1.1%, drives +0.4%, punts
−1.3%. `test/engine-realism.test.ts` guards these bands on every test run.

**Unit values after the pass** (median team, elite starters swapped in,
talent 1.5): QB +7.4, RB +3.5, WR +4.3, TE +2.0, OL +9.6, EDGE +7.5, DT +2.9,
LB +3.5, CB +5.7, S +4.0, defense/offense 1.02. The Master AI's weights and
the price table were re-derived from these. The Master-vs-Expert benchmark
now reads within its own noise (a 320-game margin has a standard error of ~0.8).

**Franchise.** Franchise tag (top-5 average at the position, ≥120% of
current pay, one a team a season), fifth-year option for first-rounders
(tiered like the real one), holdouts (an underpaid star on a human team sits
until extended, traded, or the deadline; CPU teams pay if their budget
allows, at most one a team), compensatory picks (net free-agent losses,
rounds 3–7, not tradeable, the pre-2017 rule), a 16-man practice squad
(`nfl_team = "PS:<team>"`, so no roster filter has to know about it), and a
persistent career record book with the NFL's real marks and an in-season
record watch.

**Online.** Web Push (`online/src/push.ts`), see `online/README.md`.

## The hot seat: human GMs can be fired

After the season (stage `offseasonHotSeat`, between the season-end screens and
the retirement review) every human GM is scored 0–100 on the last five
seasons with their current team (`ui-source/src/state/hotSeat.ts`): start 60;
±4 per win above/below .500; +10 for the playoffs, −2 for missing them; +5 per
round won; +15 for the title. 55+ secure, 40–54 warm, 20–39 hot seat, below 20
fired, and never before the third season with a team (so the Hooded Figure,
which triggers on two losing seasons, gets to act first). A fired GM chooses
one of the five worst CPU-run teams (nobody else's); the old team goes to the
CPU, and the new tenure starts at zero. One who doesn't choose (away, or the
timer) takes the worst on offer as the stage closes. Computed from
`state.history` plus a per-season `state.hotSeat` snapshot (so options and
choices survive a reload). Online, the move goes through `actions/job`, and
`withLeague` keeps the `franchises` seat table in step with the document.

## Motion: Framer Motion, three levels, a moment for every score

The interface moves, at a level the player chooses per device (Full / Subtle /
Off, `ui-source/src/motion/level.ts`; with no saved choice it follows the OS
"reduce motion" setting). The level is mirrored on `<html data-motion>`: CSS
reads it to scale the `--dur*` tokens (everything in the stylesheet already
takes its timing from them) and the Framer-driven parts read it through
`useMotion()`. Framer Motion loads through `LazyMotion` with the DOM feature
set only (`m` components, never `motion`); it costs about +30 KB gzipped on a
~390 KB game. Motion is enter-only (no exit animations: an old screen never
holds up the next one) and animates transform and opacity, so it stays on the
compositor while a week simulates.

What moves: the routed screen slides in; stat figures count to new values
(`CountedValue` in `primitives.tsx`, which parses "$165.2M" and keeps its
format); rows rise in a staggered cascade capped at ~0.6 s however long the
list (`ExpandableRow` is its own stagger item inside a `StaggerList`); detail
panels grow open; team colours are registered `@property` colours, so a
change of team (a new job after a firing) blends instead of snapping. The big
beats are `ScoreMoment`: every score in the gamecast, in the *scoring team's*
colours (so the opponent's touchdown is as big as yours in theirs), the
viewer's draft picks (first-round picks by others in the quiet version), the
champion, and taking a new job. Full is a banner sweep, an overshooting label
and confetti; Subtle a brief band and label; Off nothing. Cues come from the
existing audio engine (`audio/cues.ts`), whose own switch mutes them.

The embedded preview browser throttles to ~2 fps, so smoothness and feel were
verified structurally (what renders at each level, final states, clean-up) and
need a human eye on a normal screen.

Later additions to the same system: every table body's rows rise in order from
one global CSS rule (`tbody > tr`, step 30 ms full / 12 ms subtle, capped at
the 24th row), so the thirty-odd tables need no per-screen code; and taking a
new job has its own cue (`newJob` in `audio/cues.ts`). The motion screens were
checked at a 375 px phone width for sideways overflow: none.

**Optimization pass.**
- Count-ups write each frame straight to the DOM instead of through React
  state, so a running count no longer re-renders its component sixty times a
  second.
- A count started in a background tab lands on the value at once, and an
  interrupted count never leaves a half-counted figure.
- Score moments render through a portal on `<body>`, so a moment fired while
  a screen is still sliding in can't be trapped inside the transformed
  wrapper.
- A moment in a hidden tab is skipped and releases whatever was waiting on it.
- Lists and tables animate only their first 24 rows; the rest appear with no
  animation work at all (a 120-row market cost 120 animations; it now costs
  24).

**Gamecast.**
- The ball glides between spots (CSS transform transitions timed from the
  playback speed, never longer than a play's slot).
- At 1x a cinematic score holds the replay until its moment finishes, the
  way a broadcast holds on a celebration.
- At 2x and up moments use the brisk version, so a skimmed replay is never
  covered.
- The viewer's own game ends with a Victory / Defeat moment in the winner's
  colours; a loss is the brisk one.
- Headline results on Game Day and the results screens count up from zero as
  they are revealed.
- Full-screen interstitials and dialogs fade and lift in.

## A soft limit on how far a roster can move a channel (the "nobody throws" bug)

A weak team's passing game collapsed. Each channel's logit is the sum of the
rating families, the team-strength index and synergy, with no ceiling; a
54-rated quarterback behind a 58-rated line against an 83-rated defence summed
to about +2.8 on the sack logit, a sack on half of all dropbacks, 4.6
interceptions a game, twelve pass attempts and two points. Real teams never get
there (the worst offence in the pool sacks 14%), but a fantasy draft or a
freshly generated league can build one, and the league the bug was found in had
a 20-point spread between its best and worst offence index.

`softCap` (`src/engine/sim.ts`, `SHIFT_LIMIT`) bends the roster shift of each
channel (complete, sack, interception, run) toward a ceiling beyond a knee, and
leaves everything inside the knee exactly as it was. It acts on the raw sum
*before* the talent scale multiplies it, so Amplified and Extreme still make a
stacked team win by more (`test/engine-talent.test.ts` pins that). Home field,
coaching and the league calibration sit outside it. League numbers are
unchanged (talent 1, 992 games: points -0.3%, margin sd 14.37 vs 14.33,
completion +3.3%, INT +0.2%, sack +1.0%). `test/engine-realism.test.ts` plays
a deliberately sub-worst offence against the league's best defence and requires
more than 20 attempts a game, a sack rate under 22% and more than four points.

## Roster construction, draft settings, playoffs, and the compare tab (2026-10)

**Roster construction (audit, no change to the AI).** An 8-season dynasty
audit (`online/test/_spread.test.ts`, scratch) measured the AI teams' average
starter rating: sd 1.0-1.8 across the league, against 1.9 for the real rosters, so
the AI GMs' differing philosophies don't spread teams further than real life;
offense/defense and QB/line spreads track the real ones. The only holes were
momentary (a starting QB whose deal had just expired is a free agent at season
end and is replaced by the next preseason: the worst starting QB was 75-79
every year). The lopsided league that exposed the passing collapse came from the
non-default start, below, and from the engine having no ceiling (see "A soft
limit").

**Fantasy draft off now starts from real rosters.** A new league's pool is
normalised once, under the default (draft on), which releases every player and
forgot who he played for; switching the draft off in setup changed the flag
and nothing else, so every team started with no players. Players now remember
their team (`home_team`), and `applyDraftSetting` re-normalises the pool
whenever the setting changes during setup, locally and from the online
commissioner's settings; a save from before the field rebuilds it from the
seeded real pool.

**Fantasy draft order.** The order was seeded on the league seed, and the app's
first league (and any created with the default seed) used seed 1, so one
franchise had the first pick every time. The initial league now gets a random
seed, and a league with the legacy default seed draws and keeps a random salt
(`draftSalt`); a league with a real seed still derives its order from it.

**Playoff games run the regular-season simulation.** The local adapter played
them without in-game injuries and returned only scores. They now go through the
same options as a regular-season week (`injuries` and `trace` on) and the same
box-score builder (`presentGame` in `server/simGame.ts`); the client stores them
in `games` with the same ids online uses, the viewer's with play-by-play, and
applies their injuries. `test/engine-playoffs.test.ts` plays a game via
`decidePlayoffGame` and via `simulateGame` with the franchise options and
requires the identical result.

**Job security: playoff drought.** From the third season, every consecutive
season with no playoff win beyond the second costs 10 more (a first-round loss
doesn't end it). Five 8-9 years with no January now ends a GM.

**How they compare.** Each unit rank on the matchup tab has its figures
underneath, with the league rank: offense (points, rushing, passing, completion
%, separation, pressure allowed, time of possession), defense (points, passing
and rushing yards allowed, interceptions, fumble recoveries), special teams
(kicking points, kick and punt return TDs, own and opponents' average start).
`teamProduction` aggregates the box-score totals (new counts: attempts,
completions, sacks, QB hits, interceptions, fumbles lost, return TDs, extra
points, drive starts) over the games the GM has seen. Separation is a modelled
estimate (receivers' route running and hands against the coverage, by depth),
not a simulated quantity; it never affects a game.

## Franchise quarterbacks and the game plan (2026-10)

**Franchise QBs.** The value curve priced a 94 quarterback at two firsts, two
seconds and a third, and a GM bought Joe Burrow for that. `franchiseQbPremium`
(`MockSimulationService.ts`) multiplies a quarterback's value steeply past 80
(x2.4 at 84, x5.5 at 90, x8.5 at 94, a smaller premium for a non-starter), and
`evaluateTrade` refuses outright (`refusal`, acceptance 0, shown on the trade
screen) to move a team's franchise QB (its best QB, 84+, 36 or younger) for
anything but a quarterback within four points who is 34 or younger.

**Game plan** (`src/engine/gameplan.ts`, `GamePlanScreen`, `/game-plan`). A team's
dials: pass rate (+-15 points), go-for-it tendency on fourth down in three
zones (opponent's red zone, opponent's territory, own territory; off in the last
two minutes), blitz rate, the 11/12/13 personnel mix, and the second back's
share of runs. Every dial is a change from the validated engine and the default
plan is byte-identical to no plan (`test/engine-gameplan.test.ts`). Each has
a price: passing costs sacks, going for it costs field goals, blitzing costs
the big play (and depends on the corners and the opposing line), heavy sets run
better and throw worse, a committee is fresher with a worse back behind him.
CPU teams play the plan their GM philosophy implies (`aiGamePlan`), which keeps
league scoring and pass rate within the noise. A human's plan is saved on the
league (`gamePlans`, online via `actions/gameplan` with every dial clamped
server-side) and applies to every game simulated after it is saved; online, the
plans a block was simulated with are stored on each game (`GameResult.plans`) so a
replay is that game and not the plan as it is now.

It is a screen reached from the rail and from a strip on the weekly hub, not a
stage in the stage machine: the football is simulated in blocks online and a
gate between every set of games would have meant a new checkpoint in every
league.

### Game plan, second pass (2026-10)

**Blitz and tight ends.** A blitz is worth what the people sending it and facing it
are worth: 40% the defensive line, 30% linebackers, 30% corners and safeties
(`blitzEffect`), minus the offence's protection and quarterback. Heavier
personnel is worth what the tight ends are: their blocking adds to the run and
holds the rush off, and a second tight end who out-catches the third receiver
makes 12 personnel a passing set (`personnelQuality`).

**Lean costs and payoffs.** A defence plays a lopsided tendency: heavy passing
loses completions per point, heavy running loses yards a carry, and each pays
back in proportion to the offence's own grade for it (`leanDelta`,
`styleGrades`). A running plan on a good line and back also keeps the ball: more
clock per carry (`advanceClock`), so the other side gets fewer snaps.

**AI strategies** (`STRATEGY_PLANS`) are tuned by `analysis/42_strategy_tournament.ts`:
32 rosters x plan against the standard plan on identical seeds. Last run
(60 games a roster, talent 1.5, points of margin; overall / best-fit 8 / worst-fit 8):
offense_heavy +0.15 / +0.91 / -1.10, defense_heavy -0.09 / +0.67 / -1.36,
pass_heavy -0.10 / +1.16 / -1.97, run_heavy -0.09 / +0.41 / -1.03,
high_ceiling +0.49 / +1.11 / -0.77, high_floor -0.14 / -0.17 / -0.42 (low
variance is its point, it only breaks even), trenches_first -0.09 / -0.18 / -0.67
(not yet positive on its best-fit rosters). No style steamrolls.

**Seven more dials.** Quarterback runs (scrambles and designed keepers, priced by
the quarterback's athleticism, `qbMobilityZ`: Jackson ~ +1.8, Cousins ~ -1.6),
two-point tries (0 is the engine as it was, a kick every time; positive follows
the chart then widens, negative kicks everything but a late tie try), fourth and
short / fourth and long (added to the zone dials by distance), kickoffs (deep for
the touchback vs pinned and covered, by the kicker's leg), returns (bring it back
vs fair catch, by the returner), and rookie playing time (a rookie starts ahead of
a veteran within 4 overall points; he develops faster at training camp, a veteran
who sits him slows him: `withRookiePlaytime`, `rookieDevelopment`).

**Keeping decisions sane.** The fourth-down push is capped (`fourthSane`: no go
from fourth-and-15, from inside the own 20, or from fourth-and-long in the own
end; a team behind late can't be pushed into a punt), no field goal past 62
yards, no two-point try with a 17-point lead, and the last two minutes belong to
the clock. `nonsense()` is a separate statement of the rules and
`test/engine-gameplan-levers.test.ts` runs every decision of four extreme plans
through it (it caught three fourth-and-15+ go-for-its on the first run).

**What the levers are worth** (`analysis/43_lever_audit.ts`, points of margin;
noise is about +-0.3 on an overall figure): quarterback runs +100 is +0.04
overall, +0.91 on the 8 most athletic quarterbacks, -0.96 on the 8 least.
Kickoffs deep +100 are +0.98 with the strongest legs and -1.19 with the weakest.
Rookies +100 cost -0.49 now (what you pay for development). Fourth and short
+100 is +0.48 and -100 is -0.50: going on short yardage is a real edge in this
engine, as it is in the league. Two-point tries, fourth and long, returns and
the kickoff overalls are inside the noise.

### Game plan audit (2026-12)

**Wiring.** All 16 dials reach `simulateGame` from single-player (adapter `week`/`game`/`playoffs`) and
online (`blocks`, `simulate`); `test/engine-gameplan-wiring.test.ts` fails if a dial goes inert, and checks
that a replay with the stored plans is the played game. Plans are read at the checkpoint that simulates a
block and stored on each result, so a later edit cannot change a played game. The offline mock fallback
ignores plans (the How It Works text already says so).

**Fixed.** (1) A pull carried `GameResult.plans` for every revealed game, handing a person's private plan to
every other GM; `stripOthersGamePlans` removes them. (2) The preseason lab used another person's saved plan
for the opposing side; it now assumes the standard plan for a person and the real one for a CPU
(`opponentPlan`). (3) Text said plans lapse in the last two minutes of *each half*; the engine exempts only
the last two minutes of the game.

**Evidence** (`analysis/44_game_plan_audit.ts`; talent 1.5; 500 paired games a cell, same seed, rosters and
venue, opponent on the standard plan; margin is points a game, bracket is 95% half-width). Baseline win rate
is near 94% / 9% in the strong / weak cells, so read margin, not win%.
- Blitz +100: +2.6 (1.2) on the best front-seven rosters, -1.5 (1.0) on the worst, +1.9 / -1.9 strong / weak. Blitz -100 mirrors it (+2.4 on the worst). A real fit trade-off.
- Pass rate +15: +0.9 (1.4) on the best pass rosters, -2.5 (1.5) on the worst, -3.6 (1.5) for a weak team (turnovers +0.3 a game). Pass rate -15 is -1.4 to -2.4 nearly everywhere and about break-even (-0.1) even on the best run rosters.
- Fourth down (redzone, opponent territory, own, +/-100): all within +/-0.8, mostly inside noise (+/-0.4-0.6). Small, no free lunch.
- Personnel (heavy 40/40/20): -0.3 to -0.8 everywhere, inside noise. Spread (85/12/3): about 0 on average, +1.6 (1.3) on the worst run rosters.
- Committee 0 / 50: within +/-0.6. Pass-heavy and run-heavy AI plans are inside noise at this n.
Nothing is a universal best; the largest effects are fit-dependent. No balance constant was changed.

**Targeted follow-up** (same harness; strength-matched cells so the baseline sits near 50%; paired seeds; all
intervals are 95% normal-approximation confidence intervals on the mean paired difference, 1.96 x SE).
Sample sizes came from the observed paired spread: sd of a game's margin difference is 13-15 points for
lean/personnel plans and 6-7 for fourth-down plans (most games are unaffected), sd of a win difference 0.6 and
0.4. The smallest effect worth detecting was about 1 point of margin (~3 points of expected win credit); n=1000
gives +-0.9 points / +-3.7 pp for lean and personnel, n=400-800 gives +-0.5-0.7 points for fourth-down.
*Exploratory* (seed 910000, talent 1.5 unless stated), then *confirmatory* on fresh seeds (5100000) for the two
plans that looked like they mattered.

| plan, cell | expected win credit (pp) | margin (pts) | mechanism |
|---|---|---|---|
| heavy 40/40/20, even / run-built soft / stout (exploratory) | +1.9 / +0.9 / -0.5 (+-3.7) | -0.4 / -0.3 / +0.1 (+-0.9) | carries +1.8, yds/carry +0.1-0.24, dropbacks -1.4-1.8, yds/dropback -0.07-0.27, comp% -1-2 pp: wired, and the gains and costs cancel |
| pass rate -15, run-built vs soft front (confirmatory, n=1500) | **+4.0 (+-3.3)** | +0.74 (+-0.75) | pass share 58->46%, carries +5.4, yds/carry 4.98->5.35, plays -4.2 (shorter game) |
| pass rate -15, run-built vs stout front (confirmatory) | +2.6 (+-3.4) | +0.91 (+-0.81) | yds/carry 4.50->4.95 |
| pass rate -15, pass-built (control, confirmatory) | **-3.5 (+-3.3)** | **-1.39 (+-0.73)** | yds/carry flat (4.70->4.81), nothing to buy the lost passes |
| pass rate -15, even teams (confirmatory) | **-4.6 (+-3.1)** | -0.98 (+-0.80) | yds/carry flat |
| pass rate -15, run-built, realistic talent 1.0 (confirmatory) | +2.8 (+-3.3) | +0.51 (+-0.77) | same shape as 1.5, smaller |
| pass rate +15, even / pass-built soft / stout (exploratory) | -1.4 / +1.3 / +1.5 (+-3.9) | -1.08 / +0.95 / +0.80 (+-1.0) | comp% -2 to -4, yds/dropback -0.3 |
| aggressive fourth down (redzone+opp+short +100), pass-built (confirmatory, n=800) | **+4.8 (+-2.6)** | **+1.38 (+-0.58)** | go-for-its 1.2 -> 1.8 a game |
| same, even teams (confirmatory) | +1.3 (+-2.6) | +0.14 (+-0.59) | 1.5 -> 2.1 a game |
| same, weak passing rosters / strong (confirmatory, n=800) | +3.4 (+-2.2) / +2.3 (+-2.5) | +0.62 / +0.89 (+-0.66) | 2.0 -> 2.5 / 1.2 -> 1.8 |
| committee 0 / 50, even and run-built (exploratory, n=800) | -0.9 to +1.3 (+-2.1-3.3) | -0.44 to +0.14 (+-0.5-0.7) | ypc moves by at most 0.13 |
| AI run-heavy plan (-8, 46/38/16, committee 20), three cells | +2.9 / +1.1 / +2.9 (+-4) | -0.5 / +0.2 / +0.9 (+-1) | a style that breaks even |

**What the follow-up settled.** (1) A run lean is *not* ineffective: it pays on run-built rosters (a back and a
line that turn extra carries into yards a carry) and costs on pass-built and average ones, which is the
intended trade; the earlier "never pays" read came from picking run-built teams by rating averages against
random opponents. (2) Heavy personnel is wired and does what it says, but its extra carry yardage is paid for
by the passing yards it gives up, so it is a style, not an edge (|effect| under about 1 point on these cells).
(3) Fourth-down dials are *opportunity-limited*, not weak: per team-game there are about 1.2 red-zone, 2.0
opponent-territory, 3.6 own-territory fourth downs and 1.9 of 1-3 yards; each dial lifts the go rate in its bin
by 4-18 pp, which is 0.1-0.35 extra tries a game. Fourth-and-long is the smallest (0.08 a game: a 6% base rate
and the sanity guards). (4) Committee is wired (it moves the yards a carry by at most ~0.1) but is worth under
half a point either way at any roster we tried. None of these was changed.

**How to read the intervals.** Each game is simulated twice with the same seed, rosters, venue and (no) staff,
once on the standard plan and once on the plan. The outcome metric is *expected win credit* (a win counts 1, a tie 0.5, a loss 0; regular-season overtime can end
tied, and the tie rate was not recorded, so outright win probability is not reported separately), and the number reported is the mean of (plan credit minus standard credit) over games, with a
95% normal-approximation interval of 1.96 x the standard error of those per-game differences. The two runs
share their random stream only until the first decision the plan changes, so the pairing helps modestly for lean
and personnel plans (paired sd of the margin difference 13-15 points against about 18.7 for two independent games)
and a lot for fourth-down plans (6-7), where most games are untouched. Every cell of a sweep reuses the same seed numbers (`SEED0 + i*7919 +
teamIndex*31`) and cells share focal rosters (runSoft / runStout use the same eight run-built teams; the
fourth-down "even" cells at talent 1.5 and 1.0 are the same pairs), so cells are correlated, not independent
replications. The confirmatory seeds (5100000) differ from the exploratory ones (910000) but the rosters and
pairings are the same, so confirmation is a fresh-seed repeat on the same teams, not a new sample of teams.
About thirty intervals were examined, so one or two excluding zero would be expected by chance alone.

**Which intervals exclude zero** (expected win credit in pp; margin in points):
- Excludes zero, expected win credit: run lean on run-built vs soft fronts +4.0 (0.7 to 7.3); run lean on pass-built -3.5 (-6.8 to -0.2) and on even teams -4.6 (-7.7 to -1.5); aggressive fourth down on pass-built +4.8 (2.2 to 7.4) and on weak-passing rosters +3.4 (1.2 to 5.6).
- Excludes zero, margin: run lean on pass-built -1.39 (-2.12 to -0.66), even -0.98 (-1.78 to -0.18), run-built vs stout +0.91 (0.10 to 1.72); aggressive fourth down on pass-built +1.38 (0.80 to 1.96) and strong-passing +0.89 (0.23 to 1.55).
- Inconclusive (interval includes zero): run lean on run-built vs soft fronts in margin (+0.74, -0.01 to 1.49), run-built vs stout in expected win credit, the talent 1.0 run-built cell in both, aggressive fourth down on even teams in both talents (and strong-passing rosters in expected win credit, weak-passing in margin), heavy personnel everywhere, committee everywhere, pass lean +15 in expected win credit everywhere (its margin on even teams, -1.08 +-1.04, only just excludes zero; exploratory).

**Claims, narrowed.** Within the configurations tested (run lean -15, pass lean +15, heavy 40/40/20, committee 0 and
50, the AI run-heavy bundle, and the aggressive fourth-down bundle, on the cells named above) no plan produced a
detectable gain on every roster and opponent; the run lean and the pass lean both cost on some roster types and
help on others. That does not extend to other plan settings, to opponents on non-standard plans, or to the
fourth-down bundle, which was non-negative everywhere it was measured and is assessed below. The pass-built cells
ran at 64-70% baseline win rate and the fit cells at 19% and 73%; only the even and run-built cells are near 50%.

**Aggressive fourth down: assessment (2026-12).** No defect was identified in the inspected decision and turnover paths;
conversion calibration by distance remains unverified.
What was inspected: M01's go-for-it base rate is fitted to 2023-25 league decisions (n=11,644), so the standard plan
carries the league's actual choices. A go is played by the same scrimmage models as any other down, with no separate
conversion chance. A failed try gives the ball to the opponent at the dead-ball spot (`turnover`, spot = where the
play ended). The dial moves only the go logit, so a try replaces kicks in proportion. `fourthSane` and the 62-yard
field-goal limit only remove pushes into long or deep-own-end tries.
What one 400-game run showed (descriptive; one run, same seeds both ways, no interval, so not a causal estimate):
the standard plan converted 54.0% of its tries and the aggressive bundle 54.5% (1.26 -> 1.76 tries a game); field
goals fell 1.78 -> 1.45 a game, of which 1.53 -> 1.25 made, and punts 3.73 -> 3.43. The "about 0.8 points of forgone
kicks" earlier quoted is the 0.28 fewer made field goals times 3: a gross, one-sided figure that leaves out what the
extra tries earned (drives kept alive, touchdowns instead of field goals) and what the drives that no longer kick
went on to do, so it is not a net cost. The net difference in that same run was +0.98 points for and +0.47 against,
about +0.5 of margin, with no interval. Field position after a failed try: `startYl` is yards to the end zone the
possessing team attacks, so it is larger the farther the ball is from scoring. The opponent's drive after a failed
try began at an average of 62.5 (its own 37.5) under the standard plan and 65.2 (its own 34.8) under the aggressive
one, i.e. 2.7 yards *farther* from scoring, not closer. That comparison mixes different tries (the extra ones are in
the opponent's half and short, so they fail where the opponent is deeper in its own end), so it describes the mix of
failures, not the cost of a failure.
What the benefit is, and is not: the confirmatory cells above (a positive margin on pass-built and strong-passing
rosters, inconclusive on even teams) are consistent with a league that kicks and punts more than the engine's own
conversion odds favour; that is a reading, not a demonstrated cause, and no outside conversion data was compared.
Not verified: fourth-down attempt and conversion rates by distance and situation (the committed validation table,
`simulation_validation.json`, has no such metric; the 54% overall was not checked against the training data here);
a defence does not change its look on fourth and short.
CPU access: CPU plans use a narrower range of fourth-down settings (the AI strategies set +5 to +30 on the zone dials
and +15 to +30 on fourth and short, one sets -15 on its own territory; head-coach aggression is about +-0.4 logit)
than a person can choose (-100 to +100). Whether that is an advantage against CPU teams was not tested (every
opponent in these runs played the standard plan), and no exploit is claimed.
Recommendation: no engine or CPU change from this audit. Follow-ups, in the PR description: validate fourth-down
conversion by distance and situation; evaluate CPU game-plan competitiveness.

## GM identity, CPU GMs and the staff (2026-10)

**A strategy belongs to a GM.** It used to be a hash of team and season, so a
franchise's philosophy changed every year and belonged to nobody. Its job is to
make rosters differ, so now it goes where the GM goes (`state/aiGms.ts`).
`LeagueState.aiGms` holds every CPU GM: a name, a strategy, a skill, the team
they run (or null in the pool), when they last worked, and a season-by-season
record. The league keeps more of them than CPU teams (`poolExtras`: the larger
of 8 and 40% of the CPU teams). A new league seats them in team order from a
shuffled deck of the eight strategies, so no league is eight GMs of one mind.
`syncAiGms` is idempotent and keeps the roster in step with who runs what (a
person takes a team and its GM goes to the pool; a seat reopens and the pool
supplies one); a hosted league keeps it in step at every stage entry (`onStageEntered`). Saves from
before CPU GMs existed are not migrated; `strategyOf` falls back to the old hash for them. Everything that read `strategyFor`
now reads `strategyOf(state, team)`.

**Skill, a normal curve inside a difficulty.** A GM's skill is a bell-curve draw
(z, clipped at +-2.2) and moves them 0.3 of a level per standard deviation
along casual 0 .. master 4 (`effectiveLevel`), so the best Competitive GM is
past the halfway mark to Expert and the worst is past it toward Standard.
`difficultyProfileAt` blends the two neighbouring profiles (numbers linearly;
search depth and strict trades take the nearer level's). `difficultyFor(state,
team)` is what every decision site now calls: a person's own team plays at
Expert as before.

**The firing block.** The hot seat's score (`securityOfTenure`, extracted from
`jobSecurity`) is applied to the CPU GMs too: their seasons are recorded at the
same point as a person's (`recordAiOutcomes`) and `ensureHotSeat` runs
`runAiFirings` once a season. A fired GM joins the pool and the team hires a
different mind (a different strategy from the one it let go) from whoever has
been out of work longest; a GM who has not worked in years has no recent bad
results, and one fired this season is hired last. Nobody is fired before a
third season with a team. The Hot Seat screen's "Around the league" tab shows
who was let go, who replaced them, and which CPU GMs are on the seat.

**People choose an identity too**, at team select and before the fantasy draft
(`GmIdentityPicker`, `chooseGmStrategy`, `/actions/strategy`), and may change it
once a year at the owners' review (the hot seat screen); it is locked the rest
of the year, rides on the `Gm` (so a fired GM keeps it into a new
job), steers their fantasy-draft auto-picks (the human branch of
`planAutopicks` no longer plays "balanced"), and steers what their staff does.
It is not shown to anyone else (`gmIdentity` returns none for a person) and
the online pull strips other people's identity and game plan.

**Seen in the app.** Every team's GM and identity ("Prioritizes the trenches",
"Prioritizes the pass", "Defense first", ...) show on the matchup tab, the
postseason bracket and the trade window (with the positions that GM pays up
for). The fantasy-draft summary's bars are replaced by a map of every team by
offense and defense, coloured by identity, and each identity's teams ranked
within the group and against the league with the units that group built
stronger than the league (`state/draftIdentity.ts`, `IdentityMap`).

**Staff sign.** Free agency and the trade deadline get the roster fix's
mechanism: "Let my staff take this turn" shows exactly what the staff would do
(`chooseFaMove`, `staffDeadlineMove`: the CPU teams' own choosers, led by the
GM's identity) and does it only on a yes, through the same action a person
would have sent. A CPU free-agency turn is now `chooseFaMove` then apply, so
the CPU teams and a person's staff are the same code; free agency and the CPU
deadline buyers gained a bounded identity term.

## Audit of the game-plan / GM-identity stretch (2026-10)

Driven by one question: does an engaged person's team do as well as the CPU's?
It did not. An engaged GM (identity set, staff running free agency and the
deadline, re-signing starters) still collapsed to 1-16 within four seasons.

**Defect: a person could almost never extend a star.** `extendContract` judged
next year's cap from *this* year's payroll (`team.cap.used`, a few million
under the cap in season), so 11 of 32 teams could not extend their best player
even in preseason, and nearly none in season. The CPU re-signs through
`applyExtension` against next year's commitments, so only people were hit:
the measured human team lost an 87 QB to free agency and went 4-13 twice with
a roster the screens ranked third. Now judged against `nextYearCommitments`
(`extensionCap.test.ts`). With it, the same engaged GM went 5-11, 15-2, 12-5,
15-2, 9-7, 13-4, 11-6, 8-9 and was never fired.

**Staff re-sign.** The expiring-contracts notice offers "Let my staff re-sign
the core": the exact list the CPU teams use (`planCoreResign`, extracted from
`resignAiCore`), within next year's budget, shown first, signed on a yes.
Holdouts (a person-only cost; CPU teams pay theirs as camp opens) now appear
in the same notice with their price and a "Pay him" button.

**Team ratings weighted by position.** The starting-lineup overall was a plain
mean of 24 starters, so a 73 QB counted as much as a 73 guard. Each starter is
now weighted by his unit's measured worth (`UNITS` in `unitValue.ts`, shared
among its starters; a QB is about 3.5x an average starter). Against 24 engine
games per team on the real rosters, the rating's correlation with margin rose
from 0.877 to 0.926. It feeds the win probabilities, rankings and free agents'
"winning now" appeal.

**Fantasy draft defaults to snake.** With the same order every round, slots
1-8 finished 1.7 starting-lineup points ahead of slots 25-32 on luck alone;
snake order, 0.7. Still selectable.

**Trenches-first plan retuned** to `{ passRate -4, heavy personnel, blitz 20,
fourthShort 30, rbCommittee 30 }`: tournament overall +0.03, best-fit +0.48,
worst-fit -0.46 (was -0.09 / -0.18 / -0.67). `high_floor` is unchanged: its
point is lower variance, which a mean-margin tournament cannot see.

**Smaller fixes.** Camp focus's development tie-break follows the GM's skill
rather than the league's difficulty label; CPU GMs of franchises a humans-only
league deletes return to the pool; coincident dots on the identity map fan
out; a slow draft test got headroom under load.

**Checked and left alone.** Default-plan byte-identity; replays (36/36 in the
dynasty); CPU firings run 1-6 an offseason (NFL-like), the pool never drains,
a replacement never shares the fired GM's strategy; no remaining direct reads
of `config.difficulty` or `strategyFor`; the new screens at phone width (no
horizontal scroll).

### Audit follow-ups (2026-10)

**Rookie development follows who plays.** The camp bonus used to go to every
rookie whether he played or not (about +1 a year across ~14 young players a
team, for a cost of a few starts: a free upgrade). It now goes by role
(`rookieRoles`, `src/engine/rookies.ts`, browser-safe): the rookie the policy
promotes ahead of a better veteran grows most (x1.6), one who starts on merit a
little (x0.4), a rookie it sits who would have started loses a point under a
negative dial; a rookie on the bench either way is unchanged
(`rookieCamp.test.ts`).

**Kickoff and return dials re-priced** with a 1,500-game isolated benchmark
(returns +100: all +0.26, best returners +0.09, worst -0.16 points a game, noise
about 0.4; the league-wide lever audit is too noisy for these two). Pinning the
kickoff short was a free lunch (+0.56 even with weak kickers): it now costs
more return touchdowns and less field position, helping with a strong leg.
Bringing everything back raised return touchdowns 0.049 to 0.083 a game for
every returner and now carries a flat yardage cost and a **fumble risk** (about
2.5% of live returns at the full dial, more with poor hands; a kickoff fumble
gives the kicking team the ball where it fell, a punt fumble the punting team).
Fair catching risks none. The broadcast and gamecast describe a fumbled punt
return.

**high_ceiling's CPU plan trimmed** (+0.46 to +0.31 overall in the tournament;
fit stays positive). **Variance is now measured**: the tournament reports the
standard deviation of a game's margin, the close-game win rate and 17+ point
losses. high_floor narrows the spread by 0.53 points (and costs 0.05 a game);
pass_heavy widens it by 0.86 and adds 2.3 points of 17+ point losses; so the
styles are doing what their names say. Close-game win rate fell for every plan
(-1.4 to -6.8 points); not understood, not acted on.

**Statistical tests.** `SEED_SHIFT` runs the plan tests on a different set of
seeds. The first attempt at this check silently changed nothing (an assertion
aborted the edit), so its "robust" result was meaningless; the real one found two
fragile assertions (the fourth-down go rate, ball control), now measured on
300 games with smaller bars; all plan tests pass at shifts 0, 2000, 3000 and 4000.

**UI.** Every staff button (roster fix, free-agency turn, deadline, re-sign the
core) shows its plan inline (`useStaffPlan`) with a yes and a no instead of a
browser `confirm()`; the draft map places its labels clear of each other
(`layoutLabels`; 1 of 32 overlaps on a real post-draft league).

## Playthrough fixes, 2026-10 (Opus pass)

**0 passing yards league-wide (live server only).** Every dropback on the live
server became a scramble: no throws, no sacks, 0 passing yards for all 32
teams, in every new league. The rating caches (`ratings.ts` `familyModifier`,
`synergy.ts` lineup caches) keyed on player *ids*, which a real player shares
across every league, every season, and the 32 reference rosters every rating
is centred on. A long-running server therefore scored one league's lineups
with another league's attributes, and a single non-finite value computed
anywhere was cached and served to every league after it. One NaN in the M04
shift made every class NaN, and `Rng.choice` falls through to the last label,
which on M04 is SCRAMBLE. Fixes: caches key on object identity
(`playerKey`), non-finite attributes are treated as missing and never cached,
and `predictProba` drops a non-finite shift term (logging it once) instead of
poisoning the resolver. `test/engine-cache-isolation.test.ts` reproduces it:
on the old code a broken league simulated first leaves every later game at 0
passes. `online/test/passing-volume.test.ts` guards a simulated week at every
stat layer.

**Skip Free Agency soft-lock.** A skip carried from one market to the next
finished year two's market on the way in, and `runPendingCpuTurns` only moved
the league on from a market still open, so the stage never left. Skips now
reset when every market and every trade deadline opens (`clearSkips`), a
finished market or deadline always moves the league on, and the deadline
sweep moves on a save already stuck that way.

**Trade value follows the market.** `tradeAssetValue` used the engine-measured
`POSITION_VALUE` (DT 0.79, CB 1.42), which priced a 92 DT below a 78 CB. Trades
now use `TRADE_POSITION_VALUE` (the NFL market's hierarchy, interior line a
little under the edge), a steeper rating curve (`playerTradeBase`, exponent
2.2, a 90 about a first), an age factor, and years of control and contract
surplus. Free-agent salaries keep `POSITION_VALUE`. The Master AI's measured
unit value still decides what it will accept, so it and the market can disagree.

**Playoffs a round at a time (online).** The postseason used to be simulated
in one pass when the stage opened, so a GM had no say in any playoff game.
Now each round is a checkpoint: GMs still alive set a plan and check in, and
the round is played (`playNextPlayoffRound` -> `playoffRound` block job) once
everyone has, or the clock runs out, with the plans saved at that moment.
Eliminated GMs stand ready. The bracket sent to a client carries
`roundsPlayed` so the screen knows "watch" from "plan and check in". Solo
already played a round per press; both bracket screens show the plan strip.

**Preseason lab.** `src/engine/plan-preview.ts` plays the GM's next game
(next unwatched preseason game, else Week 1) both ways on paired seeds, 160
games each, and reports the standard plan's win chance, the plan's, the
margin change and its uncertainty (two standard errors); inside the noise it
says "too close to call". It reads the margin, not the win count, because a
plan moves a game a point or two and paired win counts cannot see that at
this sample size. Only in the preseason; from Week 1 on, win chances are
labelled "with default game strategy".

### Playthrough fixes, 2026-10 (Sonnet pass)

Matchup header is viewer-left / opponent-right with the week and "at" / "vs." between,
with column heads over How They Compare; averages are labelled as averages. What's at
stake reads the situation (record, rank, odds, division, streak, season stage) with
guards so no 8-0 team is a bubble team. The score-moment banner is centred with margin
auto rather than a transform (the motion library owns the transform). The standalone
Draft Preview screen is gone: the retirement screen carries the draft readiness gate,
and the draft room shows the scouting detail (measurements, projected range, note) and
labels prospect ratings "College Grade" in their own pill. Season awards are per GM
(`reveal.awardsSeen`, `stepOf` on the season stages). Unit Grades and How It Works open
over the screen they are used on. New league settings: `draftHumanRounds` (rookie draft
rounds the humans pick by hand; null is all; an old save is 1) and `faHumanRounds`
(free-agency rounds a human takes their own turn in; null is all); online leagues
default both to 3, solo to all, and both change at the start of each offseason on the
season screen. GM names are American with a minority carrying a nickname or epithet.

**One rule book for standings and playoff seeding.** The engine's `computeStandings` (`src/engine/standings.ts`) is the documented rule: division champions are seeds 1-4 whatever their record, the three best of the rest are 5-7, and ties go through head-to-head, division / common / conference record, strength of victory and schedule, then net points. Three other orderings had grown beside it: the Mock's `seedBracket` (wins, then point difference, no divisions; it is also what the multiplayer server seeds with), `recomputeStandings`' conference and division ranks (a shorter tiebreak, no champion priority), and the hub's table (win percentage, then point difference, with the first seven rows labelled seeds). The same completed season therefore gave different seeds, byes and pairings depending on where it was asked, and on the adapter-backed path (which uses the engine) a different answer from the fallback. Now `authoritativeStandings` (`ui-source/src/state/standings.ts`) calls the engine, and the Mock's bracket, the ranks stored on each team and the order the hub table and the pre-season playoff picture list all come from it. `ConferenceSeeding` gains `order` (the seeds, then everyone else in wild-card order) so a table can list the whole conference by the same rules. A humans-only league has no divisions and keeps its own ordering. Results and records are unchanged; ranks are rewritten after every game day, so an old save corrects itself the next week, and a bracket already seeded is left as it was.

## B2b: long-term CPU contract intelligence (2026-10)

**What changed.** A CPU club now chooses how long a free-agent deal runs, and which of its own expiring players it extends and for how
long, by pricing each year of the contract (`ui-source/src/state/contractValue.ts`, glue in `cpuContracts.ts`). A year is worth
`survival x (what his projected rating would cost on the market that year - what he is paid) - a cap-flexibility penalty`,
discounted by the club's window. His rating comes from the game's own aging model (`expectedAgingDelta`, the mean of `agingDelta`)
read at his own `decline_age_threshold`, not the draft board's position table; the market's price is `expectedSalary` (the curve is
unchanged) in each year's dollars, grown at C1's ~7.5% a year. The length is the longest term in which every added year earns a small
margin over its pay (a year beyond the club's usual length must earn three times as much); the first year that does not ends the term,
and a deal that would take a future year past the projected cap is cut short of it. Prices are projected at the cap's mean growth, but *room* is projected at the low end of what C1 draws (5.5%, `CAP_PLANNING_GROWTH`), since a team that plans to the line of the average cap is over it in every slow year. The club's own lean (`contractTermsFor`) is the
starting point and the GM's `longTermWeight` (difficulty) sets how far toward the evaluator it moves.

**Unchanged on purpose.** The price a free agent asks, bonuses and guarantees (`contractTermsFor` still draws them), release
penalties and dead money, a human's contract rules, B1/B2a targeting (`signingValue`, `outlookRating`, `youthPreference`).

**Retirement (checked first).** A retired player stays on his team's roster object but `capUsedOf`/`recomputeTeamRatings` skip him, so
his remaining years come off the cap with no dead money. The evaluator weights each year's *value and pay* by the chance he is still
playing (`retirementChance`, extracted from `retirementOutcomes` so there is one rule) and does *not* weight the cap-flexibility
penalty, so a deal never looks better because he might retire. The free void itself is existing behaviour and is not changed here.

**Acceptance (checked first).** A free agent's choice among offers (`scoreOffer`, `offerEligible`) ignores years, so a club can
choose any length at the same price and a shorter deal never loses a bid (this is what lets the evaluator shorten without a cost). An
*extension* (`extendContract`) does weigh length: it needs 96% of the ask's total, so fewer years cost more a year
(`extensionSalaryAt`). CPU extensions are priced to pass that rule, so a person's staff can propose the same list and it is accepted.
The free-agent side ignoring years remains a possible exploit (a long lock at today's price on a young star, in a league whose cap
rises) and is left for a separate decision.

**The re-sign cap buffer is unchanged** (`RESIGN_CAP_BUFFER` 18 / 6). A wider one (27 / 9) was tried after a first multiseason run had a club extend to 92% of the cap and cut 18 players for $86M of dead money. Replaying identical league states (four mature offseasons, each forked under five configurations) showed the same dead-money event under the *old* logic and the old buffer, so it predates B2b, and the wider buffer bought nothing (average dead money $0.84M against $0.81M, worst $77.5M against $73.7M) while skipping about one extension in twelve. A test pins the budget at 18 / 6.

**Also routed through it.** The roster fill (`fillRosterGaps`) signs free agents on a random 2-5 year term whatever their age; for CPU teams it now goes through the same evaluator (the draw is still made, so the fill's stream is unchanged). It was the largest source of long deals for veterans.

**Not done.** Staff proposals use the same evaluator for *whom* to extend and *how long* (`planCoreResign`), not a different rule.
Practice-squad contracts and a club's live unresolved offers are not in its commitments.

## CPU trade intelligence (2026-10)

Measured first (`online/test/trade-metrics.test.ts`, env-gated: all-CPU leagues so every deadline turn is played; 3 seeds × 5 seasons):
CPU contenders paid **1.70×** what they received on the trade chart, almost always in first-round picks (**10.7 a league-season**);
trades were accepted by a coin flip weighted by the likelihood at the deadline, at 0.5 everywhere else and at 0.55 for a person's staff;
and **all 450** liabilities (thirty-something players rated 62–68 on three or four years at twice their market) offered to a CPU team
for nothing were taken, because the chart paid a bonus for years of control whatever the player was going to be.

**Valuation (`tradeAssetValue`).** A player's price is what he does (`playerPerformanceValue`: rating, position, franchise-QB premium,
age, and fitness in season) plus what the rest of his contract is worth (`playerContractValue`): B2b's projection (`contractSurplusM`:
the market price of the rating he will have each year, in that year's dollars, less his pay, weighted by the chance he is still
playing), at 0.8 chart points per $M, never below minus what it costs to release him (`releasePenalty`, now in `releaseCost.ts`) and
never above two and a half years of his market price. A bad contract can be worth less than nothing. The old `tradeContractFactor`
is gone. `packageValue` no longer discounts a liability behind a better player.

**One decision (`state/tradeModel.ts`).** `judgeTrade` / `judgeWith` is `evaluateTrade`, and `tradeAccepts` (likelihood ≥ 0.5) is the
answer in the single-player store, the league server, the deadline's CPU turns and a person's staff. The model reads the chart
through the receiving team's window (picks and the young a little up for a rebuild, veterans past their decline a little down, the
reverse for a contender: bounded so that no asset is priced more than 10% differently by two teams), asks `TRADE_FRICTION` (5% of the
larger side and a point) over an even trade so that buying from one team and selling to another is no business, charges salary taken on
by a team close to the cap, counts relief from shedding a liability at half its cost (`LIABILITY_RELIEF`, which is what stops
"absorb a bad contract for a pick, then cut him" paying), and stops need from rescuing an asset the chart prices at or below zero.
Strategy, difficulty and the franchise-quarterback refusal are as they were. The displayed `valueDelta` is still the plain chart.
Changed rule worth naming: an even chart trade is no longer a sure yes from a CPU team (it wants the friction), and the deadline's
answer is no longer a weighted die.

**Proposals.** `cheapestPackage` searches every combination of up to three of the payer's six best distinct picks and six best
spare players for the cheapest one that fits under both caps, that the other team would take, and that sits in a value band (a
first-round pick counts a little extra): the CPU-to-CPU buyer (a contender by window, not record, buying from a rebuilding team
outside its division, passing over a player past his decline age with years left, once a deadline, one round in four it works the
phones) and the offers made to people (the suitor must itself break even on its own reading; the 0.95–1.4× band and the quantity-for-
quality guards are as before). The deadline may still break the roster limit; the cap is respected in what the CPU builds.
CPU-to-CPU trading stays at the deadline.

**Package mix (review).** The first measurement had 97% of CPU-to-CPU packages including a player, against 43% before. Two causes were
biases and were fixed: the search drew on the six most valuable distinct picks (only firsts and seconds, steps of 83 and 30
points) where a player gives any size, so it now offers the nearest pick in every round (and the next year's first and
second); and a rebuilding seller gave a player at a position of need up to a third of the likelihood more than a pick of the same price,
so the need term is now scaled by the team's window (half for a full rebuild, up to a quarter more for a contender). Player-only packages
fell from 83 to 23 of 138 in a fixed fixture. What remains is cost-minimising on a finer currency: a second and a third (43 points) against
two spare players and a fifth (41.6) for a 41-point target, accepted by the same model. Pick-only packages are about 3% (they
were 57% when the buyer overpaid by 70% in a first-round pick); the distribution is the search's, not a quota.

**Not done / limits.** The need term (up to ±0.4 of the likelihood) is as it was for assets with a positive price, scaled by the window. Dead money other
than the release cost is not in the price. No trades outside the deadline between CPU teams.

## Play-by-play correctness, PBP-1 (2026-10)

**The engine now writes down what the presentation used to guess** (`Game.eventLog`, opt-in with the trace, logging only: no RNG draw, no
read by any simulation code). Score events (kind, side, points, quarter/clock of the causing play, `playIndex`, running `scoreAfter`, and a
scorer only where the engine knows: the interceptor on a pick-six and the punt returner), accepted penalties with the ball before and after
(the nullified play is not traced), spikes and kneels, and the start of each overtime period. 1,200 seeded game fingerprints (score, drive
log, full trace, injuries, box score, player lines; plain, traced and weather/talent variants) are byte-identical to master; a deliberate
stray RNG draw in the logger changes 120 of 180, so the check can see a perturbation.

**What was wrong.** The scoring summary rebuilt defensive scores from the offence's last turnover and the deepest snap, so 21 of 65 pick-sixes
(1,000 games) were in the wrong quarter and 27 under the wrong player, 28% of games carried a running score that appeared nowhere in the
game, and every row after a misplaced score was wrong. Now the summary and the line score are built from the log (and only fall back to the
reconstruction when the log is absent or does not add up to the final score).

**Broadcast.** Plays carry `scores` and `eventsBefore`; a pick-six reads "returned for a TOUCHDOWN" instead of "TURNOVER". All 8,485 field
position jumps and 962 down changes inside a drive are now explained by a logged penalty, spike or kneel (none were before). A kickoff now
splits possessions even when the same team receives it (second half, overtime): the trace has no kickoff rows, so those were glued on.

**Known and not changed (simulation behaviour).**
- *The second half's opening possession is overwritten.* `advanceClock` rolls the quarter inside the play that ended the second quarter,
  which runs the half kickoff, and the rest of that play then writes the old yard line and down onto the new possession (or flips it back).
  The kickoff fired mid-play in 448 of 600 games and the first second-half snap disagreed with it in 381 (a median of 25 yards of field
  position to the receiver); with the kickoff at a play boundary it never does (0 of 120). `deferRoll` already exists for touchdowns, safeties
  and failed fourth downs. Fixing it moves points; it belongs to the simulation-realism work.
- *Overtime is not a quarter to the model*: `qtr` is never advanced, so traced overtime plays read Q4 0:00 then a 15:00 quarter countdown.
  The event log and the broadcast use quarter 5+ and the overtime clock; `PlayRec.quarter`/`clock` are unchanged.
- A fumble return names no scorer (the engine names who forced the fumble, not who recovered it); a kickoff return names none either.

## The second-half kickoff is the last word (issue #53, 2026-10)

`advanceClock` spends a snap's clock before the snap's result is applied, so a play that used up the second quarter rolled the quarter
inside the play: the half kickoff set the second half's possession and the rest of the play then overwrote it with the old spot and down,
or handed the ball back. The roll is now held until the play has resolved (`holdRoll`, released by `play()`); pre-snap runoffs
(`burn`: a dead-ball foul's four seconds, a spike, a kneel) still roll at once because the snap that follows has to be played from the
kickoff. The hand-rolled end-of-half field goal and the touchdown/safety paths are unchanged.

Measured on 2,906 paired games (franchise options, 32 reference rosters): the first half is byte-for-byte unchanged (21.34 vs 21.35
points a game); the second half falls 23.94 -> 22.73, so points a team-game 22.78 -> 22.18 (-2.6%), drives 10.66 -> 10.50, the half-kickoff
receiver's win rate 51.4% -> 50.2%, the average first second-half snap 54 -> 71 yards from the end zone it attacks. In the franchise
block path (`online/test/passing-volume.test.ts`, 24 leagues, three weeks) points a team-game fell 21.82 -> 21.25.

Not recalibrated, on purpose: points are now 1-3% under the NFL's 22.6-22.9, and the second half still outscores the first (1.065x,
NFL 2023-24 0.97x) while the first half runs 5% light. Both are for a calibration pass that owns them. `analysis/engine/sim.py` has not
been given the fix. The pinned pool-free hash in `test/team-strength.test.ts` and two pinned overtime games in
`test/pbp-scoring-events.test.ts` were re-recorded, and the passing-volume baseline was re-measured on its own seeds.

## A scaled quarterback effect, experimental and off by default (2026-10)

`setQbEffect({ complete, interception, arm })` (`src/engine/ratings.ts`) scales the quarterback's *own* term in the completion and
interception channels in all three places that read him (rating layer, team-strength index, synergy QB x receiver pair) and adds `arm`
yards per completion per z of throw power and deep accuracy, which no layer reads. `{1, 1, 0}` is the engine exactly as it was
(`test/engine-qb-effect.test.ts` pins a franchise-options fingerprint and checks that switching on and off leaves nothing cached).
The league offsets that keep the passing means in place while it is on are `QB_REFIT` in `sim.ts`, fitted by `analysis/44_qb_refit.ts`
(talent 1 / 1.5 / 2: complete -0.051 / -0.069 / -0.092, interception +0.128 / +0.224 / +0.368). Nothing turns it on; nothing in the
franchise game, the server or the CPU logic calls it.

Proposed setting 0.5 / 0.45 / 0.25, measured with `analysis/45_qb_envelope.ts` (starters with 300+ attempts, franchise options, three
seasons) and `analysis/46_qb_value.ts` (one team's quarterback swapped, paired seeds):

| | NFL 2023-25 | fixed rosters, off | on | mature rosters (season 3), off | on |
|---|---:|---:|---:|---:|---:|
| completion % sd (range) | 3.09 (58.1-72.9) | 5.66 (52.4-77.5) | 3.95 (57.5-74.8) | 4.46 (56.0-77.0) | 3.19 (60.4-74.1) |
| interception % sd (range) | 0.71 (0.60-3.99) | 1.18 (0.39-5.01) | 0.74 (0.87-4.01) | 0.99 (0.54-5.25) | 0.74 (0.37-4.47) |
| yards / attempt sd | 0.76 | 0.80 | 0.72 | 0.66 | 0.56 |
| interceptions per 560 attempts, max | 21 | 28.1 | 22.5 | 29.4 | 25.0 |

At talent 1 the quarterback's slope per +10 overall goes completion 8.17 -> 5.08, interception -1.33 -> -0.82, yards/attempt 1.10 -> 1.02,
touchdown rate 1.39 -> 1.57, margin 4.62 -> 4.32 points: 3.14 -> 2.94 points per quarterback standard deviation (target about 2.5; arm 0
gives 2.25, arm 0.1 gives 2.79). At talent 1.5: completion 11.5 -> 7.0, interception -1.79 -> -1.21, margin 7.11 -> 5.62 (4.83 -> 3.82
per standard deviation). League means with the refit: completion, interception and yards/attempt within 0.4 points, 0.1 points and 0.1
yards of off; points -0.3 at talent 1 on the fixed rosters (inside the noise). Competitive balance is unchanged (margin sd 14.9 -> 14.3 on
the fixed rosters, 13.4 -> 13.1 on mature ones).

## Play-by-play narration, PBP-2 (2026-10)

**One narration** (`src/engine/narration.ts`, pure, no simulation imports) replaces the two that existed: `describe()` in `broadcast.ts` (no names) and
`PlayDesc` in `Gamecast.tsx` (names, a different vocabulary, no notion of a defensive touchdown), and `describeLogged` in the box-score mapper. The stored
`BroadcastPlay.desc`, the Gamecast and the scoring summary all read it, so what is stored, what is shown and what an online replay rebuilds are the same
words (a test holds `desc` equal to the screen's text for every play of every sampled game, and for single-player's `simulateOne` broadcast).

**Facts only.** Every clause is read off a field of the play or off a logged score/penalty event; where the engine does not know (who recovered a fumble, how far
an interception was returned) the text does not say it. Names come only from the play's own attribution, the same one the box score is built from. A fourth-down
snap that did not move the chains reads "turnover on downs" (checked against who has the ball next); a 3rd/4th-down first down says which down it converted.

**Variety without randomness.** Wording is chosen by a hash of the play's own numbers (quarter, clock, down, distance, spot, gain, call, outcome), never
`Math.random`, the play's position or the machine: the same play reads the same on every device, on a replay and after a save/reload. Over the same
25,629 plays (200 games), distinct sentence shapes went from 31 to 257 and the most common shape from 24.6% of plays to 4.5%.

**Between snaps.** A flag, a spike or a kneel logged by the engine (PBP-1) is narrated as its own line ahead of the snap it preceded, with the team, the
yards the ball actually moved, and the down, distance and spot after it; one stamped in another quarter than that snap (a kneel that ends a half) says when it
happened.

**Old saves.** A game saved before the engine logged scores has no `scores` or `eventsBefore`. Its stored `desc` is ignored (the screen narrates from the play's fields),
and a pick-six or scoop-six is recovered from the running score (the defence's points on that play). Limit: a kickoff returned for a touchdown by the intercepting
team right after an interception on the last snap of a half would read as a pick-six; new saves cannot do this because the engine's record wins.

**Not changed.** The simulation (`sim.ts` untouched, fingerprints identical), the scoring summary's wording, the halftime possession defect (issue #53), CSS, and
the Gamecast layout. No highlights or recaps (PBP-3, PBP-4).

## Highlights, drive summaries and recaps, PBP-3 + PBP-4 (2026-10)

**Three pure modules over the PBP-1 event log and the PBP-2 narration** (`src/engine/highlights.ts`, `recap.ts`; no simulation imports, no RNG, no clock):
`analyzeGame(broadcast)` gives the score timeline, the lead story, every scored moment, a short list and one summary per drive; `buildRecap(record)` gives a
headline, paragraphs, standouts and key moments. A game saved without the engine's score log is read off the running score; one saved without even that gets
drive summaries and no highlights; a record without its plays gets a recap from its scoring summary, and one with only a final score gets the result line.

**What ranks a moment.** How much it moved the game, not how far it went. A score is weighted by the change in the chance of winning (a normal approximation on the
margin and the regulation time left; a ranking device, never shown to a player); a takeaway, a fourth-down snap or a miss by how close and late the game was and
where on the field it happened; yardage counts only for a gain of 30 or more, and for little. Overtime scores and the play that won the game get large bonuses and the
game-winning play is always on the list. The list is at most eight, at most two per drive, at most three long gains; `rank` 1 is the biggest and the top three (or any 75+)
are "major". Verified on hand-built games with exact answers (a comeback from 14 down, an overtime field goal, a late pick-six, a goal-line stand) and 120 simulated games.

**Drive yards are the field covered** (where the drive started to where it ended, penalties included), not the sum of the trace's per-play `gained`. The engine's recorded
yardage on a long touchdown can run past the end zone (467 of 1,142 touchdowns in 200 games, e.g. a 91-yard score from the 46), and a drive cannot out-run the field.
The per-play numbers are left as recorded because they are the box score's statistics; fixing them is a statistics change for the realism workstream.

**Recaps quote the record.** Every number is a recorded figure or plain arithmetic on one (checked by an audit over 56 simulated games that fails if a statistic is made
up); every name is on the record; standouts are each team's top passer, rusher and receiver when the numbers are worth a mention, and a defender with 2+ sacks, a takeaway
or 2+ forced fumbles, quoted as recorded. Game types (blowout 21+, shootout 65+ points, defensive struggle 24 or fewer, comeback after trailing by 10+, overtime,
tie, defensive and special-teams scores) are decided by the record's numbers. Wording varies with a hash of the game's own score, teams and week, never randomness.

**Gamecast** gains a key-moments list (only moments the replay has reached, as the drive chart does for drives), a badge on the live play when it is one, and a net-yards/scoring
line under each finished drive. The box score gains a Recap tab (now first). Both are additive components with their own stylesheet; `gamecast.css` and the grid are untouched.

## Seeded League DNA: fictional players, class DNA, era analogies (2026-10)

Approved architecture in `docs/SEEDED_LEAGUE_DNA_PROPOSAL.md`; as-built reference and measurements in `docs/SEEDED_LEAGUE_DNA.md`; era catalogue and its limits in `docs/LEAGUE_DNA_ERAS.md`.

**Decision.** New leagues play original fictional players generated from a versioned, seed-derived League DNA (`ui-source/src/sim/leagueDna/`); each draft class has its own DNA keyed by (dnaSeed, year); the opening league and each class get a qualitative scouting profile (an NFL-era *analogy* or a fictional-era title for the league). `LeagueState.dna` absent = a legacy league, which keeps the real-player pool, the old rookie classes and the old balancing byte for byte.

**Measured, not assumed.** The pool alone does not change post-draft parity (team-strength sd 0.313 legacy vs 0.325 fictional over 24 seeds each): thirty-two CPU teams drafting on one evaluator equalise by construction. It does change which draft strategies work (Spearman agreement of the strategy ranking between two seeds 0.78 -> 0.32), makes stars non-repeating (shared 90+ players between leagues 100% -> 0.1%), and holds talent steady over 15-20 seasons (starter means within -2.4/+1.8 of the neutral target, rosters 53). No drafting, simulation, archetype-synergy or positional-weight change was made; if more post-draft spread is wanted it needs its own decision.

**Deviations from the proposal, and why.**
* Overall is drawn and attributes follow it (an archetype moves attributes, not overall) rather than overall being derived from attributes. A regression-derived overall would have re-scaled every position against the engine's team-strength index, which reads `overall`; keeping overall as the primary latent keeps the validated scale.
* A scoring guard (`neutralizeScoring`) was added after measurement: unconstrained DNA produced leagues scoring 17-32 points a game. Net offence-minus-defence pull is now projected into a band (sd 1.8, floor ~1.4 from sampling). It reassigns talent between sides of the ball, not between teams.
* `DNA_BALANCE` gains (supply 0.12, quality 0.7, aging 0.15, offset 5) were set by sweeping them over 12-season leagues; the offset is what sets where 85+ players plateau (legacy deflates to about 0.45x of the opening count, an unregulated DNA league rises to 2.5x, the shipped setting holds about 1.5-2x).
* The era catalogue is qualitative: Pro Football Reference was unreachable from the build environment, so the placements lean on the public figures that could be read. The brief's illustrative "2013 = defensive strength" did not hold (2013 was a record-scoring season) and is catalogued accordingly.

**Compatibility.** Additive optional fields only (`Player.archetype`, `DraftProspect.archetype`, `LeagueState.dna`, `LeagueState.draftClassProfile`, `LeagueConfig.playerPool`). No migration, no save-version bump. Seven tests whose scenarios depend on one real pool are pinned to `playerPool: "legacy"`.

**Hidden potential.** The online league route strips `potential` from every player (`privacyView.ts`); the stored league keeps it, and clients price on the age curve. **Known limits.** `dnaSeed` is derivable from the league seed. Neutral DNA plays ~0.9 points a game above the validated engine.

## Transaction windows and season shortcuts (UI-PT-11/16/17/22/23/24)

**Windows (single source: `ui-source/src/state/transactionWindows.ts`).**
A human GM acquires players and trades only inside a designated simultaneous
window. Free agents are signed only in the five-round free-agency event
(`fa-turn`: turn order, cap checks and resolution unchanged). Trades are
proposed only in the Trade Deadline event (`deadline`: turn order, rounds, one
accepted trade per team per round, league-vote guard unchanged). No new window
was invented.

**What closed.** Server: `POST /actions/sign`, `/actions/bid` (players),
`/actions/trade/propose` and the *accept* half of `/actions/trade/respond` now
refuse with a 409 and a message naming the window, in every stage (declining a
leftover offer and withdrawing one still work). They stay routed so an old
client gets a reason, not a 404. Local (single-player): the same refusals in
`useLeagueActions`, `store.signStandingFreeAgent` and the Trade screen. UI: the
Franchise Command Center's "Trade proposals" shortcut is gone; Trade Proposal
and Free Agency screens are read-only ("Trade History", "Free Agent Market",
"Proposals closed", "Rounds only"); the Roster screen's button is history only.

**Roster repair boundary (for Agent 1).** The agreed design is that staff
repair incomplete rosters automatically, for human-controlled and CPU-controlled
franchises alike, and that no human GM initiates or chooses those signings. The
interface is `online/src/rosterRepair.ts` and nothing else:
`authorizeRosterRepair(state, teamCode, checkpoint)` mints an opaque capability
(private-symbol brand, so JSON cannot forge it) and throws unless the league is
at, or just past, a repair checkpoint (`freeAgencySummary` ->
`trainingCamp`; `midseasonFreeAgencySummary` -> `midseasonDepthChart`);
`applyRosterRepair(state, auth)` then runs the existing policy
(`reconcileCpuTeam`) and takes no player, salary or position, so there is
nothing for a caller to choose. It works for any franchise, expires when the
league leaves the window, is idempotent, and is imported by `phases.ts` (the
automatic checkpoint passes) and `decideStaffFix`. It must never be imported by
`index.ts` (a test enforces that). Open point for Agent 1: `decideStaffFix`
(the summary screen's "let staff fix it" button) is a human-pressed trigger. It
chooses no player and is limited to the summary stage, so it is unchanged, but
if the design is "no human trigger at all" Agent 1 can drop that route; the
automatic pass already repairs forced and absent GMs. New repair checkpoints
are added to `WINDOW` in `rosterRepair.ts`.

**Coaching draft delegation.** `CoachingDraftState.delegated` (saved, optional)
lists teams that handed their remaining picks to staff; `results[].byStaff`
marks those picks. `runAiCoachingPicks` treats a delegated human team as CPU
for its own turns only, so every caller (the pick that follows, the deadline
sweep, stage entry, a reload) behaves the same. `POST
/actions/coach-draft/delegate`; idempotent; refuses outside the draft or with a
complete staff. If the delegate is on the clock the picks happen immediately up
to the next undelegated human; otherwise they happen as each turn arrives.

**Simulate Preseason / Simulate Regular Season.** Single-player:
`store.fastForwardSeason` repeats `simulateGameDay` then `finishGameDay` — the
same two operations the normal flow runs — until the stage changes, so it stops
at the trade-deadline checkpoint, the League Developments reveal and the
playoffs, and refuses anywhere else. One run at a time (a double click returns
the run already going). Then it opens the existing results screen
(`/results/PRE|REG/from/to`), whose Continue goes to the next actionable stage.
Online: the block is already simulated at its checkpoint, so these are the
existing per-GM reveals (relabelled); they move only the pressing GM's own
marker and never check in for anyone. `decideReveal` now refuses a week beyond the current block (a hand-built `through: 99` used to push the marker into the next block, showing its results as already watched).

**Limitations.** (1) Online "Simulate …" is a reveal, so it cannot start the
next block: the GM still presses the stage's readiness button, and the league
moves only when every human has. (2) The single-player shortcut plays every GM
the local store knows about (other humans there are auto-ready), which is how
"Ready for Game Day" already behaves; it is not offered online. (3) Draft-pick
trades that used the ad-hoc route are now only possible at the deadline.
(4) Database-backed online suites are skipped locally (no Postgres); CI runs them.

**Review follow-ups (Codex + CI on `ebbcef8`).** (1) One game day at a time:
`withGameDayLock` (store.ts) serialises "Ready for Game Day", Game Day's Continue
and the season shortcut; the shortcut holds the lock for its run and grants it
to the two operations it repeats, and a press that finds the lock held is refused
instead of playing the week twice (a test with the lock removed plays 32 games
where 16 are scheduled). (2) The legacy trade form is read-only in *every* stage,
the deadline's included, and the local action layer refuses instant proposals and
accepts everywhere: the Trade Deadline room is the only way to trade. (3) CI's
PostgreSQL 16 caught two reliability suites (`reliability-audit`, `reliability-mp3`)
that drove the removed instant-proposal route; their double-submit and concurrency
guarantees now run on the deadline turn (one negotiation from two simultaneous
submissions, a retry refused with no write), and a new test pins the old route
closed with no write. These suites need real concurrent connections: PGlite
cannot run them (and its failures in them hid these two real ones).

## GAP-011 — playoff rounds are applied, not replayed

The engine adapter's `/playoffs/round` is a stateless stepper that replayed every earlier round from the seed. Rosters are rebuilt per call and injuries from the previous round change them, so the replay could decide an earlier game differently from the one the UI had stored: bracket matchups with no stored game, eliminated teams advancing (seed 4001/2027; 47547: BAL lost the Wild Card yet won the Super Bowl). Fix: the client sends the games already on the bracket (`recorded`); `playPlayoffRound(p, recorded)` applies a matching recorded game instead of simulating it. Without `recorded` behaviour is byte-identical. The client also stores a returned game only if it decides a bracket matchup. Not touched: scoring, ratings, saves, regular season, online.

**GAP-011 compatibility and limits.** `recorded` is optional on the wire and the client sends only bracket matchups that already carry a winner and both scores, so a franchise saved before the fix loads and plays unchanged. Limits: (1) a save whose earlier rounds were already corrupted by the old replay keeps that history — the fix stops new divergence, it does not rewrite stored games; (2) a recorded game that matches no pairing the engine builds is ignored (the engine then simulates that pairing), and an earlier-round matchup with no recorded score is simulated, as before, so such a save can still diverge for those games only; (3) the humans-only single bracket and online playoffs do not use this route. Team codes: the client translates `LAR`↔`LA` for `recorded` as it does for seeding and results (`test/engine-playoffs-recorded.test.ts`, `ui-source/src/sim/httpPlayoffRecorded.test.ts`).

## Phase 0 scheme fit: untagged rosters are neutral (2026-11)

**Origin of the penalty.** `schemeFitFraction` (`src/engine/staff.ts`) skips players with no `scheme_tags` and returned `0` when *no* player in the unit had any. `staff-fit.ts` then centres that against the league-mean fit of the 32 reference depth charts (about 0.3-0.6, all tagged). An untagged unit therefore scored `0 - baseline`, a large negative deviation, and any non-neutral coordinator scheme (`pro_style` and `multiple` return zero before this) was charged `FIT_RUSH x dev` yards per carry and `FIT_COMPLETE x dev` completion logit for a mismatch nobody chose. Untagged players are the norm outside the reference pool: drafted rookies (`upsertRookiePlayer`), reconciliation fill, and the whole of a Seeded League DNA league (`leagueDna/generate.ts`, `scheme_tags: []`). It is symmetric: the defensive term has the opposite sign on the offense's shifts, so a specialised DC on an untagged defense is penalised too. Measured (`analysis/47_scheme_fit.ts`, mean over 32 reference teams, tags stripped, legacy): offense -0.12 to -0.26 yd/carry (-0.025 to -0.051 logit); defense +0.076 to +0.125 yd/carry (+0.015 to +0.025 logit) charged against the defense. This confirms and extends PR #107 D1, but it was *not* assumed: tagged rosters measure exactly zero on average, and the engine's tagged behaviour is unchanged.

**Fix.** `Staff.schemeFit?: "derived"` (absent = legacy, byte-identical). In derived mode (1) each starter's tags are his stored tags if any, else `derivedSchemeTags` (`src/engine/scheme-tags.ts`: position + attributes, the same thresholds as the pool generator's `schemeTagsFor`, with the generator's coin flip for linebackers replaced by zone-coverage vs block-shedding so it is a pure function; nothing is stored); (2) a unit with no readable tags at all is exactly neutral; (3) each starter is judged against the league's expectation *for that kind of tag at his lineup slot*: authored tags against the reference depth charts (as before), derived tags against `artifacts/models/derived_fit_baseline.json` (share of starters per slot whose derived tags match each scheme, 20 default fictional leagues x 32 teams; regenerate with `GEN_DERIVED_FIT_BASELINE=1 npm --prefix ui-source run test -- src/state/derivedFitBaseline.gen.test.ts`). A unit with no derived player uses the legacy baseline, so tagged rosters get the identical shift. Step (3) was added after the fictional-league check (below): the derivation's thresholds were tuned on the reference pool's attribute scale, a fictional league's attributes sit elsewhere (EDGE: 41% two-gap in the reference pool, 83% in a fictional league; CB press 66% vs 30%), and centring on the reference pool left `man_press` -0.06..-0.08 yd/carry and `three_four`/`cover_2` +0.05..+0.07 of unearned bonus.

**Fictional leagues (the default league type), seeds 1-3, not in the baseline seeds (1000-1019).** Every player is untagged. Legacy: every one of the 32 teams gets the same flat shift per scheme, offense -0.124 to -0.257 yd/carry, defense +0.076 to +0.125 (against the defense); `pro_style`/`multiple` 0. Derived: league means per scheme between -0.035 and +0.040 (offense) and -0.050 and +0.034 (defense); team-level sd 0.02-0.07, i.e. real roster-to-roster fit variation instead of a flat charge. What remains is a per-league offset (the same scheme differs by about ±0.03 between seeds) that no engine-side constant can remove, because the engine sees two teams, not the league. Roughly, 0.1 yd/carry is 0.3 margin points.

**Why on `Staff`.** The staff already travels with every simulation and replay (season sim, playoffs, HTTP adapter, online blocks/simulate/broadcast), so a league's flag cannot be dropped at one call site the way a separate option could. `LeagueConfig.schemeFit` ("legacy" | "derived"; absent = legacy) is mapped onto the staff in `engineStaffFor`. New leagues start "derived" (`DEFAULT_CONFIG`), **including newly created online leagues**: `online/src/leagues.ts` builds its config as `{...DEFAULT_CONFIG, ...}`, and the rules patch cannot set `schemeFit`, so a client cannot opt out. Saves and online leagues created before this change have no field and play exactly as before (nothing backfills it: `saveMigration` does not touch `config`, and the store replaces `config` whole). "Restart league" keeps the league's own config, so a legacy league restarts legacy. A person's "new dynasty" is created from the default config, so it is derived. There is no in-app toggle yet: the migration is deliberately an explicit later action.

**CPU.** `rosterSchemeFit` (the AI coaching-hire weight) uses derived tags in a derived league, so a CPU team with a roster of rookies no longer scores 0 for every scheme and still prefers the scheme its roster suits. Legacy leagues are unchanged.

**Mirror.** `analysis/engine/{scheme_tags,staff,staff_fit,sim}.py` carry the same flag and logic. `test/engine-scheme-fit-parity.test.ts` writes TS inputs, baselines and shifts for tagged, stripped and mixed units and `analysis/engine/check_scheme_fit_parity.py` recomputes them: 1,152 values, max abs diff 0. The Python engine's own game loop is not re-run (its pool is not available here). `ui-source/src/state/schemeTags.ts` is the franchise layer's copy of the tag table, pinned equal to the engine's by `schemeTags.test.ts`.

**Packaging and the browser engine (#74).** `artifacts/models/derived_fit_baseline.json` is committed beside the other model artifacts and read through `loadDerivedFitBaseline()` in `src/engine/loaders.ts`, the engine's one file-IO seam for artifacts (the server runs from the repo checkout via `tsx`, the same way it reads `artifacts/**/portable/*.json`; no build step copies a subset). A browser engine already has to replace `loaders.ts`, so it replaces this loader too; it is not a second, hidden file dependency. The reference-pool half of the centring still goes through `roster()`/`loadPool()`, as the legacy baseline always did.

**Scoring level (corrected).** The engine's reference-pool centring (rating layer, team strength, the legacy fit baseline) depends on which pool the process loads; CI's online suite, and any machine without `data/players.local.json`, load the 8-player sample. Measured that way (24 seeds x 3 weeks, 2,304 team-games), derived vs legacy fit per team-game: points 20.90 -> 21.54 (+3%, toward the NFL's 22.6), rushing 115.1 -> 120.1, passing yards 227.1 -> 227.4, sacks and attempts unchanged. These sit inside `passing-volume`'s existing baseline, which is unchanged. An earlier note in this PR said the rise was ~2% and moved *away* from the NFL; that came from measuring on a developer machine with a full 32-team local pool (legacy 239.5 yards / 23.0 points there), which is not how CI or, unless the host supplies a pool, the server runs. Whether the deployed server has a full reference pool is not known from the repo and decides which of the two applies in production; the derived fit itself does not depend on it (its centring comes from the committed artifact), the legacy fit and the rest of the engine's centring do.

**Not changed.** Synergy weights, FIT_COMPLETE/FIT_RUSH, team strength, the scouting system, and what the schemes' tag lists contain.

## Issue #74 Phase 1 (D-020): the reference player pool is an explicit, versioned engine input (2026-11)

**Problem.** `loadPool()` in `src/engine/roster.ts` called `loadPlayerPool()` the first time anything needed the 32 reference depth charts, and the rating offsets, synergy and team-strength centring, blitz reference and scheme-fit baselines are all computed from them. A result therefore depended on which pool file the host had (`data/players.local.json`, `NFL_POOL_PATH`, or the 8-player sample).

**Change (engine only).** `roster.ts` gains `setReferencePool(players | null)`, `referencePoolInfo()` (`{source: "explicit" | "default", version, players, path?}`) and `poolVersion(players)` (full sha-256 of the pool's JSON in the order given; order counts because equal-rated players keep pool order in a depth chart). Default (nothing supplied, or `null`): `resolveDefaultPoolPath()` + `loadPlayerPool()` exactly as before, now resolved once and memoised with the pool. Once a pool is supplied the engine never touches the host's pool files. Every pool-derived cache registers with `onReferencePoolChange` and is dropped on a change: the rosters and `loadPool` map, `ratings.offsets()`, synergy's position means / pressure reference / reference scores / blitz reference, the team-strength index cache and QB reference, and the staff-fit baselines. Caches keyed on player objects (`playerKey` tokens, the family-modifier and unit-score caches) do not depend on the pool and are untouched.

**Byte-identity.** Fixed-seed golden (27 hashes: seeds 1, 7, 42, 101, 2026, 31337 x KC@BUF, SF@DAL, NYJ@MIA full-game results; team list, rating offsets, reference scores, scheme-fit baselines, blitz context, strength index of all teams; `simulateNflSeason` seeds 1 and 2026, year 2026) captured before the edit and compared after on `test/fixtures/pool.json`: identical. `npm test` before 55 files / 1174 tests, after the same plus the new file. `test/engine-reference-pool.test.ts` pins: default unchanged; explicit pool equal to the default pool it replaces; same output with no override, an override naming the sample, and an override naming a missing file; a detector that fails if `loadPlayerPool` / `resolveDefaultPoolPath` run once a pool is supplied (with a control that the detector sees the default path); derived values follow the pool in both directions; the version is a content hash.

**Scope.** The pool is process-wide state, set before the engine runs; it is not per league or async-context. A scoped `withReferencePool` helper was dropped (no Phase 1 caller, and a synchronous try/finally cannot protect an async callback). Per-league pools are a later phase.

**Python mirror: no change.** `analysis/engine/roster.py` reads `data/players.local.json` directly through one `lru_cache`d `load_pool()`; it has no injection surface (like roster injection and depth order, which are TS/adapter-only) and is the validation pipeline, which always runs on that one pool. Explicit pools are a TS runtime concern, so it is deliberately not mirrored.

**Not changed.** `src/data/players.ts` loaders, `loadPlayerPool`'s signature, artifact loaders, the browser worker, `server/` and `online/` call sites (they still use the default; passing and recording the version in saves/games is for later phases), the UI, saves/schema, `howItWorks.ts`, scoring, ratings or balance. Phases 2-5 are not started.

## Issue #74 Phase 2: the engine reads artifacts through an injectable source (2026-11)

**Problem.** `src/engine/loaders.ts` and `ratings.ts` called `readFileSync` on `artifacts/` directly (ratings at import time), so the engine could only run where those files are on disk, which blocks a browser build (plan Phase 4).

**Change (engine only).** New `src/engine/artifact-source.ts`: `ArtifactSource {id, readJson(path)}`, `readArtifactJson`, `setArtifactSource(source | null)`, `artifactSource()`, `createMemoryArtifactSource(files)`, `onArtifactSourceChange`. Paths are relative to `artifacts/` with forward slashes (`models/portable/M04.json`, `distributions/portable/<name>.json`, `ratings/*.json`, `models/derived_fit_baseline.json`). The default, `artifact-source-node.ts`, is the same `fs` read as before. `loaders.ts` and `ratings.ts` read through it; ratings' coefficient and reference-stat tables are now read on first use instead of at import, so a source supplied before the first simulation is honoured.

**Scope.** Process-wide state set before the engine runs, like `setReferencePool`; synchronous, because the engine is. A lazy or async browser source must preload its files first (that is Phase 4). The default module still imports `node:fs`; bundling a browser build without it is Phase 4.

**Install is atomic.** A supplied source must read every file in `REQUIRED_ARTIFACTS` (16 models, 8 distributions, the two rating tables and the derived fit baseline); if not, `setArtifactSource` throws naming the source and file before changing anything, so the active source and everything derived from it are untouched. Switching sources never reloads the reference pool or rebuilds rosters. A test fails if the list drifts from `artifacts/`.

**Caches.** Switching source drops everything derived from artifact content: the resolver and PMF tables, the rating tables and family-modifier cache, centring offsets, synergy's unit/pressure/reference/blitz caches, the team-strength cache, and the scheme-fit baselines.

**Verification.** 27-hash fixed-seed golden (the Phase 1 set) identical before/after on `test/fixtures/pool.json`; paired `analysis/39_league_metrics.ts --seeds 2` identical on `origin/master` (`ad17f9c`) and the branch. `test/engine-artifact-source.test.ts`: default is node-fs; a memory source holding the same artifacts plays identical football; a detector fails if the engine reads `artifacts/` from disk once a source is supplied (with a control); derived values follow the source in both directions; a failed install keeps the active source and results; A -> B -> A -> default with a fixed pool matches single-source runs and the baseline; switching does not reload the pool. Python §22/§23 still cannot run here (no venv, scikit-learn, parquet or `players.local.json`).

**Python mirror: no change.** `analysis/engine/loaders.py` reads the same portable JSON from `artifacts/` on disk and the Python pipeline always runs there; the injectable source is a TS-runtime seam for a browser engine, so it is deliberately not mirrored.

**Not changed.** The pool input, artifact content, model evaluators, `server/`, `online/` and UI call sites, browser worker/bundle, saves/schema, `howItWorks.ts`, any rating or balance. Phases 3-5 are not started.

## Issue #74 Phase 3: one shared simulation-service module (2026-11)

**Problem.** The week/playoff request logic (seed derivation, the mapping of a franchise's rosters, depth charts, staffs and plans onto each game) and the box-score presentation lived inside `server/index.ts` / `server/simGame.ts`, so a second host (a browser worker, Phase 4) could not reuse them, and the online server kept its own copy of the box-score assembly.

**Change.** New `src/sim-service/` (host-independent; engine + schema imports only): `boxscore-map.ts` and `game.ts` (moved from `server/boxscore-map.ts`, `server/simGame.ts`; plus `boxScoreParts`, which `presentGame` and online's `boxScoreOf` now share), `week.ts` (`hashStr`, `SimulateWeekBody`, `simulateWeek(body, run)` with the game runner injected), `playoffs.ts` (`handlePlayoffRound`, `handlePlayoffGame`, capture/presentation), `index.ts`. `server/index.ts` keeps HTTP, routing and the Node worker pool (`simPool.ts`, `simWorker.ts`) and passes `runGame` into `simulateWeek`. `server/boxscore-map.ts` and `server/simGame.ts` remain as one-line re-exports so existing imports (tests, `analysis/`) resolve to the same code. `online/src/boxscore.ts` builds on `boxScoreParts`.

**What stays online's own.** The online server's game loops (`online/src/simulate.ts`, `blocks.ts`) keep their own seeding, roster and state mapping: unifying them with the adapter's seed rule would change online results. Only the box-score assembly is shared.

**Byte-identity.** Adapter HTTP responses before and after, same server, fixed requests on `test/fixtures/pool.json`: `/simulate-week` (plain, with rosters/depth/staffs/plans/talent, preseason), `/playoffs/round` rounds 0-3 with recorded games and a viewer, `/playoffs/game`, `/playoffs/seed`, `/plan-preview`: all hashes identical, and the golden is deterministic across runs. Property order of `presentGame` is pinned by a test.

**Found, not changed.** On unchanged `master`, `/playoffs/round` returns 500 ("Cannot read properties of undefined (reading 'gained')") when `rosters` is omitted, although the request type documents that case (reference rosters). The UI always sends rosters. Left as is to keep this change byte-identical; separate fix.

**Fixed afterwards (omitted `rosters`).** `/playoffs/round` and `/playoffs/game` without `rosters` now return 200 instead of 500. Cause: the reference teams play untraced (`decide` in `engine/playoffs.ts`, deliberately unchanged, so the pool-free paths stay byte-identical), and `presentCaptured` built a box score from a game with no play trace. It now skips untraced games. **Intentional response change, omitted-rosters only:** `games`, `nextRoundPreview`, `done` and `champion` are what the engine decides (as before the box layer was added); `boxes` is `{}` and `/playoffs/game` returns `box: null` (no play data exists to build one, and no `broadcast` either). Supplied-roster responses are byte-identical (sha256 of rounds 0-3 plus a single game, with a viewer, equal on `master` and the fix).

**Not changed.** Engine behaviour, artifacts, pool, saves/schema, UI, `howItWorks.ts`, online game loops and seeds, the browser worker (Phase 4). Python mirror: none (adapter/presentation code has no Python counterpart). Python §22/§23 still cannot run here.

## Issue #74 Phase 4a: the engine runs in a browser worker (2026-11)

**Scope of this step.** The engine side of Phase 4: the simulation service can run in a Web Worker, byte-for-byte as the local adapter answers. The page side (loading and caching the files, a `WorkerSimulationService`, progress UI, build and deploy integration, e2e) is Phase 4b and waits on the packaging decisions below. Nothing here changes what the UI does today: `HybridSimulationService` still prefers the adapter and then the mock (switching the default is Phase 5).

**Changes.**
- `src/engine/sha256.ts`: pure synchronous SHA-256; `poolVersion` uses it instead of `node:crypto`. Output identical to `node:crypto` (tested on padding boundaries and the real pool), so versions recorded under Phase 1 do not change.
- `src/sim-service/routes.ts`: `createRoutes(run)` holds every route the UI calls (`/schedule`, `/simulate-week`, `/plan-preview`, `/coach-market`, `/scheme-fit-baseline`, `/playoffs/{seed,round,game}`). `server/index.ts` now serves `{ "/pool": loadPlayerPool, ...createRoutes(runGame) }`; the worker serves the same table, so adapter and worker cannot answer differently. Adapter endpoint golden identical before and after.
- `src/sim-service/worker-host.ts`: a transport-agnostic host. `init` installs the artifact set (validated atomically by `setArtifactSource`) and the reference pool, and refuses a pool whose `poolVersion` differs from `expectPoolVersion` (plan goal 4: a mismatched version is refused, never silently played); `call` runs a route and returns the JSON string the adapter's HTTP body would be. `worker-entry.ts` is the `postMessage` wiring only.
- `scripts/build-sim-worker.ts` (`npm run sim-worker:build`): esbuild bundle of the worker as one classic-worker script, with browser stand-ins for the two Node-only modules (`src/sim-service/browser/`), plus `engine-artifacts.json` (all 27 files) and a manifest with an engine version (sha-256 over both). The build is deterministic.

**Measured (this commit).** Worker script 116 KB (43 KB gzip); artifacts 4.1 MB (1.0 MB gzip); the player pool is separate (the UI already ships `pool-2026.json`, 1.6 MB).

**Tests.** `test/sim-worker-bundle.test.ts` runs the built bundle in a `vm` context with no `process`, `require`, `Buffer` or `fs`, initialises it with the artifacts and the pool in a message, and compares ten routes (including a viewer week with rosters, depth charts, staffs and plans, preseason, plan preview, playoff round and game) byte-for-byte with the Node configuration; it also pins: refuses work before init, refuses a wrong pool version, refuses an incomplete artifact set naming the file and stays uninitialised.

**Limits, stated.** (1) Determinism is verified on V8 only. The evaluators use `Math.exp`/`log`/`pow`/`tanh`, which the spec leaves implementation-defined in the last bit, so Safari/Firefox could in principle differ from Chrome/Node; cross-engine parity needs those browsers (only Chromium is installed here) or a pinned math library. (2) `esbuild` arrives transitively through vite/vitest; making it an explicit root devDependency is a dependency change that needs approval. (3) Python §22/§23 still cannot run here; no Python mirror (TS runtime packaging only).

**Open packaging decisions for 4b (need owner approval; they touch deploy or dependencies).** The UI today builds to one inlined file (`vite-plugin-singlefile`, `base: "./"`), and the Render static site installs only `ui-source`'s dependencies, where the engine's `zod` import cannot resolve. So the worker, artifacts and pool must reach the page either as separate same-origin assets built at the repo root (the engine's own install) and fetched lazily, or by changing `ui-source`'s dependencies and build.

## Issue #74 Phase 4b: the browser loads the engine lazily from separate same-origin files (2026-11)

**Decision (owner, option A).** The worker, the model artifacts and the player pool reach the page as separate files built from the repo root (where the engine's dependencies are), fetched on first use and cached by version. `ui-source` gains no dependencies and the single-file UI build is unchanged. The owner also approved `esbuild` as an explicit root devDependency (pinned `0.28.2`; the lockfile already held that version through vite/vitest/tsx, so only the root's own entry changed).

**Build.** `scripts/build-sim-worker.ts` writes `sim-engine/manifest.json` and three content-addressed files (`sim-worker.<sha12>.js`, `engine-artifacts.<sha12>.json`, `pool.<sha12>.json`); `engineVersion` is a hash over all three, because the pool and the artifacts decide a game as much as the code does. The pool is `ui-source/src/data/pool-2026.json` (identical in content to `test/fixtures/pool.json`: same 1,987 players, no key or value differs, same `poolVersion`). `scripts/prepare-sim-engine.mjs` runs it into `ui-source/public/sim-engine/` so Vite copies it beside `index.html`; `npm --prefix ui-source run build` and `scripts/render-build-ui.mjs` (the league web service's `postinstall`) both call it. On the static site, whose Root Directory is `ui-source` and which installs only `ui-source`'s dependencies, it first runs `npm ci --omit=dev --ignore-scripts` at the repo root (zod and tsx; esbuild arrives with tsx). `--ignore-scripts` stops the root `postinstall` from recursing. If the repo root is not part of the build it stops with the dashboard settings that fix it.

**Serving.** Static site: nothing to do, the files are in `dist`. League web service: `online/src/http.ts` serves exactly `/sim-engine/manifest.json` and the three hashed names (a strict allowlist, no other path), gzip-compressed; the manifest is `no-cache`, a hashed file is `public, max-age=31536000, immutable`. `scripts/verify-deployment.mjs` now also requires both services to serve a complete engine (every file present at the promised size) and the same `engineVersion`.

**Client** (`ui-source/src/sim/engineWorker/`). Nothing is fetched until the engine is asked for. First use: fetch the manifest (`no-store`), download the three files in parallel (progress reported against the manifest's byte total), check each against the manifest's size and SHA-256, keep them in Cache Storage (`sim-engine-v1`, keyed by the hashed URL), start the worker from a Blob of the checked script, and send the artifacts and pool as transferred buffers, which the worker parses so the page's thread doesn't. The worker refuses a pool whose hash differs from the manifest's. Later visits read the cache and only revalidate the manifest; a new engine is a new manifest, downloads only the files that changed, and the old entries are removed once the new engine runs; with no connection the last manifest and files still start the engine. A cached copy that fails its check is dropped and fetched again; a download that fails its check is fetched once more past intermediary caches, then reported. The manifest this browser falls back to offline is saved only once the engine it describes has started (an upgrade whose download fails must not replace the last engine that works), and `dispose()` cancels a start in flight (no worker is created, nothing is published). The saved working engine is replaced (and its files pruned) only after the new engine's files and manifest were really written to Cache Storage; a refused write (storage full) leaves the old one as the fallback. A 200 that is not a manifest (a captive portal's login page) falls back to the saved engine like a missing connection does. A failed start never deletes files the saved working engine needs; only files that disagree with the manifest are dropped (and fetched once more), not ones whose worker was merely slow. Every failure is an `EngineLoadError` with `stage`, `retryable` and a message that says what to do; a failed start is not remembered (the next call starts over and reuses what already arrived); a crashed worker fails what was waiting on it and the next call starts a new one. Calls are the adapter's routes (`post(path, body)`), so Phase 5 wires this in as a transport. **Not wired into the app yet**: nothing in the UI calls it, so there is no in-app error screen until Phase 5 maps `EngineLoadError` into the existing Retry flow (`EngineUnavailableError`).

**Verified.** 24 client tests (fake network, Cache Storage and worker around the real host and build); a Playwright spec in real Chromium (a real dedicated Web Worker started from a Blob) that compares ten fixed requests byte-for-byte with the real local adapter running as a Node process, and checks lazy loading, first download, reload from cache, offline start, an engine upgrade across a reload, a failed download then Retry, and an engine that will not initialise. Timings on this machine's Chromium with CPU throttled 4x (a stand-in, not a phone): cold start 1.4 s, warm start 0.3 s, a 16-game week 0.7 s. Both Render builds reproduced from clean clones with the intended commands produce byte-identical engine files (same `engineVersion`), and `scripts/verify-sim-engine-dist.mjs` passes against each built `dist` and against the real web-service handler serving it (gzip included).

**Found, not fixed: `/schedule` differs between Node 22 and current Chrome.** `src/engine/schedule.ts` sorts candidate weeks with a comparator that draws from the seeded RNG (`... || rand() - 0.5`), the only RNG-consuming comparator in `src/`. The result depends on how many comparisons the JavaScript engine's sort makes, which differs between V8 versions: the same 272 games are played, some in other weeks. Every other route is identical between Node 22 (V8 12.4) and Chrome for Testing 153. It also means the Node version running the adapter or the online server can change which schedule a new league gets. The fix changes generated schedules, so it needs approval and is its own change (a follow-up task is queued); until then `/schedule` should not be served by the browser engine (Phase 5), and the Playwright spec records it as an expected failure (`test.fail`) that will announce the day it is fixed.

**Still unverified.** Firefox and Safari: only Chromium is installed here. The model evaluators use `Math.exp/log/pow/tanh`, which the specification leaves last-bit implementation-defined; V8 on two very different versions agreed on all ten game-engine routes, which says nothing about SpiderMonkey or JavaScriptCore. A phone measurement (CPU throttling is a proxy). Python §22/§23 (no venv, scikit-learn, parquet data or `players.local.json` here). Python mirror: none (browser packaging only).

**Render.** No dashboard setting has to change, on the assumption that the static site's build can see the repo root (Render clones the whole repository; the build stops with instructions if it can't). Deploys are triggered by deploy hooks pinned to a commit, so Root-Directory path filters do not apply to them.

## Schedule week solver: an engine-independent tie-break (issue #74, 2026-11)

**Problem.** `assignWeeks` (`src/engine/schedule.ts`) ordered each game's candidate weeks with a comparator that consumed the seeded RNG (`... || rand() - 0.5`). ECMAScript leaves the number and order of comparator calls to the engine's sort, so the stream of random draws, and therefore the whole week layout, depended on the V8 version. Found by the browser-worker parity test: `POST /schedule {year: 2026}` returned the same 272 games with different week placements in Node 22 (V8 12.4) and Chrome 153; the other ten routes were byte-identical. It was the only RNG-consuming comparator in `src/`. It also meant the Node version of the adapter or the online server (CI Node 22, `.node-version` 24) could change which schedule a new league got.

**Change (owner-approved: a simulation-behaviour change).** One random key per candidate week is drawn *before* sorting, in ascending-week order (`pickLW` order), and the comparator is a pure function of the data: bye-window weeks last; then fewest-games-first among mandatory weeks (`cnt`), or nearest to the window target; then the pre-drawn key; then the week number as a final deterministic tie-break. Same seed (`year` + team list + prior ranks) still gives the same schedule on every engine. The solver is otherwise unchanged (same constraints, restarts and step budget), so the constraint set and the published 2023–2026 division pairings are untouched; only which valid layout is found changes.

**Why seeded outputs changed.** The RNG now advances by `pickLW.length` draws per solver step instead of a data-dependent number of draws inside sort, so every later draw differs, and ties resolve differently. Consequently *every* generated schedule's week placement changed, and with it any season simulated on it (the season goldens above show every game and standings hash changing), so season results, champions and standings differ for a given seed. Matchups (who plays whom, home/away) are not affected: `scheduleMatchups` and the 272-game multiset are identical.

**Measured, before vs after (Node 22.23.5, committed `pool-2026.json` via `NFL_POOL_PATH`).**
- 27 schedule goldens (2023–2040 default rank, plus 9 random prior-rank maps in 2026/2027/2031): 27/27 hashes changed; rerun twice, identical (same-seed determinism).
- 2026 default schedule: same 272 matchups; 241 of 272 games moved to a different week.
- Invariants hold (`test/engine-schedule.test.ts`, all years 2023–2030, plus the published-pairings tests): 272 games, 17 games per team in 17 distinct weeks, byes in weeks 5–14, weeks 1–4 and 15–18 full, no team twice in a week, division/conference/home-game counts.
- Season goldens (seeds 1–3, year 2026): champions DET/CIN/DET became BAL/DET/PHI; game and standings hashes all changed. Champion matched in 4 of 16 seeds (chance level).
- Paired league metrics, 16 full seasons, same seeds, mean after minus before (± standard error of the paired difference): points/team-game −0.07 ± 0.13 (22.45 → 22.39); points sd +0.21 ± 0.09 (9.71 → 9.92, real 9.93); home win rate +1.2 ± 1.0 points (52.2% → 53.3%); team-wins sd +0.03 ± 0.08. Only the points-sd shift exceeds 2 standard errors (z = 2.3, one of four metrics, so about what chance gives across four comparisons); it moves toward the real 9.93. The schedule does not touch any rating or play model, so no baseline was re-fit. `analysis/39_league_metrics.ts` plays ordered team pairs and never calls the schedule, so it is unaffected by construction.
- Cross-engine, the point of the change: `schedule.ts` bundled and run in the sandbox's Chromium 153 against Node 22, years 2023–2040: **before the fix 18 of 18 years differed; after, 0 of 18.** This reproduces the issue's Node-vs-Chrome gap and shows it closed.

**Tests.** `test/engine-schedule.test.ts` gains (a) a sort-independence test that replaces `Array.prototype.sort` with a different (insertion) algorithm and requires an identical 2026 schedule, and (b) a pinned hash of the default 2026 schedule. Both fail on the old comparator. No other test pinned week placement.

**Browser tests.** `e2e/fixtures/inputs.json` pins a hash of `src/engine/schedule.ts` (a changed schedule changes every fixture league), so it was repinned on purpose in this change. Two browser specs had assumed things about the generated schedule rather than the product, and both passed on master and failed only on the new layout; neither exposed a product bug. `regular-season.spec.ts` (trade deadline) expected the viewer's "Final" tag in week 9, but BAL's 2027 bye is now week 9; it now expects the tag only when the viewer has a game that week, and otherwise that there is none. `play-by-play.spec.ts` (trace browsing) needs a drive with no notable play so the "scoring, turnovers & big plays only" filter can hide one; the new week-1 matchup's trace at the old fixed seed has none, so it takes the first seed from 20260101 whose trace has both a quiet and a notable drive.

**Python mirror.** None. `analysis/engine/` has no schedule or week solver (a search of `analysis/engine/*.py` for `assignWeeks`/`legalWeeks`/`pickLW` matches nothing; the only Python mention of a schedule is a docstring in `team_strength.py`), so nothing needs to change there.

**Worker parity.** The Phase 4b spec (`e2e/specs/sim-engine-worker.spec.ts`, #128) had a `KNOWN ISSUE` expected-failure test for `/schedule`. It is removed and `["/schedule", { year: 2026 }]` is now in the main parity list, which compares the real Web Worker's answer in Chromium byte for byte with the Node adapter. It passes in Chromium 153; the same test fails against the old comparator (checked by running it with master's `schedule.ts`).

**Saved leagues keep their schedule.** A schedule is stored in the save (`LeagueState.schedule`, and `SeasonProgress.schedule` in the engine's own serde) and is generated only at league creation (`store.ts` new league, and the placeholder in `createLeague`) and at the season rollover, for the *next* season only (`store.ts`, and `online/src/phases.ts` for a league server); `generateSchedule` has no other caller. Loading never regenerates: the local save's `migrateLeagueSave`, the `upgradeLeagueState` the league server runs on every read, and the engine's `deserializeSeason` do not touch `schedule` (it is returned as stored). Verified with a committed old-layout schedule (`test/fixtures/legacy-schedule-2026.json`, the 2026 layout generated by the previous solver, which the current one cannot produce): it survives migration from every save version through the JSON the save is stored as (`saveMigration.test.ts`), the league server's upgrade (idempotently), `deserializeSeason` (`engine-serde.test.ts`), and a real load, reload and schedule-screen visit in Chromium (`save-reload.spec.ts`). Effect on existing leagues: none for the season in progress; the next season's schedule, generated at that rollover, uses the new layout (as any change to schedule generation would), and so does any new league. Nothing is generated ahead of time, so no future season's layout is stored in a save. No compatibility shim is needed.

## Browser engine behind an opt-in switch (issue #74, Phase 5a, 2026-11)

**What this is.** The app can now play on the Web Worker engine from Phase 4b instead of the adapter, **only when asked**: `?engine=browser` in the URL, or `localStorage["nfl-sim.browser-engine"] = "1"`. **Default is off**, so nothing changes for anyone who does not opt in; the flip to default-on is Phase 5b and waits for owner approval.

**Transport.** `HttpSimulationService` now takes a `Transport = (path, body, signal?) => Promise<unknown>` (leaf type in `sim/transportType.ts`). The default is `adapterTransport` (the old `fetch` to the adapter, unchanged). `workerTransport()` (`sim/engineWorker/transport.ts`) sends the same path and body to the shared `EngineWorkerClient`; `sharedEngineClient()` is a singleton because four places build a `HybridSimulationService` (store, roster/cap screen, coaching hub, plan preview) and must not each download the engine. The routes, bodies and answers are identical on both transports (same `src/sim-service` routes table), so everything above the transport, including engine-locking per dynasty (`simEngine`), `EngineUnavailableError`, and the 30 s Mock cooldown for a brand-new dynasty, is unchanged.

**Failure message.** An engine load failure reaches the player as the worker client's own actionable text ("couldn't be downloaded…") plus "Your dynasty is saved as it was.", not the adapter's "Start the engine (npm run server)", which would mislead in the browser.

**Retry resumes the move.** Before, a failed move left everyone checked in; Retry cleared the notice but nothing re-ran the move, so the Game Day gate read "Everyone's in — moving on…" and did nothing (a button toggle, not a retry). `ReadinessGate` now watches the engine notice; its auto-advance runs only while `advanceWanted` (`state/advanceWanted.ts`: offline, everyone in, no notice) and so starts once when the last GM checks in and once more when a successful Retry clears the notice. A Retry that fails changes nothing (the store sends no new notice), so the gate stays stopped. Online is untouched: the server owns the transition. Covered by `engineLock.store.test.ts` (store-level: failed Retries add no notice, a successful one clears it once, counted as gate starts) and the real-app Chromium test (fails, Retry fails again, stays stopped with nothing played, then Retry succeeds and the week is played once, all 16 games).

**Not in this change.** No save-schema change (no engine/pool version recorded in saves), no change to which dynasties use which simulator, no copy changes, no `howItWorks.ts` change. Those are the Phase 5b proposal.

**A new dynasty starts without the old one's engine notice** (Codex review on #131). The notice is module-level, so after a failed move the player starting over (while the engine is still down, which falls back to a playable Mock dynasty) would have had the old notice hold the new setup gate. `newLeague` now clears it first, and so do both restore paths in `saveBackup.ts` (second Codex finding); the new or restored dynasty tries the engine afresh.

## Online scouting (2026-11)

**Problem.** The solo scouting pilot (#124) seeded report noise from `state.seed`, which every online pull carries (and which online is only `Date.now() % 100_000`), so a client could subtract the noise and read a scouted prospect's hidden rating; the ledger of every team would have shipped in every pull; and there was no online action.

**Design.**
- **Server-held randomness.** `league_secrets(league_id, scout_salt BYTEA CHECK (octet_length = 32))`, outside the league document. Noise is `HMAC-SHA256(salt, "year|prospect|basic")` turned into a standard normal (`online/src/scouting.ts`), a pure function of (salt, year, prospect): a retry, a restart, or a second team reading the same prospect gets the same report. Reports stay the same number for every team (as measured in the pilot); privacy comes from ledger isolation. The shared rules take the draw through a provider seam (`setScoutingProvider` in `ui-source/src/state/scouting.ts`); with no provider (solo, and any test outside a league transaction) the draw is the seed-derived one, so solo reports and the flag-off goldens are unchanged.
- **Where the secret lives in a request.** `withLeagueLocked` reads (and, once, creates) the salt under the league's row lock, only for leagues that opted in, and keeps it in an `AsyncLocalStorage` scope for the whole action, so the CPU teams buying their reports as a draft opens use it too. If it cannot be produced the move is refused with a 503 "Online scouting is unavailable" and nothing is changed; a connection failure keeps its existing "not saved" handling.
- **Switches, all server-side.** `ONLINE_SCOUTING` (allowed unless set to `0`) and `config.scouting` (the league's own opt-in, off unless chosen), which can only be set when the league is created (`createOnlineLeague`; `cleanConfigPatch` has no such key, so an existing league cannot gain it). With either missing there is no ledger, CPU teams buy nothing, the action refuses, the view carries none. The lobby offers the setting only where `GET /features` says the server has it.
- **Action.** `POST /leagues/:id/actions/scout` `{prospectIds}` or `{needs: true}`. The team is the seat's, never the request's. Ids are deduplicated and taken in request order; the answer lists `purchased`, `owned` and `refused` (with a reason) and `left`. Partial batches are fine. A request that buys nothing is `unchanged` (rolled back, version untouched, no event); a purchase bumps the version. Budget is counted from the ledger inside the row lock, so parallel requests cannot overspend.
- **Views.** `GET /leagues/:id` is the only response that carries the league document; action responses are `{ok, version, ...}`. `applyScoutingView` keeps the viewer's own team's reports only, only in `offseasonDraft` with a rookie draft open; a commissioner without a team or an unclaimed seat gets none. The mask on a prospect's true rating moved into `privacyView.ts`.
- **Client merge.** The store merges a pulled league over its own, so a missing `scouting` key kept the old ledger. `asViewer` now always writes the key (undefined when the server sent none).
- **Clearing.** `signAiDraftPicks` (unchanged) and now `onStageEntered` when leaving `offseasonDraft` delete the ledger; the view also hides it outside the open rookie draft.
- **Existing saves.** Additive table; no row for a league that never opted in; no migration of any document. Solo saves keep their stored reports.

**Not changed.** Engine, ratings, report accuracy and prices, the solo store action, CPU budgets, the draft's results with the flag off.

## The browser engine is the default for new solo dynasties (issue #74, Phase 5b, 2026-11)

**Owner decisions (2026-11-20), implemented here.** (1) Engine-backed saves record the engine build; a save is never advanced on a different build without explaining the upgrade and getting confirmation; an unavailable older bundle is said so plainly. (2) The first alpha targets Chrome and Edge; Firefox and Safari are stated to be unverified; missing worker capabilities give an actionable error; a real-phone check belongs in alpha readiness (the alpha-readiness session owns that doc). (3) `/schedule` uses the corrected generator (#129) and stays in the real-browser parity tests; saves keep their stored schedules, new leagues and future rollovers use the corrected generator. (4) Existing Mock dynasties stay on their saved simulator; the browser engine is the default for *newly created* solo dynasties; any conversion of an existing dynasty is a separate explicit action after the alpha. (5) Copy says solo games run in the browser and download the engine on first use, shows progress and Retry guidance, drops the adapter instructions, and keeps the selected simulator visible in League Settings.

**Which engine answers.** `browserEngineEnabled()` (`sim/engineWorker/transport.ts`) is now true wherever there is a page (a `window` and a `document`). `?engine=adapter` or `localStorage["nfl-sim.browser-engine"]="0"` choose the local adapter (how the engine is developed against); `?engine=browser` / `"1"` choose the browser engine explicitly. With no page (unit tests, headless tools) the adapter path stands, so no test or tool changed. `engineTransport()` sends each request to the Web Worker; **only on localhost/127.0.0.1** it falls back to the local adapter when the browser engine cannot start (a dev server has no `sim-engine/` files), and then the browser engine's own error is what is shown if both fail. A deployed page never probes the adapter, which also avoids the browser's local-network permission prompt. The dev loop is unchanged in effect: `npm run dev` + `npm run server` works with no flag.

**What is recorded.** `LeagueState.simEngineVersion` (optional): the manifest's `engineVersion` (a hash of the worker and artifact bundles and the pool), set when a dynasty is created on the browser engine and replaced only when the player confirms an upgrade. It is additive and optional, so `CURRENT_SAVE_VERSION` is unchanged and old saves load as they did. Not set on Mock dynasties, nor on a dynasty built against the local adapter (which cannot name its engine).

**Upgrade rule (`engineVersionAllows`, in `engineStep`, so every move that calls the engine passes it: a week, a playoff round, the season rollover, bracket seeding, fast-forward).**
- Mock dynasty: never asks which engine is loaded.
- Recorded build equals the loading one: straight through.
- Recorded build differs: nothing is played or changed; `AppShell` shows `engine-upgrade` (from/to, "the older engine isn't available any more", games already played keep their results, the schedule is unchanged, play-by-play of earlier games may no longer match) with "Upgrade the engine". Confirming records the new build. The Game Day readiness gate then makes the held move again by itself (`ReadinessGate` watches the hold exactly as it watches an engine notice); a held fast-forward or "finish the week" is not retained, so the notice says to press that button again, the same convention as Retry after an engine outage (Codex review on #138; retaining and resuming those two is a possible follow-up). Older bundles are not kept, so there is no "stay on the old one"; the dialog says so rather than offering a choice that isn't there.
- **No recorded build on an engine dynasty** (every engine dynasty made before this change): the current build is recorded and the move goes ahead without a question. This is a judgement call, flagged for the owner: such a save's earlier games were played on the adapter at a build nobody recorded, so there is nothing to compare against, and asking every existing engine dynasty to "confirm an upgrade" from an unknown build would explain nothing. Say so if you would rather it asked once.
- A save that **names a build** is never carried on by an engine that cannot be named: on localhost, if the browser engine cannot start and only the local adapter answers, the move is held with the browser engine's error (Codex review on #138). The same holds for the request itself: the adapter fallback applies only to a failure to *start* the engine, before it has ever answered in the page (a worker that was already running when the request was made, or that crashes later, is an error to show, never replayed on the adapter) (second Codex finding on #138). A save with no recorded build still goes through the adapter fallback at start-up, and `?engine=adapter` (the developer choosing the adapter outright) is not held.
- The engine cannot start (offline on first use, unsupported browser): the usual `engine-unavailable` notice with the browser engine's own advice and Retry; the save is untouched.
- Starting a new dynasty or restoring a backup drops any hold, like the engine notice.

**Why every engine build change asks.** `engineVersion` hashes the bundles, so a rebuild with identical output (a refactor) asks too. A `compat` number that changes only when outputs change would avoid that. It is deliberately left for later: it would need a way to prove a build is output-identical on every saved seed, and asking too often is the safe side of that mistake. A page-only deploy does not change the engine files and so does not ask.

**Browser support.** `sim/engineWorker/support.ts`: Chrome and Edge (V8) are the checked browsers; Firefox, Safari, anything on iOS are named unverified (League Settings shows a note; How It Works says so) but not blocked. A browser lacking Web Workers, worker scripts from memory, Cache Storage or `crypto.subtle` (the last two need an https page) gets an `unsupported` error naming what is missing and pointing to Chrome or Edge, through the same Retry notice. Not verified: any non-V8 browser, any real phone (alpha readiness).

**Copy.** How It Works (the simulator section rewritten), the Mock banner (no adapter instructions; says a dynasty never changes simulator), the game-day "no play-by-play" line (now says why, by simulator), the game-plan preview error, a "Simulator" row in League Settings (solo only: the simulator, the build, the unverified-browser note), and download progress (`EngineProgressLine`: in the "Creating solo league" dialog and as a status line wherever the engine is first started).

**e2e.** The e2e contexts choose the adapter (`localStorage["nfl-sim.browser-engine"]="0"`, `support/test.ts`) because those specs were written against the Mock and the UI build they run on has no engine files; they behave as before. `browser-engine-default.spec.ts` removes that choice and covers the default: a new dynasty built on the engine with its build recorded, the upgrade hold and confirmation, an unrecorded build, a Mock dynasty, and an unsupported browser.

**A replacement league does not inherit the dynasty's engine fields** (Codex finding on #138, extended at the owner's request). A whole league handed to `useStore.setState` (a restored backup, a kept-dynasty swap, an online league) merges over the one in the store, so a key it does not name used to be silently kept from that dynasty. `withLeagueEngineFields`, beside `withLeagueCapFields`, now names both engine fields as unset when the incoming league lacks them: no `simEngineVersion` means none, and no `simEngine` means the established legacy default, `engineOf`'s inference from the save's own games (weather on a played game: the engine; played games without weather: the Mock; nothing played: undecided, which asks before it plays), exactly as when such a save is loaded. A save that names them keeps them. Tests restore an unversioned legacy save over a browser-engine dynasty (both inferences) and a versioned engine save over a Mock dynasty, and compare the schedule and results with the backup's. (This also fixes a restored save without `simEngine` inheriting the previous dynasty's simulator, which predates this change.)

**Accepted by the owner (2026-11-21):** an engine dynasty with no recorded build is stamped with the current build on its first move without a question; and a held fast-forward or "finish the week" needs another press of that button after the upgrade is confirmed, with the explanatory notice as it is.

## Real NFL players are the default roster source (2026-12)

New leagues, solo and online, start from the shipped real-player pool; **Fictional players** (League DNA, optionally
era-leaned) is an explicit choice at creation. The stored value for the real pool stays `playerPool: "legacy"` so existing
saves and online leagues read unchanged; the UI calls it "Real NFL players". `DEFAULT_CONFIG.playerPool = "legacy"`.

- **Existing leagues.** A config with no `playerPool` predates the field. It is read, never rewritten: a DNA record means
  fictional, none means real (`playerPoolOf`, `universeOf(config, hasDna)`). `createLeague` reads the field only at
  creation, so no load, restore or setup change regenerates players.
- **Era-only requests.** `{ leagueEra }` with no roster source was a valid fictional league before this change, so
  creating still reads it as fictional. An explicit `legacy` with an era is refused. Neither field means real players.
- **Pool freshness.** `pool-2026.json` has no season field. It is a hand-reviewed pass over the generated 2025 pool
  (2026-09-08 entry above): 2025 rookies at zero years, no 2026 draftees, Parsons on GB. It is a 2025-season snapshot, not a
  current roster; a current-player refresh is an outstanding requirement (authored ratings must be edited through
  `pool:export-csv` / `pool:import-csv`, never regenerated). Pinned by `poolProvenance.test.ts`.

## Music styles (ui-source/src/audio)

Seven selectable arrangements (gym, major, chant, grunge, country, epic, emo) of the existing synthesized score, all speaking the
same chant lines (`chants.ts`, one `LINES` table plus an `ANYTIME` pool, drawn from a no-repeat shuffled bag; a style changes only pitch,
rate and volume of delivery). `gym` is the original workout-rock scheduler,
unchanged; `major`, `chant` (a four-part organ hymn through a hall reverb), `grunge`, `country` (bluegrass; id kept so saved prefs still match) live in
`arrangements.ts`. **Default: `epic`, by owner decision** (a five-minute build on a run clock that survives mood changes; the old default was
`gym`'s music). Stored as `style` in the existing per-device `nfl-sim-ui.audio`
localStorage key, never in a league save; unknown values fall back to the
default. No audio files, services, credentials or costs. Per-style `trim`
loudness-matches styles; switching reuses the director's crossfade.

### Epic build: reset, cues, ceiling, mute (music styles follow-up)

- **Cycle.** The epic build is 300 s (`EPIC_BUILD_SECONDS`) followed by a 20 s
  release (`EPIC_RELEASE_SECONDS`), 320 s in all: brass leaves first, the choir
  last, and the level eases to exactly the opening level, so the restart is on
  a sound already playing instead of a cut. Layers ease in and out per note
  rather than switching. The build clock (`MusicDirector.runTime`) counts only
  music actually scheduled, survives mood changes, mute/unmute and a freeze, and
  resets only when the style changes (documented: epic -> other -> epic
  restarts the build).
- **Register.** Pedal, chords and timpani had been written below the range of
  most speakers (the pedal near 18 Hz, the timpani near 9 Hz): inaudible and
  wasting headroom. They now sit at D1/D2 with a second timpani partial.
- **Cues.** A cue ducks the music (a fraction of the *player's* music volume,
  per cue, released by timer) only when effects are audible; chants use the same
  mechanism. Nothing changes the effects level or the system volume.
- **Ceiling.** After the glue compressor the output goes through a soft ceiling
  (`softCeiling`, a 4x-oversampled waveshaper: identity below -6 dBFS, ceiling
  about -1.6 dBFS). A second compressor was tried and rejected: Web Audio
  compressors add makeup gain, which made the mix louder and no safer.
- **Mute.** Muting fades the master down and suspends the context 0.8 s later
  (no mid-wave cut); an unmute inside that window cancels the suspend. A context
  the browser suspends re-arms resume on the next gesture. A late bar is skipped
  (never played as a burst of past-dated notes) and a hidden tab schedules 3 s
  ahead.

## Contract moves may not erase an obligation (December 2026 core audit)

"Nothing is cut for free" held for releases, trims and demotions but not for four neighbouring moves. Tests: `extensionObligations.test.ts`,
`online/test/practice-squad-lock.test.ts`.

- **Extension.** `applyExtension` overwrote `guaranteed` with the new offer's, so a one-year extension turned $70M owed on release into $13.2M.
  An unpaid guarantee now carries (a new deal can add to it, not lower it) and `extendContract` refuses a deal too small to hold it.
  CPU re-signings are in the last contract year, where the season's pay-down leaves the same guarantee as before.
- **Restructured deal without a split, then extended.** The old proration was copied onto each new year whatever their number, so a one-year
  extension erased two thirds of the deferred money and a five-year one invented more. The total still owed is spread over the new years, and
  the deal gets a persisted split.
- **Extension cap check.** Counts the tender of another player already tagged, as the tag and option checks do.
- **Practice squad.** A GM cannot demote below a positional minimum (the rule a release has; the staff then filled the hole with the best free
  agent at the minimum). Demotion and promotion are refused by the league server while a block is being revealed, as the screen already
  showed. A man extended while on the squad keeps that deal when promoted, and its later years count as commitments.
- **Inbox.** The "over the cap" line uses contracts plus dead money, the figure the check-in gate uses.

Unchanged, for the owner to decide: the rollover pays the finished season's hit out of a new extension's guarantee; restructuring salary that was
already guaranteed raises the guarantee; retirement voids what is left of a deal.

## Blocks are played week by week, ahead of the transaction that commits them (December 2026)

A block of games used to be one job inside the advance transaction. On a host with a tenth of a CPU (Render's free size, which is what
the league has to run on) a block did not fit the 120 s limit: nothing was saved, and the next press did the same again. Measured there,
the football is about ten seconds a week, so the unit of work is now a week. (`online/src/stepCore.ts`, `stepRunner.ts`; tests
`step-core`, `step-db`, `step-http`.)

- **Same games.** `simulateBlock` carries nothing between weeks but the document. A block in pieces, through the saved form after each,
  is byte for byte the block played whole.
- **Still one commit.** The transaction that needs a block nobody has played rolls back and lets go of the league. The weeks are played
  and kept in `block_runs`; then the same action runs again under the lock and commits the whole block if the fingerprint of its inputs
  is the one that was played. Two misses and the block is simulated in the transaction, as before.
- **The league is sealed meanwhile.** A change to a simulation input is refused (423) until the games are done. Before, it waited behind
  the lock. Watching results, pausing and reading go on. Bets and fantasy moves are not simulation inputs and are not refused; nothing
  they could use is visible.
- **A stopped server costs a week.** Background preparation saves to the same row. A press under way is kept with it and finished by the
  next server, through the same checks as a new one: at start-up after a polite stop, within about two and a half minutes after a kill
  (a 90 s seal, then the minute sweep).
- **A press is answered within 15 s**, with progress if the games are still being played. Everyone sees which week it is, never a result.
- **Postseason rounds are played this way after the press.** They are still not prepared in advance.

Not chosen: longer time limits (the work was still lost whenever the host restarted or slept), and committing weeks as they finish (a
half-played block would be visible, and its inputs could change in the middle).
