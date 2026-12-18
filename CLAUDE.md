# CLAUDE.md

Project guide for the NFL franchise sim. Read `README.md` for the product
vision and the 7-phase roadmap; this file is about working in the codebase.

## Supervised automation

See `docs/agent-loop.md` and `AGENTS.md`. The loop starts disabled with an empty
approved backlog. Select tasks only from human-approved requirements, publish
machine-readable plans for independent Codex review, and stop on new scope or
conflicting findings. Never merge, deploy, expose secrets, or treat roadmap prose
as permission to implement outstanding work.

## Current phase

**Phase 1 — simulation engine. Empirical build (spec `docs/engine_spec.md`)
has a working V1 end to end: Phases A–E all done at V1.** `analysis/` holds the
Python pipeline, `analysis/engine/` the headless game loop, `artifacts/` the
committed outputs the loop consumes. Done: §28 audit, 15 league-baseline
resolvers (Phase B), usage-role priors (C), player-effect calibration (D),
full-sim validation §22 (E, **16/20 within 10%** as last regenerated; the
three penalty metrics were fixed after that table was written, see below —
`docs/v16_points_gap_plan.md` took points/team-game **−11.8% → −2.0%**:
`CLOCK_SCALE` (M24 snap gaps ran long), `rz_yac` table (goal-line catch YAC),
end-of-half clock management (2-min drill / spikes / kick unit), punt
field-position bugs, RZ air-yards by goal-line distance, pick-6/scoop-6 rates,
punt-return-TD drive labeling), rating-layer validation §23 (E), penalty module §25
V1.5 + a **V1.7 global hazard calibration** (`PENALTY_HAZARD_SCALE` 1.0 → 1.22,
measured over 1,500 games: penalties −20.8% → −2.8%, penalty yards −15.7% →
+3.3%, DPI −26.7% → −6.0%) + a **V1.8 team-strength channel**
(`src/engine/team-strength.ts`, mirrored in `analysis/engine/team_strength.py`)
closing the rating layer's between-team shortfall — split offense/defense
index, `TEAM_STRENGTH_SCALE = 1.0`, `points_sd` 8.65 → 9.6–9.9 vs real 9.93,
favourite win rate 58.8% → 66–70%. §22/§23 regenerated and current: **19/20
within 10%**, `points_sd` (measured rating-layer-off, by design) the sole
miss. Full story and the numbers behind both fits in `docs/ENGINE_HANDOFF.md`),
portable resolver export + a TypeScript runtime port (`src/engine/`, runs
on `artifacts/**/portable/*.json`, no Python). Residual-variance anchors use the
wide 2018–2025 window + team-season units; §13.6 joint-calibration harness
(`26_joint_calibration.py`) run — layer is emergently sound (margin widens,
points −0.8±0.4/team-game, no βᵢ change).

**A1 (real season) is in** — `src/engine/{nfl-structure,schedule,standings,
playoffs,clinch,report}.ts` + `simulateNflSeason` / `simulateFranchise` in
`season.ts`: the current 17-game schedule formula with **the real
division-rotation cycles anchored to the published 2023–2026 pairings** (so
`year: 2026`, the default, reproduces the actual 2026 slate and later years
roll forward), byes confined to weeks 5–14, `TRADE_DEADLINE_WEEK`/
`BYE_WEEK_RANGE` constants, the full NFL standings tiebreaker chain, 7-seed
conference seeding, the 14-team playoff bracket through the Super Bowl, and a
conservative clinch/elimination tracker (`docs/decisions.md` → A1).
`npm run season` prints a full season / bracket; `--through W` prints
standings + clinch tags as of week W. For an interactive UI there's a
week-by-week loop (`startSeason` → `playWeek` → `finishSeason`, plus
`progressStandings` / `progressClinches` / `remainingOpponents` /
`boxScoreFor` / `playoffPicture`) and a matching round-by-round playoff
stepper (`startPlayoffs` → `playPlayoffRound` → `finishPlayoffs`). Both step functions are pure and
byte-identical to their one-shot equivalents (`simulateNflSeason` /
`simulatePlayoffs`); `serde.ts` saves/loads the progress states with a
version + shape check. `Roster` also takes an optional **depth order** (position -> player ids)
so a franchise UI's hand-set lineup reaches the sim; omitting it sorts by
`overall` exactly as before, so every validation path is byte-identical, and
like roster injection it is TS/adapter-only surface with no Python mirror.
A **coaching layer** (`staff.ts` / `staff-shift.ts` /
`staff-data.ts`, mirrored in `analysis/engine/staff*.py`) adds subtle HC/OC/DC
effects on top of the player ratings — `simulateGame(…, {homeStaff, awayStaff})`,
default ON in the season sims with the 32 authored v0 staffs; a
`leagueAverageStaff` is exactly zero (see `docs/decisions.md` → A1 add-on). Headless + deterministic; round-robin `simulateSeason`
stays as the pool-free guard.

