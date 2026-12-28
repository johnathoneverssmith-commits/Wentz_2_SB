# Independent review: PR #167, side games on by default (Agent C)

Reviewed head `eccbcab4` (base `master` `5c9d145`), 2026-12-28. CI on that head: `test` and both advisory browser jobs
passed; `deploy` skipped. No fix here was written by the reviewer.

**Verdict: CONDITIONALLY READY**, as code. Merging it is itself an activation (fantasy, below) and needs the owner's
approval for that. Betting must stay off (`BETTING_CALIBRATION_RESULTS.md`).

## Findings, most severe first

| id | severity | finding | evidence | wanted |
|---|---|---|---|---|
| R167-1 | **High before markets are ever opened**, none while `BETTING_MARKETS` is unset | A league made while betting is off stores `betting = true`. When the operator later sets `BETTING_ENABLED=1` and a market, every such league gets betting **at once, mid-season included**: the next advance that plays a block opens a betting draft, is refused until all GMs have drafted, and credits allowance. The commissioner cannot switch it off: "The season has started, so this is fixed until the next preseason." The only way past is close-and-advance, every block | probe `analysis/review/pr167_midseason_probe.test.ts.txt`, run at `eccbcab4`: stage `regularSeason`, press refused naming the GM on the clock, switch-off refused, 1 draft, 3 accounts, 6 ledger rows created | owner chooses: a running season keeps betting off until its next preseason (recommended), or the commissioner may still switch off while the season has no betting draft or bet |
| R167-2 | Medium (merge order) | #167 and #169 conflict in `online/src/fantasy/store.ts`; #167's text deletes the fantasy row and brings back the history loss #169 fixes (same as R169-1) | `claude/playthrough-integ` `db56d0bc` keeps history: it deletes only when `hasHistory` is false (read, line 314-317) | merge #169 first and use that resolution; CI on the resolved #167 head |
| R167-3 | Owner approval | Deploying #167 turns **fantasy on for every new league** with no server setting: `FANTASY_ENABLED` is on unless `0`. A push to `master` deploys | `online/src/sideGames.ts`, `.github/workflows/deploy-render.yml` | approve the merge as an activation, or set `FANTASY_ENABLED=0` first |
| R167-4 | Low (owner decision) | A window whose board cannot be filled gives no draft **and no allowance installment**; that installment is not made up later, so a GM can receive less than the approved 240 a season | `ensureDraft` returns `short` before `opened` | accept and state it, or carry the installment forward |
| R167-5 | Low | Opening markets also starts automatic result disclosure at checkpoints in every league that has a draft or bet: GMs who have not watched see results as revealed. This is the approved betting rule, but default-on spreads it to every new league | `online/src/db.ts` (disclose after settlement) | include it in the activation notice |
| R167-6 | Info | `buildOfferings` still has no tolerance for singles or parlays; the tier labels are wrong (calibration) | unchanged file | blocks betting activation |
| R167-7 | Info | `readyUp` and `forceAdvance` open the due draft before their own checks. Both routes check membership or the commissioner first, so the effect is what opening the betting page does, including fixing the betting switch for the season | `phases.ts`, `index.ts` 871, 1057 | none |
| R167-8 | Info | A league that already had betting on the server before this change has no row and reads as off; its open drafts stop holding advancement. Production has had betting off, so nothing is affected | `sideGames.ts` | none |

## Checked and found sound (code reading unless a test is named)

- **Accounting:** the allowance and the draft row are one transaction with idempotent grant keys; settlement at checkpoints
  is not gated on either switch, so switching betting off does not strand reservations.
- **Authorization:** the view needs membership; changing a switch needs the commissioner, re-checked under lock; outsiders
  are refused.
- **Turn and checkpoint:** a draft that is due and missing under the league lock is a 409, not a pass; the gated presses
  cover every transition that plays a block (in-segment advance, preseason, developments screen, after the deadline).
- **Schema:** one additive table, `CREATE TABLE IF NOT EXISTS`, cascade on league delete, no back-fill.
- **Opt-outs:** creator and commissioner can switch off before the season; the create form says betting is not open on the
  server yet; an opt-out is kept.
- **Also fixed here:** declining the Hooded Figure no longer blocks or excludes; tests no longer switch betting on by
  implication; settlement wording now says it happens at the checkpoint.

## Activation proposal (`claude/playthrough-integ` `db56d0bc`, `docs/review/agent-b/READINESS.md`)

Its conclusion on betting agrees with the calibration here. Gaps to close before the owner approves it:

1. **Each merge deploys.** The steps read as merges first, settings after; `master` pushes go to Render immediately.
2. **The combined head has no CI run.** CI runs only for pull requests into `master` and pushes to it.
3. **Rollback is unrehearsed**, and reverting #169 returns the code that deletes fantasy history.
4. **Evidence at production limits is one run**: peak 436 MB of 512, one season. A second season, simultaneous GMs and
   Render itself are untested, and one request took 39 s.
5. Setting `NFL_POOL_PATH` changes results of any league already in progress: the owner should confirm there is none worth
   keeping.

## Tests run

Local, not CI, PostgreSQL 16.16, at `eccbcab4`, one file at a time: the online `side-games`, `betting*`, `fantasy*`,
`economy*`, `prepare-db` and `no-schema` suites: 24 files passed, 498 tests passed, 1 skipped. Engine, UI and browser
suites were not run here (CI covers them on this head).

## Update: the combined build (`9cb15f63`, draft PR #170, CI only)

- Gaps 1 and 3 are now stated in Agent B's `READINESS.md` (`9cb15f63`, documentation only over `db56d0bc`), with R167-1.
- Gap 2 is closed: CI's `test` job and both advisory browser jobs passed on `9cb15f63`; `deploy` skipped.

