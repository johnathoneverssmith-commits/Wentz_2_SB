# Three-person playthrough: gate register (Lead 3, 2026-12-28 UTC)

For Agent A to fold into `docs/handoff/` (A's branch, read at `18bf76b8`). Read-only verification; nothing merged,
deployed, activated or changed in production.

Roles use Agent A's current labels: **A** coordinator, **B** "engineering ownership", **C** "economy calibration".
The older "Agent A integration review" wrote findings F1-F7; the older "Agent B" was the calibration analyst.

## Verified current state

| Item | State | Evidence |
|---|---|---|
| master | `5c9d14571683e1cdc4b479d2cbe731122e57be39` (#165) | `git ls-remote` today |
| Live UI and API | both `5c9d145`, engine `a04b7eeb75fe` on both | `scripts/verify-deployment.mjs` today |
| Hosting | Free, 0.1 CPU / 512 MB | owner, recorded by A (not seen by Lead 3 today) |
| Reference pool | 8 players | live `/version` today |
| Live flags | `betting:false`, `scouting:false` | live `/features` today |
| Other Render variables, start command | **unverified** | no Render access |
| Fantasy on master | present; commissioner enables per league; no server switch on master | code |
| Turn-based betting on master | merged (#159); needs `BETTING_ENABLED=1` and `BETTING_MARKETS`; off | code, `/features` |
| Fantasy/betting wallet rewards | off (`REWARDS_APPROVED = false`) | code |
| #166 `86cdbcad` | play blocks a week at a time so 0.1 CPU can finish; new table `block_runs`; off switch `STEP_BLOCKS=off`; ready, required checks green, C's review in progress | GitHub today |
| #167 `eccbcab4` | fantasy and betting on by default in **new** leagues with opt-outs; new table `league_side_games`; also (per PR text) stops a due betting draft being skipped and fixes F1; activates no betting in production; draft, checks green, review interrupted, no verdict | GitHub today |
| #166 + #167 | **conflict** in `online/schema.sql` and `.claude/skills/wentz-verify/risk-map.json`; never tested together | `git merge-tree` today |

Merging either one deploys. Merging #167 would turn fantasy enrollment on for new production leagues.

## Gates, in order

| # | Item | Evidence / build | Status | Owner | Dependency | Next action | Approval needed |
|---|---|---|---|---|---|---|---|
| 4 | Integrity: F2 stranded stakes, F3 fantasy history erased (first); F1 declined-offer exclusion, F4 no correction path, F5 retry error, F6 allowance only if someone opens betting, F7 non-member page request runs due picks | review `1ea30bc9` of `ad4177d`; wallet owner's check of `5c9d145`: F3, F5 reproduced, rest by reading (F2 was reproduced on `ad4177d`) | open, **blocks rehearsal**; B is stopped | B (C reviews) | owner tells B to resume, and authorizes code changes there | reproduce F2, F3 on `5c9d145` | owner: B's authorization; F6 and back-pay policy |
| 7 | Three-account local rehearsal: fantasy draft and turn-based betting | never run; #167 author's three-browser journey is not this | not started | B | gate 4 | local PostgreSQL, full pool, flags set locally. On master, open the betting page before each block press or the window can be skipped | none |
| 5 | Betting calibration on stable inputs | #167 diagnostic: quoted 5% won 25% with the 8-player pool, 5% with the full pool; not rerun | not started; inputs not sent | C | B sends SHA and pool | B sends: `5c9d145`, `pool-2026.json` sha256 `136d2e5e284d95edad6b32490cf98376fce97570732f6184da57c686fa4660fa`, labelled by pool | owner: the margin-based pass rule (`976dd73b`) |
| 6 | Activation policy and numbers | A's `APPROVALS.md` | approved for playtest only: shared disclosure, 240 allowance, 50% recovery, placement rewards, equal-area mapping. Pending list below | A | nothing | A corrects `APPROVALS.md` with the economy designer's reply | owner, only for numbers activation needs |
| 1 | Hosting capacity | Lead 3 `6aabd0f0`: current limits pass at 0.1 CPU locally, fail on slower; #166 author: 72-114 s unprepared, 5-19 s prepared, full pool, local | live only; never measured on Render | B | C's #166 review | after the review, one proposal: #166 yes or no; no paid upgrade | owner: merge (deploys) |
| 2 | 8-player pool and replays | live `/version`; `online/DEPLOY.md`: changing the pool changes results in progress and retires stored replays; Lead 1 report: older games replay differently without saying so | live only | B | gate 1; owner says whether any production league must be kept | propose full pool for a new league or between seasons, not mid-season | owner: variable change and timing |
| 3 | #167 schema and default-on review | PR #167 | interrupted | C | C's #166 review | review at head; check conflicts with #166 and the three open questions | owner: schema, merge |
| 8 | Activation, deploy verification, freeze | none | not started | A | gates 1-7 | smallest production proposal; after approval run `verify-deployment.mjs`, then freeze merges and settings through the playthrough | owner: every step |

**#166 addresses gate 1 only** (whether blocks finish on the Free instance). Nothing on pool, fantasy, betting or
findings. It refuses roster and game-plan edits while a press waits, but not bets or fantasy moves: include that in
the rehearsal if #166 is in the build.

## Policy: approved and pending

From the economy designer's reply today, which quotes direct owner messages in that session (not re-read by Lead 3).
All amounts are playtest and modelling values; none enables anything.

**Approved:** exclusive turn-based betting draft, at most three picks each (a parlay counts as one), fixed 3N board,
pass withdraws, commissioner may close; shared checkpoint disclosure; no cash value, purchase or transfer; own-team
backing only to win; 240 seasonal allowance; 50% recovery, never from wagers or refunds, no expiry; weekly 20 win /
10 tie / 5 loss / +10 high score, unchanged in every format; placement 200/120/70/70/40/20/10/10/0/0, ranked among all
teams, AI awards unissued; futures in the first window from a separate seasonal budget; no issuance clamp; equal-area
mapping when F < 10; enrollment first come first served.

**Correction to A's `APPROVALS.md`:** weekly amounts, three picks and no clamp are owner-stated, not just "reported".

**Pending:** starting balance 600; price 160, limit 3; margins; stake, exposure, futures and payout-cap numbers; relief;
carryover; balance cap 2,000; late-join, inactive or departed allowance; weekly reward lineup rule; betting record
metric; parlay overlap; competition sizing, odd F and byes; season-length normalisation; +300 top-up; small-format
parlays; **enabling rewards, payouts or betting**.

## Sessions

- **Keep active:** A, B, C.
- **Do not archive yet:** design steps 2-3 (unpushed work), economy designer (uncommitted edits), default-on/#167
  (scripts), balance analyst (probe tarball). Lead 1 until #166 is decided.
- **Can retire once the owner accepts A's record:** Lead 2, fantasy, wallet, the old integration review, and Lead 3
  (evidence pushed).
- **Dormant, wait:** readiness and playtest observer (until the rehearsal). Old calibration analyst: C has that job.
  Agent E stays unassigned until a defect needs its own owner.
- **Design steps 2-3:** off the critical path; no dependency shown. Watch shared files (`AppShell.tsx`,
  `OnlineLeagueClient.ts` are also in #166 and #167).

## Missing

Render variables, start command and logs; production league data; any run of #166 on Render; a rehearsal; reproductions
of F4 and F6.