**Synergy (`src/engine/synergy.ts`) makes position groups more than their
average** — superadditive complete units, weak links that cost more than
their share, two great edge rushers worth >2× one, QB × each receiver both
ways, and one cross-team term (this rush vs that line's protection) feeding
sacks, completions and interceptions. It also gives the offensive line its
missing effect on the run game. Centred on the reference depth charts and
tanh-capped per channel, so league averages don't move (points/team-game
20.45 → 20.44) while the spread lands on real (points sd 9.90 vs 9.93). TS
only; calibration and unit/matchup experiments in `analysis/33_synergy.ts`,
the story in `docs/decisions.md` → Synergy. Playoff games now take the
franchise rosters too (`withPlayoffRosters` in `playoffs.ts`) — they used to
fall back to the reference NFL teams.

**The 2026-10 realism pass** (`docs/decisions.md` → The 2026-10 realism
pass) added a rotating defensive front, blitz × personnel, venue weather
(`weather.ts`; every franchise game and replay passes `weatherFor(...)`, so
pass it from any new call site too), per-channel league calibration, and
`test/engine-realism.test.ts` as the guard. A practice-squad player is
`nfl_team = "PS:<team>"` (`state/practiceSquad.ts`): every roster, cap and
game filter by `nfl_team === team` excludes him by design.

**Phases 2-6 are built on top of this.** `ui-source/` is the franchise UI (a
complete single-player dynasty, React + Vite); `server/` is the stateless
adapter that lets it play real engine games; `online/` is a league server with
Postgres, accounts and asynchronous multi-GM play. See the top-level
`README.md` for where each part stands and `online/README.md` for the
multiplayer design.

**The off-field circuit redesign is done** (`docs/REDESIGN_CHANGE_LOG.md`, all
thirteen changes). The shape to know before touching anything in `online/` or
`ui-source/src/state/`:

- **Football is simulated once, at a checkpoint, and revealed afterwards.** A
  *block* runs from one checkpoint to the next thing that could change its
  inputs — which is why the regular season is two blocks either side of the
  trade deadline. `ui-source/src/state/revealBlocks.ts` defines them;
  `reveal.ts` holds each GM's own markers. **`visibleGames` and
  `visibleBracket` are load-bearing**: anything that reads `state.games` or
  `state.bracket` directly will show a GM a result they have not watched.
- **Reveals do not move `state.week`.** A preseason watched to the end still
  reads week 1. Ask `currentBlock`, not the week.
- **Play-by-play is not stored.** It is rebuilt from the game's seed plus the
  saved `sidelined` list (`online/src/blocks.ts`, `regenerateBroadcast`).
- **The turn-based events** (coaching draft, both free-agency periods, the
  trade deadline, the rookie draft) are one order, one turn, one thing at a
  time, and their CPU turns run server-side in a sweep.
- **Illegality is deliberate** at the trade deadline, the rookie draft and
  both free-agency periods — cap, roster limit and positional minimums are all
  allowed to break there and are enforced at reconciliation.

