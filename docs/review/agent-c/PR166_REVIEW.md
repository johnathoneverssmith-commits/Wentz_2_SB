# Independent review: PR #166 (play blocks week by week)

Reviewer: Agent C. Head reviewed: `86cdbcad9e739660c320e828eef4bbb175f6d70d`, against master `5c9d14571683e1cdc4b479d2cbe731122e57be39`
(merge base = master; GitHub reports it mergeable and clean). Review only: nothing on the PR branch was changed, nothing merged.
Date: 2026-12-28 (UTC).

## Verdict: CONDITIONALLY READY

No blocker or high-severity defect found. A stepped season commits the same document as an inline one.

Conditions:

1. **Before betting is activated** (not before this merge, while betting is off in production): decide C166-1.
2. Merging deploys, and is the owner's separate decision.
3. Capacity on Render's 0.1 CPU is **not** proven by this review (see "Not verified"). Treat the first live block as the test,
   with `STEP_BLOCKS=off` as the rollback.

## Findings

| ID | Severity | Finding | Evidence |
|---|---|---|---|
| C166-1 | Medium before betting activation; no effect while betting is off | The betting window and draft stay open while the block is being played. The first transaction closes them and is then rolled back, so they close only at the final commit, after the games are computed (70 to 220 s by the PR's 0.1 CPU figures). No member can see a result, so no information advantage was found. But the contract in `betting/close.ts` ("closes BEFORE the simulation runs") no longer holds, and after a commissioner presses **close betting and advance**, the draft still accepts picks until the games finish. | Probe: no `betting_market_locks` row is visible during the run; rows appear `closed` after commit. Draft picks during the run follow from the rollback in `db.ts`; not exercised. |
| C166-2 | Low | If another GM withdraws "ready" while the games are played, the league does not move, but a client that was told "playing" reports `moved: true` (`OnlineLeagueClient.press` treats "no longer playing, no failure" as moved). The presser is also shown as not ready during the run. The played weeks are kept and nothing is lost. | Probe: server result `moved:false`, weeks kept 3/3. The client half is by code reading (the probe's run was under the 15 s detach time). |
| C166-3 | Low | The seal refuses every change to any sim-relevant key, not only rosters and game plans (the PR's wording): membership changes, seat claims and trade offers get 423 for the length of the run. | Code reading (`db.ts`, `inputDigest`; `SIM_IRRELEVANT_KEYS`). |
| C166-4 | Info | Every league transaction now joins `block_runs`, even with `STEP_BLOCKS=off`. The server listens before `migrate()` finishes, so writes in the first seconds of the first deploy would answer 500. Same window as earlier schema additions. | `index.ts` listen/migrate order. |
| C166-5 | Info | The deadline sweep plays blocks one league at a time and now may take minutes, delaying other leagues' deadlines. Irrelevant for one playtest league. | Code reading. |
| C166-6 | Info | #166 and #167 conflict in `online/schema.sql` and `risk-map.json` (Agent A), and have never run together. Whichever merges second needs a new run and a review of the combination; #167's betting gates and #166's replayed press are the pair to check. | Not tested here. |

## Checked and found sound

- **One writer, committed once.** `block_runs` holds progress only; the league is written by the ordinary transaction, under its row
  lock, only when the fingerprint of the document matches what was played. Rows are deleted in the committing transaction.
- **Rolled-back first pass.** Betting close and settlement, fantasy journal, wallet postings and events are all in the rolled-back
  transaction; pushes and notifications follow commit only.
- **Hidden draws.** The league's salt is created at league creation (`leagues.ts`), so the replay draws the same key. The key is
  not stored in `block_runs`.
- **Fantasy capture** travels as a state key through `pack`/`unpack` and the delta; recorded once, at the block's last week.
- **No bypass of the seal** by another writer: the only `UPDATE league_state` is in `db.ts`.
- **Disclosure.** `/playing` and the `playing` stream frame carry counts and a week label only; membership is checked; no route
  returns `block_runs.data`.
- **Resumed presses** are claimed atomically (`SKIP LOCKED`), expire after an hour, and go through the same seat, commissioner,
  pause and checkpoint checks as a new press.

## Evidence

Local, not CI. 4 CPUs, 15 GiB, Node 22.24.0, **PostgreSQL 16.16** (a private cluster, not PGlite).

| Run | Result |
|---|---|
| `npm run online:typecheck` | passed |
| `step-core`, `step-db`, `step-http`, concurrency | 22 passed |
| `npm run online:test`, `CI=true`, full | 176 files passed, 6 skipped; 1507 tests passed, 9 skipped; 1029 s |
| Probe: whole season, stepping on against off, same start and secret | identical canonical document (ignoring `stageDeadlineAt`): 285 games, same champion, through all four playoff rounds; each block exactly one rolled-back pass and one `played-ahead` commit |

GitHub's checks on this head: `test`, both advisory Chromium jobs passed; `deploy` skipped.

The probe is `analysis/review/pr166_probe.test.ts.txt`. To rerun it, copy it (without `.txt`) into `online/test/` in a checkout of the PR head. Under
Vitest the simulation worker cannot load, so the probe's blocks ran through the in-process fallback; the real worker path is covered
by `step-http.test.ts`, which starts a real server.

## Not verified

- The 0.1 CPU / 512 MB timings and memory peak in the PR description (not reproduced), and anything on Render itself.
- The UI in a browser. I read the client diff; I did not drive it.
- Draft picks placed during a run (C166-1), and a two-server rolling deploy with the old build (the old build ignores the seal; the
  fingerprint check should reduce that to a replay).
