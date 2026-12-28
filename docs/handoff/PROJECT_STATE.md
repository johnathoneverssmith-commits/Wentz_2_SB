# Project state (coordination record)

Coordinator: session `session_01UpTx1snkwK4A1aiYyfcLYN` ("AGENT A: Project coordinator").
Verified 2026-12-28 (UTC). Companion files: `APPROVALS.md`, `FINDINGS.md`, `AGENT_RETIREMENT.md`.

**Goal:** a three-person multiplayer playthrough with a fantasy draft and exclusive turn-based betting, on the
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
| Render plan, env vars, start command | **unverified** (Render API answered 401). Agent sessions report Free, 0.1 CPU / 512 MB, sleeps after ~15 idle minutes, `BETTING_ENABLED` unset | peer reports |
| Fantasy on master | available; a commissioner turns it on per league (off by default) | `online/src/fantasy/routes.ts` |
| Betting on master | code merged (#159); off (`BETTING_ENABLED`, `BETTING_MARKETS`) | `online/src/betting/config.ts` |
| Fantasy/betting wallet rewards | off (`REWARDS_APPROVED = false`) | `online/src/economy/fantasyRewards.ts` |

### Open pull requests that matter

| PR | Purpose | Head | State |
|---|---|---|---|
| [#166](https://github.com/johnathoneverssmith-commits/Wentz_2_SB/pull/166) | Play blocks week by week so a 0.1 CPU server can finish them. New table `block_runs`; off switch `STEP_BLOCKS=off` | `86cdbcad9e739660c320e828eef4bbb175f6d70d` | ready, checks passed, **not independently reviewed**, never run on Render. Merging deploys |
| [#167](https://github.com/johnathoneverssmith-commits/Wentz_2_SB/pull/167) | Fantasy and betting on by default in **new** leagues, with commissioner opt-outs. New table `league_side_games` | `eccbcab4b81aa7d06ab1ee1f05d11d65d1ce82a4` | **draft**, checks passed, review interrupted 2026-12-28 00:03Z with no verdict. Author says betting odds are uncalibrated |

Both are 0 commits behind master. Each passed CI alone; **the two together have not been tested**.

Older open PRs, not on the playthrough path: #145, #137 (conflicts and plays unpressed rounds; the audit recommends
closing), #135, #107, #106, #105, #94, #83, #10, #9, #8, #6, #3. None were changed.

## Prioritized playthrough blockers

| # | Blocker | Why it blocks | Owner / reviewer |
|---|---|---|---|
| 1 | **Server capacity.** Audit minimum 0.5 CPU; 0.1 CPU does not finish the longest block (local measurement). The plan is unverified, reported Free. Paid upgrades are not approved | A block can fail to advance | B / C (#166) |
| 2 | **Betting is off in production** and turning it on changes production settings (`BETTING_ENABLED=1`, `BETTING_MARKETS`). Not approved | No betting draft in a live playthrough | A (decision), then B / C |
| 3 | **Sample reference pool** (`referencePlayers: 8`, REL-004): ratings barely matter and #167's diagnostic shows badly uncalibrated odds | Betting prices are not credible. Changing `NFL_POOL_PATH` changes future results of leagues in progress and breaks their replays | B (pool) / C; C (calibration) / B |
| 4 | **Integrity F2 and F3** (stranded stakes; re-enabling fantasy deletes prior facts) | F2 can trap stakes in the playthrough; F3 matters before rewards or a second season | B / C |
| 5 | **No rehearsal has ever run** with three humans through fantasy and the betting draft | Unknown unknowns | B / C |

A route that needs no approval: rehearse the whole flow **locally** (local PostgreSQL, `NODE_ENV=test` or the betting
variables, full pool) before any production decision. A fantasy-only live playthrough needs no flag change, subject to blocker 1.

## Assignments

Reference SHAs: master `5c9d145`, #166 `86cdbcad`, #167 `eccbcab4`, review report `1ea30bc9`
(`claude/affectionate-bohr-f6l9p2`, `docs/audit/betting-fantasy-review.md`).

**Agent B** (`session_01UpTx1qTittyjmDpLhYLbjH`): core reliability, hosting/pool assessment, activation engineering,
fantasy/wallet integrity, rehearsal. Its one run so far was interrupted with no report. First tasks, in order:
1. Local rehearsal of the three-GM flow on master `5c9d145` with the full pool.
2. Fix F2, then F3, on its own branch (production code: owner approval needed before starting).
3. Pool and hosting note: what `NFL_POOL_PATH` changes for existing leagues; whether #166 makes the current instance enough.
4. After approval, #166 activation plan; later #167.

**Agent C** (`session_01UpTx1qzji5bdZ3FfBbnXWJ`): economy policy consolidation, betting calibration, independent release
review. Not started. First tasks, in order:
1. Independent review of #166 at `86cdbcad` (`db.ts`, `stepRunner.ts`).
2. Betting calibration with the full pool, from `docs/BETTING_CALIBRATION.md` on `claude/exciting-franklin-ysgrws`
   (`976dd73b`); the activation rule in it needs owner approval.
3. Consolidate the economy documents (`claude/dreamy-mendel-jfpg6q` `88598391`, `claude/dreamy-wozniak-ksdsf9` `b2960b25`)
   into one policy record that marks every number approved or not.
4. Review of #167 at its head of the day.

**Agent A (coordinator):** owner decisions, scheduling, `docs/handoff/`, final handoff.

**Shared files.** Only one agent edits a shared file at a time. B owns `online/src`, `ui-source`, deploy configuration.
C owns economy and calibration documents and `analysis/economy`; C writes reviews as new files and does not edit B's code.
A owns `docs/handoff/`. Anything else: ask A first.

## Separate backlog: Direction C, design steps 2 and 3

Kept, not cancelled, and not on the playthrough path. Owner of the work so far: session
`session_01UpTx1t1SRtPM8uDeMV55zT`, branch `claude/dazzling-johnson-hqy1gz` (remote `e114d25f`: design documents only,
`docs/design/home-away/`). Its Step 2/3 implementation was started on `5c9d145` and **is not pushed**.

Owner choices (2026-12-27): key plays is the first-time Game Day default and the last choice is remembered; keep today's
side menu; the matchup header's playoff picture is games behind only.

It edits screens (`WeeklyTeamHub`, `GameDay`, `Gamecast`, `DraftRoom`, bracket, season end), so it does not resume while
B is editing `ui-source` without A scheduling it. Keep results hidden behind `useFinalReached`, and keep
`e2e/specs/design-step-1.spec.ts` passing.
