# Project state (coordination record)

Coordinator: session `session_01UpTx1snkwK4A1aiYyfcLYN` ("AGENT A: Project coordinator").
Verified 2026-12-28 (UTC). Companion files: `APPROVALS.md`, `FINDINGS.md`, `AGENT_RETIREMENT.md`.

**Goal (owner, 2026-12-28):** a **local** three-account rehearsal with both the fantasy draft and exclusive turn-based
betting, leaving production unchanged; then the smallest production-change proposal. The live playthrough stays on the
**existing** infrastructure (owner, 2026-12-27: no new Neon server, nothing that needs infrastructure not already in place).

Nothing was merged, deployed, activated or changed in production while making this record.

## Build, pull request and deployment

| Item | State | Source |
|---|---|---|
| `origin/master` | `5c9d14571683e1cdc4b479d2cbe731122e57be39` (merge of #165, design step 1) | `git ls-remote`, this session |
| Deploy of `5c9d145` | workflow run `51653928034` succeeded 2026-12-24 19:35Z; no later master push | GitHub |
| Live API | `https://wentz-2-sb-1.onrender.com/version`: commit `5c9d145`, service `srv-dak19a6k1f9s73aked20`, **`referencePlayers: 8`** | curl, this session |
| Live flags | `/features`: `{"scouting":false,"betting":false}` | curl, this session |
| Live UI | `https://wentz-2-sb-2.onrender.com` (the workflow's `DEPLOY_UI_URL`). Deploy job, 2026-12-24 20:02Z: UI and API serve the expected commit and engine `a04b7eeb75fe`. Not fetched directly since | deploy job log, run `51653928034` |
| Render plan | **Free, 0.1 CPU / 512 MB** (confirmed: owner, 2026-12-28, from direct inspection of Render) | `APPROVALS.md` |
| Render variables and start command | **unverified**; needs a separate check. Agent sessions report `BETTING_ENABLED` unset | peer reports |
| Fantasy on master | available; a commissioner turns it on per league (off by default) | `online/src/fantasy/routes.ts` |
| Betting on master | code merged (#159); off (`BETTING_ENABLED`, `BETTING_MARKETS`) | `online/src/betting/config.ts` |
| Fantasy/betting wallet rewards | off (`REWARDS_APPROVED = false`) | `online/src/economy/fantasyRewards.ts` |

### Open pull requests that matter

| PR | Purpose | Head | State |
|---|---|---|---|
| [#166](https://github.com/johnathoneverssmith-commits/Wentz_2_SB/pull/166) | Play blocks week by week so a 0.1 CPU server can finish them. New table `block_runs`; off switch `STEP_BLOCKS=off` | `86cdbcad9e739660c320e828eef4bbb175f6d70d` | ready, checks passed, **reviewed by C: conditionally ready** (decide C166-1 before betting activation), never run on Render. Merging deploys |
| [#167](https://github.com/johnathoneverssmith-commits/Wentz_2_SB/pull/167) | Fantasy and betting on by default in **new** leagues, with commissioner opt-outs. New table `league_side_games` | `eccbcab4b81aa7d06ab1ee1f05d11d65d1ce82a4` | **draft**, checks passed, review interrupted 2026-12-28 00:03Z with no verdict. Author says betting odds are uncalibrated |

Both are 0 commits behind master. Each passed CI alone. **They conflict** in `online/schema.sql` and
`.claude/skills/wentz-verify/risk-map.json` (trial merge, 2026-12-28), and have never been tested together.

Live UI and API were re-verified on 2026-12-28 by Lead 3 (`scripts/verify-deployment.mjs`: both `5c9d145`, engine
`a04b7eeb75fe`). Lead 3's gate register is `docs/audit/playthrough-gates.md` on `claude/cool-shannon-qzwiol` (`e63a45c2`);
this folder is the single record going forward.

**Status 2026-12-28 about 02:00Z:** the owner reports telling Agent B to resume, and its session is running. C has
finished the #166 review and is calibrating. Calibration baseline given to C by A, provisional: master `5c9d145` with
`ui-source/src/data/pool-2026.json` (sha256 `136d2e5e284d95edad6b32490cf98376fce97570732f6184da57c686fa4660fa`), results
labelled by pool.

**[#169](https://github.com/johnathoneverssmith-commits/Wentz_2_SB/pull/169)** (draft, `eca5accf`, Agent B): fixes F2, F3 and F7; one new table. B reports 311
tests passed, 1 skipped, locally; CI was still running when checked. It trial-merges cleanly with #166 and **conflicts
with #167** (`online/src/fantasy/store.ts`, `docs/fantasy_football.md`). **Reviewed by C: conditionally ready**, on CI green
for the merged head (CI `test` and both browser jobs passed on `ee88b3c9`; `a4521697` had failed on the database-suite list).

**Local rehearsal (B's report):** three accounts on `claude/playthrough-integ` (`a8031841`: master plus #166, #167 and
#169) passed at full CPU, including fantasy season, betting draft, server kills mid-draft and mid-block, and rollover, with
no open bets or reserved stakes left. The 0.1 CPU run was still in progress. With the full pool the server needs a memory
limit to survive 512 MB (CAP-2).

## Production-change proposal (awaiting the owner; nothing applied)

B's full version: `docs/review/agent-b/READINESS.md` on `claude/playthrough-integ` (`db56d0bc`). B reports the 3-account
season passing locally at 0.1 CPU / 512 MB with the heap cap and full pool (38 min, peak 436 MB, one run).

**Release in progress (2026-12-29 22:29Z):** the owner approved; B is merging. #169 is merged (master `1dc0297b`), its
deploy running when checked; live API still reported `5c9d145` with 8 reference players. #166 and #167 to follow. The two
server variables are the owner's to set (agents have no Render access). Nobody else merges meanwhile.

**2026-12-30 00:40Z:** release live. Master `45328b7c` (#168, #169, #166, #167); live API serves it, `/features` betting
false, fantasy true, `referencePlayers` still 8 (server variables not set). C: no-go yet, pending B's rehearsal on
`45328b7c` and the settings; C's tests on identical code passed (`docs/review/agent-c/FINAL_BUILD_CHECK.md`).

**00:47Z:** owner saved and deployed both server variables. Verified: `referencePlayers` 1987, betting false, fantasy
true. `NODE_OPTIONS` is owner-reported (not visible from outside). Outstanding: B's rehearsal, then C's go/no-go.

**01:04Z: GO** (Agent C) for the three-GM playthrough on `45328b7c`, betting off. B's final rehearsal passed (reported,
no published log). Conditions: keep `BETTING_ENABLED` unset and both server variables; first live test (Render, second
season, simultaneous GMs, rollback untested); stop and report on a crash or a stuck league; don't revert #169 once a
league exists.

**New target:** playthrough in about two weeks, with betting on if it passes. B: repeat-click protection, R167-1,
betting-window close, further rehearsals. Coordinator's subagent: pricing and fantasy payouts. C: pass bar for pricing,
then independent review.

**2026-12-30 07:40Z betting status:** not passed. Current odds (`9a894fa1`) fail C's bar for all game markets and
division winner; champion undecided. The simulating book (`ef290c89`, study only) was not confirmed on fresh seeds
(spread passed; moneyline, total, parlay narrowly missed). C: keep betting off. Owner decisions open: betting for the
playtest; merging #173/#174/#175; shop ladder (C's F1); shop vs random events; unset-lineup weekly pay.

**2026-12-30 18:30Z:** API live on `41c8bfd1` (#174, #173). The `ebf42d67` deploy failed: `NODE_OPTIONS`
(256 MB heap) also applied to the build, and vite ran out of memory. Fix, set by the owner in Render: Build Command
`env -u NODE_OPTIONS npm install` (`online/DEPLOY.md` still says `npm install`). Next: #175, then #176, #177.

**Pending, do not start yet (owner, via Agent B):** a final-build test at the hosting limit (0.1 CPU / 512 MB, heap 256,
full pool), once the merges for the playthrough have settled. Live at 19:30Z: `9cb5ce3e` (#173, #174, #175).

**2026-12-30 21:28Z betting (Agent C):** main setting, 48 fresh leagues: moneyline, spread, total, parlay clear tests
2/4/5/6. Not a bar pass yet: other talent settings, later window and test 3 pending. Markets stay off.

**2026-12-31 17:58Z:** economy work (book, league wait, shop, block fantasy pay, keep-awake, Extreme totals only) on
`e3be4b25`, reviewed by C with no open finding; local checks only, no CI, betting screen not browser-checked. If switched
on: `BETTING_MARKETS=moneyline,spread,total,parlay` (never all/future). Awaiting owner release approval.

**Agent C's final verdict** (`docs/review/agent-c/FINAL_VERDICT.md` on `claude/funny-pascal-7pz3rz`, `c3c1c9fb`), build
`9cb15f63` = master + #169 `eca5accf` + #166 `86cdbcad` + #167 `eccbcab4`: three-GM fantasy and football with betting off
**conditionally ready**; betting **blocked**; rewards **blocked**. CI passed on that build.

**A's recommendation (revised): take the tested build.** Leaving #167 out, as earlier advised, would ship a combination
nobody has tested.
1. Merge #169 (adds `betting_season_records`). Each merge deploys.
2. Merge #166 (adds `block_runs`).
3. Merge #167 with the integration branch's resolution of the fantasy conflict (adds `league_side_games`; turns fantasy on
   for new leagues). B has to push that resolution to #167 and get CI green first.
4. Before creating the league: `NODE_OPTIONS=--max-old-space-size=256` and
   `NFL_POOL_PATH=ui-source/src/data/pool-2026.json`; `BETTING_ENABLED` unset. Confirm `/version` shows the full pool.

With #167, **do not set `BETTING_ENABLED` later without fixing R167-1** (the playthrough league would get betting
mid-season). Untested: Render, a second season, GMs acting at once, rollback.

[#170](https://github.com/johnathoneverssmith-commits/Wentz_2_SB/pull/170) is B's draft **for CI only, do not merge**: the combined head (`9cb15f63`); CI passed. Rolling back #169 would bring the fantasy delete back.

Older open PRs, not on the playthrough path: #145, #137 (conflicts and plays unpressed rounds; the audit recommends
closing), #135, #107, #106, #105, #94, #83, #10, #9, #8, #6, #3. None were changed.

## Prioritized playthrough blockers

| # | Blocker | Applies to | Owner / reviewer |
|---|---|---|---|
| 1 | **Integrity F2 and F3** (stranded stakes; re-enabling fantasy deletes prior facts). Reproduce and fix before the full rehearsal | rehearsal and live | B / C |
| 2 | **No rehearsal has ever run** with three accounts through fantasy and the betting draft | rehearsal | B / C |
| 3 | **Betting calibration** not run; needs stable inputs (build SHA and pool) | credible prices | C / B |
| 4 | **Server capacity.** Render Free, 0.1 CPU / 512 MB; audit minimum 0.5 CPU; the longest block did not finish at 0.1 CPU locally. Paid upgrades are not approved | live only | B / C (#166) |
| 5 | **Sample reference pool** (`referencePlayers: 8`, REL-004). Changing `NFL_POOL_PATH` changes future results of leagues in progress and breaks their replays | live only | B / C |
| 6 | **Betting is off in production** (`BETTING_ENABLED`, `BETTING_MARKETS`). Activation is not approved | live only | owner, then B / C |

## Sequence (owner, 2026-12-28)

1. A corrects the register and sends assignments to B and C.
2. Preserve uncommitted work and download temporary artifacts before archiving old chats.
3. B verifies and fixes integrity blockers; C reviews #166 and receives stable calibration inputs.
4. Full local three-account rehearsal.
5. Return to the owner with the smallest production-change proposal.

## Assignments

Reference SHAs: master `5c9d145`, #166 `86cdbcad`, #167 `eccbcab4`, review report `1ea30bc9`
(`claude/affectionate-bohr-f6l9p2`, `docs/audit/betting-fantasy-review.md`). Full pool:
`ui-source/src/data/pool-2026.json` (take its hash from the pinned build).

**Agent B** (`session_01UpTx1qTittyjmDpLhYLbjH`): core reliability, hosting/pool assessment, activation engineering,
fantasy/wallet integrity, rehearsal. In order:
1. Reproduce F2 and F3 (and any other defect that would break the rehearsal) before attempting a full rehearsal.
2. Fix confirmed defects **within your existing authorization** (owner's words). No merge or deploy. If your session has
   no authorization to change production code, ask the owner there.
3. Give C the calibration inputs: a pinned SHA, the pool file and hash, and the local settings.
4. Full local rehearsal: three accounts, fantasy and betting, local PostgreSQL, full pool, betting variables set only
   locally. Record the league format used.
5. Draft the smallest production-change proposal (pool, server capacity, #166, flags, #167), for A to take to the owner.

**Agent C** (`session_01UpTx1qzji5bdZ3FfBbnXWJ`): economy, calibration, independent review. In order:
1. Review #166 at `86cdbcad` (authorized investigation; merging is a separate decision).
2. Review B's integrity fixes.
3. Betting calibration once B hands over stable inputs; method in `docs/BETTING_CALIBRATION.md` on
   `claude/exciting-franklin-ysgrws` (`976dd73b`). Its activation rule needs owner approval.
4. Inspect and reconcile the economy documents (`claude/dreamy-mendel-jfpg6q` `88598391`,
   `claude/dreamy-wozniak-ksdsf9` `b2960b25`). **No merge is authorized**; write findings as a new file on your branch.
5. Review #167 at its head of the day.

**Agent A (coordinator):** owner decisions, scheduling, `docs/handoff/`, final handoff.

**Shared files.** Only one agent edits a shared file at a time. B owns `online/src`, `ui-source`, deploy configuration.
C owns new review, calibration and reconciliation files and `analysis/economy`; C does not edit B's code.
A owns `docs/handoff/`. Anything else: ask A first. A, B and C stay active.

## Separate backlog: Direction C, design steps 2 and 3

**Approved to proceed** (owner, 2026-12-28). Kept separate from the playthrough path. **Built and pushed**:
`claude/dazzling-johnson-hqy1gz` at `679c5255` (8 commits ahead of master, 0 behind; trial merges with #166 and #167
show no conflicts). **[#168](https://github.com/johnathoneverssmith-commits/Wentz_2_SB/pull/168) is open** (seen 2026-12-28 about 02:00Z); not merged or deployed, and merging it would deploy. The design session (`session_01UpTx1t1SRtPM8uDeMV55zT`) reports UI tests,
typechecks and browser specs passing locally; online suite, engine suite and CI not run; not independently reviewed.


Owner choices (2026-12-27): key plays is the first-time Game Day default and the last choice is remembered; keep today's
side menu; the matchup header's playoff picture is games behind only.

It changes screens (`WeeklyTeamHub`, `GameDay`, `Gamecast`, `DraftRoom`, bracket, season end), so whoever edits
`ui-source` next should know it is pending.