**Talent impact** (`LeagueConfig.talentImpact`, `state/talentImpact.ts`) is
the engine's `talentScale` game option: it multiplies every roster-driven
shift (rating families, team strength, synergy) and leaves home field and
coaching alone. Realistic 1.0 is the validated engine, byte-identical;
Amplified 1.5 (the new-league default) and Extreme 2.0 make the favourite
win 72% / 79% instead of 67%, with scoring levels flat. It is passed on
*every* simulation and replay — adapter week sims, both playoff endpoints,
the viewer broadcast, and online's block/simulate/broadcast calls — because
a replay at a different scale is a different game. Saves without it play
Realistic.

**League formats** (`ui-source/src/state/leagueFormat.ts`). `nfl` is the
32-team game. `humansOnly` is just the GMs' teams, padded with CPU teams to
an even count of at least four, playing whole round robins nearest 17 games
(venue alternating each meeting) and a single-bracket playoff for the top
half rounded up to a power of two. The other franchises are deleted when
setup closes (`formHumansOnlyLeague`, from both the local store's
`applyStageEntry` and online's `onStageEntered`). Season length and the
deadline week come from `seasonShape(state)` — never the old 3/18/9
constants, which remain only as the NFL shape. Brackets carry `format` /
`rounds`; step rounds with `bracketRounds(b)` and label them with
`roundLabelFor`, never `ROUND_ORDER` / `ROUND_LABEL` directly.
`humansOnlyLeague.test.ts` (local) and `online/test/humans-only-circuit.test.ts`
(three human GMs) play a whole year each.

`online/test/full-circuit.test.ts` walks a whole season by pressing the
buttons the screens press. Run it after changing any stage wiring; it is what
catches a league that cannot leave a stage.

**Three CPU-behavior layers sit on top of the shared evaluators, and are
deliberately orthogonal to each other:**

- **AI GM Season Strategy** (`ui-source/src/state/aiStrategy.ts`) answers
  "what kind of roster does this GM want?" Eight strategies
  (balanced/offense-heavy/defense-heavy/pass-heavy/run-heavy/high-floor/
  high-ceiling/trenches-first) belong to a **GM**, not a team
  (`state/aiGms.ts`): `LeagueState.aiGms` holds named CPU GMs, more of them
  than CPU teams, each with a strategy and a skill; fired ones wait in a pool.
  A person picks theirs at team select (`Gm.strategy`, private). Read it with
  `strategyOf(state, team)`, never `strategyFor` (the old hash, kept only as
  the fallback for a league that has no GMs yet). Wired into the draft, coaching draft,
  free agency, AI trade offers/acceptance, and Training Camp focus as a
  small bounded bonus on top of the base evaluator.
- **AI Difficulty** (`ui-source/src/state/aiDifficulty.ts`) answers "how
  well does it search for and evaluate the options?" — never a rules/rating/
  cap change. Four levels (casual/standard/competitive/expert) via
  `LeagueConfig.difficulty` (each CPU GM's skill is a bell-curve draw around the level, `difficultyFor(state, team)`) (a field that predates this and was previously
  wired to nothing), controlling candidate-search depth, deterministic score
  noise, need-awareness, and FA chase-ceiling/rebid discipline. Same
  integration points as strategy, applied first in the pipeline (base value →
  difficulty's search/noise limits → strategy preference → hard constraints).
  A fifth level, **Master**, is Expert's search with a better evaluator and
  still no advantages: `state/unitValue.ts` values players in measured points
  of margin (`analysis/38_unit_links.ts` — per-unit value on this
  engine, e.g. QB, OL, CB, EDGE lead, K/P ≈ 0, OLB not a lineup slot), by unit with
  weak-link weighting and value over replacement, in the draft and free
  agency; it also never accepts a trade that loses value. Measured against
  Expert-built rosters from the same draft slot (`online/test/ai-master.test.ts`):
  49–51% / +0.1–0.2 margin at both settings after the 2026-10 engine pass
  (rotation, weather, RB share), which is inside the benchmark's own noise
  (a 320-game margin has a standard error of ~0.8). The earlier "+1.7" was
  mostly noise too, so treat Master as Expert's equal with a sounder evaluator. The honest ceiling for
  a rules-abiding CPU — the user chose that over giving it an edge.
- **The Hooded Figure catch-up mechanic**
  (`ui-source/src/state/hoodedFigure.ts`) is unrelated to either: a rare,
  dark-comedy offer for a *human* team that's counted as the league's losing
  franchise two seasons running. It adds two stages to the season flow —
  `hoodedFigureEncounter` (right after Training Camp results, before the
  depth chart) and `leagueDevelopments` (a league-wide reveal screen, after
  preseason is simulated and before the regular season starts) — see
  `stageMachine.ts`'s `resolveTransition`. Fully deterministic once a payment
  is submitted: thresholds, the swindle roll, the positive/negative branch,
  the specific event and its target are all seeded from
  `teamCode|season|payment`, so nothing about a reload can change the
  outcome. Replaced an older, never-actually-wired Training Camp
  "investment"/`oddsMultiplier` system, which is gone.

All three are covered by their own acceptance-test files
(`aiStrategy.test.ts`, `aiDifficulty.test.ts`, `hoodedFigure.test.ts`) keyed
to their source specs' own numbered acceptance lists.

`analysis/30_win_probability.ts` is TypeScript rather than Python because it
measures the TS engine: what a rating gap is worth, over 47,616 simulated
games — and, incidentally, that the engine has no home-field advantage
(`docs/decisions.md` → OQ-10). The draft-outcome fit behind
`ui-source/src/sim/draft-outcomes.ts` is the other measurement of this kind.

Engine toolchain split: the §28 audit is TypeScript (`analysis/00_schema_audit.ts`,
`hyparquet`); everything from Phase B on is Python (scikit-learn) in
`analysis/.venv` — see `analysis/README.md`. `data/*.parquet` is git-ignored.
The V1 engine runs in Python (loads joblib directly); `src/` is still the
schema/pool layer and the eventual TS runtime.

## Stack

- TypeScript, ESM (`"type": "module"`), Node >= 22, `NodeNext` resolution.
- Runtime validation: **zod**. The zod schema in `src/schema/player.ts` is the
  single source of truth for the player shape — TS types are `z.infer`'d from
  it, never hand-declared alongside it.
- Test runner: **vitest**.
- `tsx` runs TS directly (no build step needed for dev).
- Relative imports use the `.js` extension (NodeNext requirement) even though
  the files are `.ts`.

## Commands

```bash
npm install           # once
npm test              # vitest run
npm run typecheck     # tsc, strict, no emit
npm run validate:data # validate data/players_sample.json against the schema
npm run validate:pool # validate the active pool (generated pool if present)
npm run generate:pool -- --season 2025    # build a full pool from nflverse data
npm run pool:export-csv                   # active pool -> data/players.local.csv (editable)
npm run pool:import-csv -- <in.csv> [out] # edited csv -> pool json
npm run import:madden -- <csv> [out] [--season Y]   # alt: existing Madden CSV
npm run analysis:audit                    # spec §28 schema audit -> artifacts/
npm run sim-worker:build                  # the browser simulation engine -> dist/sim-engine (worker, artifacts, pool, manifest)
npm --prefix ui-source run sim-engine     # the same, into ui-source/public/sim-engine (what the UI build and Render run)
node scripts/verify-sim-engine-dist.mjs ui-source/dist   # runs a built UI's engine in real Chromium (issue #74 Phase 4)
npm start             # loads + prints the active pool
npm run season -- --seed 1 --year 2026 [--seasons K] [--compact] [--through W] [--picture W] [--box KC@BUF] [--staff KC] [--no-staff]  # season/franchise; --through=standings+clinch, --picture=seeds+in-hunt, --box=one game, --staff=coaching card
# The three test projects (each has its own config; run from the repo root)
npm test                                  # engine: test/**  (41 files)
npm run typecheck                         # engine typecheck
npm --prefix ui-source run test           # UI: ui-source/src/**  (~116 files)
npm --prefix ui-source run typecheck      # UI typecheck = tsc -b (NEVER `tsc -p .`, it passes vacuously)
npm --prefix ui-source run build          # UI production build (also what CI runs)
npm run online:test                       # online server: online/test/**  (~58 files; database suites need a database)
npm run online:typecheck                  # online typecheck
npx vitest run test/engine-realism.test.ts                      # one engine file
npm --prefix ui-source run test -- src/state/stageMachine.test.ts   # one UI file
npx vitest run --root online test/passing-volume.test.ts        # one online file
STATS_SEEDS=12 npx vitest run --root online test/passing-volume.test.ts   # deeper statistics check (12 leagues, ~90 s)
npm run online:db                         # a local PostgreSQL (PGlite) on :5433, see "Database tests" below
```

## Testing, CI and working safely

**What CI runs** (`.github/workflows/deploy-render.yml`): on every pull request into `master`
and every push to `master`, the `test` job: engine typecheck, online typecheck, UI build,
`npm test`, the UI tests, `npm run online:test` against a Postgres 16 service
(`DATABASE_URL` set, and `CI=true`, which GitHub sets). About 5-7 minutes. The workflow
also has a manual `workflow_dispatch` trigger. The `deploy` job runs for any run on `master`
that is not a pull request, so **both a push to `master` and a manual `workflow_dispatch` run
on `master` deploy** both Render services and then verify both serve the exact commit; on a
pull request `deploy` is skipped, and a manual run on any other branch does not deploy. Not in CI: lint (ESLint is not installed),
`franchise:stress`, `ai-strategy:validate`, `analysis/39_league_metrics.ts`, `STATS_SEEDS=12`.
`master` is protected by a ruleset: changes arrive by pull request and the `test` check must
pass. **Local results are not CI.** Say which one a result came from; CI is the authority.

**Database tests.** About a dozen online suites (`concurrency`, `lobby`, `vacate-*`,
`result-visibility`, ...) need PostgreSQL.

- The schema is applied **once**, before any test file starts, by `online/test/globalSetup.ts`
  (registered in `online/vitest.config.ts`). A suite never applies it: it calls
  `prepareDatabase(pool)` from `online/test/requireDatabase.ts`, which only connects and checks
  the schema is there. `online/test/no-schema-in-suites.test.ts` fails if a suite runs schema
  DDL or `migrate()`. (Two suites applying it at once deadlocked in CI: `schema.sql` is one
  transaction, and its `ALTER TABLE leagues` needs an exclusive lock.)
- With `CI` or `REQUIRE_DATABASE` set, a database suite that cannot get a database **fails**,
  with the underlying error (code, step, worker; credentials scrubbed). Without them it skips,
  and the test name says so. A skipped database test is not a passed one: report it as skipped.
- Local run: `npm run online:db`, then, in another terminal,
  `DATABASE_URL=postgres://postgres@localhost:5433/postgres DB_POOL_MAX=1 CI=true npx vitest run --root online --no-file-parallelism <files>`.
- **PGlite is not CI's PostgreSQL.** It is one session behind every socket (PostgreSQL 18; CI
  runs 16), so parallel database runs tangle transactions and fail for reasons that are not
  real, and it cannot reproduce locks, deadlocks or true concurrency. Run database suites one
  at a time locally, and treat anything about concurrency as unverified until CI has run it.

**Statistical tests** (`online/test/passing-volume.test.ts`) compare league averages with a
baseline measured on 24 separate leagues (seeds 101-124) using standard-error bands. Seeds in
the baseline must never be test seeds (a test enforces it). If a deliberate engine change moves
the averages, re-measure the baseline on those seeds and update it in the same commit.

**Which checks, after which change.** `typecheck` (a few seconds) after any edit; the tests
that import the changed file next; the full suites before pushing a risky change; CI before
merging. A change to the engine, the draft/free-agency/stage rules, `online/src`, the schema,
or the CI/deploy configuration is risky. Do not run the full suites after every edit.

**Worktrees.** Claude and Codex can share one checkout, and another session may switch its
branch under you. Check `git branch --show-current` before editing. If it is not your branch,
do not switch it: `git worktree add <scratch-dir>/wt-name <branch>`, junction (or install)
`node_modules` for the root and `ui-source`, and remove the junctions (not their targets)
before `git worktree remove`. Leftover `.git/worktrees/*` folders that cannot be deleted are
harmless. Commit with `git commit -F <file>` (PowerShell splits `-m` messages containing
double quotes), and never stage scratch files (`_*.test.ts`, `online/dev/_*`).

**Approval.** Never merge, deploy, force-push, or run a workflow by hand without being asked.
Production code, the schema or migrations, simulation balance or ratings, CI/deploy
configuration and dependencies need explicit approval for each change.

## Layout

```
docs/       prose specs (player_schema.md is the human version of the zod schema)
data/       players_sample.json (committed, 8 players);
            players.local.json (git-ignored) is the generated full pool, preferred when present
src/schema/ zod schemas + inferred types  ← source of truth for data shapes
src/model/  positions.ts (per-position priors), ratings.ts (heuristic ratings model)
src/data/   csv.ts, players.ts (load/validate), generate-pool.ts (nflverse -> pool),
            pool-csv.ts (pool <-> editable CSV), madden.ts (alt CSV importer)
src/engine/ TS simulation engine — port of analysis/engine/ (roster, ratings,
            rng, loaders, sim + the two portable-model evaluators) plus the A1
            season layer: nfl-structure, schedule, standings, playoffs, season
            (round-robin guard + simulateNflSeason). Runs on the committed
            artifacts/**/portable/*.json; no Python at runtime.
test/       vitest specs, mirror src/ layout
analysis/   empirical modeling pipeline (see analysis/README.md); lib/ + 00_schema_audit.ts
artifacts/  committed pipeline outputs the runtime engine loads (schema/, ratings/, later models/)
docs/       engine_spec.md is the full engine build contract
```

## Player pool

- `loadPlayerPool()` / `resolveDefaultPoolPath()` prefer `data/players.local.json`,
  falling back to the committed sample. Tests that assert on the sample pass
  `SAMPLE_POOL_PATH` explicitly so a generated pool does not break them.
- `generate:pool` builds a pool from nflverse roster facts plus the
  `src/model/` heuristic ratings, deterministic per `--seed`. It is how the
  committed pool was first built and is still the way to pick up a new
  season's rosters — but see the warning below before copying its output over
  `ui-source/src/data/pool-2026.json`, whose ratings are authored.
  Network I/O lives only in `fetch*Csv` / `loadPerfSignal`; the row->player
  logic (`buildPoolFromRosterRows`, `aggregateSnapCounts`, `buildPlayer`) is
  pure and unit-tested with inline fixtures.
- Never commit `data/*.csv` or `data/*.local.json`. The CSV path is only for a
  user-supplied Madden export (EA's data — local use, not redistribution);
  generated pools are just large and regenerable.
- The exception is `ui-source/src/data/pool-2026.json`, which **is** committed:
  it is nflverse-derived (openly licensed real names/teams/ages, no EA data),
  and it has to ship or the deployed game invents its players. Real rosters do
  not cover this game's roster template, so `generateInitialPool` tops each
  team up with generated depth — the people you have heard of are real, the
  practice squad is not.
- **Do not regenerate the committed pool from `generate:pool` and copy it over.**
  That is how it used to be built, and the `src/model/` heuristic scores a
  player on snap share, draft capital and years survived — whether he is a
  starter with pedigree, not whether he is any good. It rated Jamal Adams 95
  (the best player in the league), Jameis Winston level with Joe Burrow, and
  Drew Lock 91, and the fantasy draft faithfully opened with a declining
  safety. The shipped pool's **ratings are authored** rather than heuristic
  output, which is the only reason the draft board reads like a draft board.
  Regenerating would quietly undo that while looking like an update.
  Edit it through `pool:export-csv` / `pool:import-csv` instead, which
  round-trips losslessly and validates every row against the schema.

## Conventions

- Keep `docs/player_schema.md` and `src/schema/player.ts` in sync; if they
  disagree, the prose doc is the intent and the code is the enforcement —
  update both in the same change.
- v0 schema is intentionally loose in spots (free-string `severity`, unknown
  attribute keys allowed unless `strictAttributes`). Tighten these only when a
  consuming system needs the guarantee, and note it in `docs/decisions.md`.
- Ratings are 0–99 integers everywhere.
- Money is plain numbers in whole dollars.

## UI design system (gameday)

The franchise UI (`ui-source/`) is converted to one design system; the redesign
prompts are retired (`docs/ui-redesign/README.md`).

- **Tokens.** `ui-source/src/design/gameday.css` defines the neutral `--gd-*`
  tokens on `:root` (paper, card, ink, mute, rule, soft, link, fonts, gap). A
  page's team colours (`--gd-team`, `--gd-accent`, `--gd-accent-text`, ...) are set
  by `GdPage` from `teamArt.gdStyle(code)`. The older page tokens (`--page`,
  `--panel`, `--ink`, ...) are still dark on `:root` because the navy sidebar and
  every dialog/overlay are still dark; inside `.gd-page` one block in
  `gameday.css` remaps them to the light palette. Do not delete that block until
  the shell and dialogs are converted. Never hard-code team colours.
- **Page shell.** Every page is `<GdPage code={team} className="...">` (extra
  `data-*` attributes pass through) with a `GameDayMasthead`; never a hand-built
  `<div className="gd"><div className="gd-page">`.
- **Blocks.** `design/gameday-blocks.css` (stat strip `.ticker`/`.stat`,
  `.ui-surface`, `.stbl`, `.gd-tabbed`, meters). Buttons: `.gd-btn` (`.gd-go`
  primary, `.gd-cut` destructive); every `.btn-primary` in a `.gd` page takes the
  accent. Notice links use `--gd-link`.
- **Shared files.** Treat `src/design/*` as shared: additive, small, one change
  per PR. New screen-only rules go in the screen's own css file.
- **Dead CSS.** Before deleting a rule, search the class in `src`, `e2e` and
  `e2e-audit`, including classes built at runtime (`'decision-' + kind`,
  `"ui-meter--" + tone`).
- **Verification matrix.** `npm run audit:visual` (PR #92 harness,
  `e2e-audit/`) captures every route at 1440/390/320; narrow it with
  `AUDIT_TEAMS`, `AUDIT_VIEWPORTS`, `AUDIT_CONDITIONS=reduced-motion`,
  `AUDIT_OUT`. Compare before/after PNGs pixel by pixel; a difference must be
  zero or documented. Also `npm --prefix ui-source run typecheck`, the UI
  tests, and `npm run e2e`.
- **Photo credit.** Stadium photos need their visible credit line
  (`teamArt.ts`); never remove it.
- **Pinned data.** `ui-source/src/data/teams.ts` and `pool-2026.json` feed the
  e2e fixture hashes: editing either changes every fixture.
- **Dev screens.** `/gallery` and `/visual-lab` (dev builds only) are the
  route index and the stadium lab, both on `GdPage`.

## Open design questions

Tracked in `docs/decisions.md` — the "figure out later" list from the spec
(attribute→overall weighting, scheme-fit modifiers, trade value, FA demand,
aging curves, injury severity vocabulary). OQ-1 (pool sourcing) is done:
`generate:pool` builds the pool from nflverse facts + the `src/model/`
heuristic. The model constants there (`AGING_CURVES`, physical bases, overall
priors) are v0 placeholders feeding OQ-2/OQ-4; expect to tune them once the
sim engine exists. Revisit each question before the phase that depends on it.

## Conventions to keep

- **How It Works stays true.** `ui-source/src/state/howItWorks.ts` is the player-facing
  explanation of every system (drafts, free agency, trades, trade value, development,
  aging, injuries, recovery, the game sim, game plans, awards, unit grades, playoff odds,
  job security, coaching). When you change a mechanic, change its text in the same
  commit. Figures that exist as constants are read from them; `howItWorks.test.ts`
  pins the rest it can.
- **Check the UI with `npm run typecheck` in `ui-source/` (`tsc -b`), never `tsc -p .`**:
  the latter doesn't follow the project references and passes vacuously.
- **Verify with `wentz-verify`.** `.claude/skills/wentz-verify/` works out which checks a change
  needs from the real diff (committed, staged, unstaged and untracked files), runs them, and reports
  PASSED / FAILED / SKIPPED / NOT RUN without rounding a failure or a skip up to a pass. Start with
  `node .claude/skills/wentz-verify/select-checks.mjs`. Its results are local; GitHub CI on the
  pull request is the authority. It never pushes, merges or deploys.
