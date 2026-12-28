# Three-GM playthrough: readiness, activation proposal, rollback (Agent B, 2026-12-28)

Nothing here has been applied. Every production step needs the owner's explicit approval.

## Verdict
- **Production as it is today** (master 5c9d145, 0.1 CPU / 512 MB, 8-player reference pool, betting off): not ready for the intended game.
  Ratings barely affect results with the 8-player pool; with the full pool the server runs out of memory, and `online/DEPLOY.md`
  records that 0.1 CPU cannot finish a season without block stepping (#166).
- **Integration head** (#169 + #167 + #166, this branch) with a 256 MB heap cap and the full pool: **fantasy and football flow ready
  to try**, on the evidence below. **Betting is not ready to switch on**: Agent C's held-out calibration finds the prices exploitable.

## Evidence (local; not Render)
Driver: `online/dev/rehearsal.ts`. NFL format, 3 accounts, pool-2026.json (sha256 136d2e5e…), native PostgreSQL 16, one league, one
season through the rollover. Fantasy draft, lineups, season completion; betting draft, a retried bet, the held press,
close-and-advance, settlement with nothing left open or reserved; server stopped mid fantasy draft, killed mid betting draft and
mid block.

| Run | Server limits | Result |
|---|---|---|
| Full CPU, no memory cap (2 runs, one with PREPARE_BLOCKS=off) | none | pass |
| Default heap | 512 MB | OOM-killed (master, integration head, side games off, preparation off) |
| `NODE_OPTIONS=--max-old-space-size=256` (2 runs) | 512 MB | pass, peak 402-410 MB |
| Same | 0.1 CPU + 512 MB | pass, 38 min, peak 436 MB, no OOM |

At 0.1 CPU the slowest request was one free-agency turn at 39 s (the league lock held 38 s), a second at 11 s, ordinary reads
about 6 s. The longest simulation piece was 31 s against a 120 s limit.

**Not tested:** Render itself; Neon latency; browsers and event streams at 0.1 CPU; GMs acting at the same moment; a second
season (memory and the salary cap); two leagues at once; a humans-only league. The sample is small: one passing run at the
production limits.

## Proposed production changes, in order
**Every merge to `master` deploys both Render services.** Approving a merge is approving its deploy. The environment variables
(step 3) can be set at any point before the league is created; no league should be created or played between the steps.
1. Merge #169 (adds table `betting_season_records`; additive).
2. Merge #166 (adds `block_runs`; block stepping is on by default). Without it, do not do step 3 on 0.1 CPU.
3. Before the playthrough league is created, set on the game server:
   - `NODE_OPTIONS=--max-old-space-size=256`
   - `NFL_POOL_PATH=ui-source/src/data/pool-2026.json` (check `/version` then shows the full `referencePlayers`)
   Changing the pool under an existing league changes its results and retires stored replays.
4. #167 (fantasy and betting on by default for new leagues): merge after #169, using this branch's resolution of
   `online/src/fantasy/store.ts` and `docs/fantasy_football.md`. #167's own text deletes the fantasy row and would bring back
   the history loss. #167 also adds `league_side_games`. Its review is unfinished.
5. Leave `BETTING_ENABLED` unset until pricing is fixed and re-measured.

Before any betting market is ever opened (Agent C, R167-1, High; not reproduced by me): with #167, a league created while betting
is off still stores betting as on, so enabling markets mid-season would start a draft that holds the next block, and the
commissioner could not switch it off until the next preseason. Owner's call: keep a running season off until its next preseason,
or allow switch-off while the season has no draft or bet.

`online/DEPLOY.md` warns against a heap cap **above** the instance's memory; this one is below it. That note should be updated with
whatever is approved. A paid instance (0.5 CPU or more) would remove most of the waiting; it is not required by these results.

## Rollback
| Change | Undo |
|---|---|
| Heap cap | remove `NODE_OPTIONS` |
| Full pool | remove `NFL_POOL_PATH` (only safe for leagues created after it was set if they are discarded) |
| Block stepping | `STEP_BLOCKS=off` (then 0.1 CPU cannot finish a season with the full pool) |
| Fantasy default-on | `FANTASY_ENABLED=0` (drafted competitions play on) |
| Betting | unset `BETTING_ENABLED`; accepted bets still settle at checkpoints |
| Code | revert the merge commit (this deploys); new tables are additive and can stay. Reverting #169 brings back the fantasy history delete |

Rollback was not rehearsed.

## Open for the owner
- Approve or reject: the new table in #169; the two environment variables; the merge order above.
- Before rewards are ever enabled: retained fantasy history means a first reward run would pay past seasons too.
