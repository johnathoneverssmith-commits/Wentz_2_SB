# Shared points economy — design (conceptual, not built)

Revision 2 · 2026-12-21 · branch `claude/dreamy-mendel-jfpg6q`, off master `b8fb516` · **uncommitted, unpushed.**
Conceptual only: no runtime code, migration, commit, push, merge or deploy has been made for this document.

## How to read the labels

| Label | Meaning |
|---|---|
| **[APPROVED]** | A requirement the owner has stated. The design must satisfy it; it is not re-opened here. |
| **[RECOMMENDED]** | My proposal. Not approved. Each has an exact approval question in §14. |
| **[DEPARTURE]** | A proposal that would *change or tighten* an approved requirement. Never adopted unless approved. None is adopted in this document. |
| **[VALIDATE]** | Needs measurement, a code check, or an answer from another agent before it can be relied on. |
| **[P]** | A provisional number (balance, allowance, reward, cap, carryover, price, margin). The owner has approved none of them. |
| **CONFIRMED / PROPOSED / UNANSWERED** | For anything involving another agent or PR: what was actually confirmed, what I propose, what nobody has answered. |

---

## 1. Approved requirements and how this design meets each

| # | Requirement [APPROVED] | Where met |
|---|---|---|
| R1 | Rollout: fantasy earnings and positive **self-targeted** event purchases first; betting later. | §12 |
| R2 | Betting may be built separately in a **draft branch**, not enabled in the first release. | §12 |
| R3 | Points have no purchase, transfer, redemption or cash value. | §3.1, §8.6 |
| R4 | Every human participant gets the **same starting balance**. The *amount* is not approved (600 is a placeholder **[P]**). | §3.2 |
| R5 | Users **may back their own NFL team to win, never bet against it.** | §4.2–4.3 |
| R6 | Buying an event **for or against** a team excludes that user from betting on that team for the remainder of the season. | §4.3 |
| R7 | **Reverse order closed:** event purchases that conflict with accepted, unsettled wagers are refused. | §4.3 |
| R8 | Background preparation may continue while betting is open. Bets close **atomically at authoritative advancement**, not at reveal. Placing a bet must not delay or invalidate preparation. | §5 |
| R9 | Betting scope includes single-game markets, futures and parlays. **Unsupported pricing stays unavailable until validated.** | §6 |
| R10 | #152 is a required **deployed** security prerequisite. | §0, §12 |

**Withdrawn from revision 1** because they contradicted R5–R7: a blanket own-team betting ban, and a block-level
"wagers *or* purchases" rule. The block-level rule survives only as a clearly marked **[DEPARTURE]** option (§4.7, D2); the
default is the approved team-based rules.

---

## 0. Evidence base (actual state, checked 2026-12-21; not an old master snapshot)

| Item | State now | Source |
|---|---|---|
| master | `b8fb516` (#153 merged); `online/src/hiddenDraws.ts` **does not exist** on it | `git fetch`; `git show origin/master:online/src/hiddenDraws.ts` fails |
| **PR #152** security audit | **Open, draft, not merged, not deployed.** Head `1ab632c`, base master, mergeable clean; branch checks: `test` success, `deploy` skipped. Its own session reports further *unpushed* work (trim fix, a measurement script being debugged), so `1ab632c` is not final. | GitHub API; session list |
| **PR #155** preparation | Open, draft, head `cdd5dd4`; integrates #152 `1ab632c`; its agent says re-integration with #152's next SHA is pending, so its details are provisional | GitHub API; agent message |
| Betting agent | Running; owns betting only; no code seen | its message |
| Fantasy agent | Running; building a fantasy DB layer (draft, block locks, lineups per its status line); **no reply** | session list |

**R10 consequence.** What #152 provides (per its PR text): a per-league server-held key from which every game's dice,
event rolls and hidden prospect truth are drawn, so a member cannot rebuild unrevealed scores from their own pull. On master
today a game seed is `season|week|phase|home|away` (`online/src/simulate.ts:41`, `online/src/blocks.ts:32`), derivable by any
member, and the engine ships to the browser. **Status as of 2026-12-22: #152 (merge `54cbd33`) and #155 (merge `ed29776`) are merged into master and the master deploy run's `test` and `deploy` jobs concluded success; I verified this through GitHub, not by querying the live site.** Earlier statements in this document that #152 was unmerged are historical (head `1ab632c`, later `9b40831`). No wager and no purchased event
may be *enabled* in any league until all of:
1. #152 (or its final successor) is merged **and deployed**, verified by the deploy job's served-SHA check (CLAUDE.md);
2. the league has a hidden-draw key row **created before the block being wagered on was simulated** (a league with no
   `league_secrets` row has "no game played under its secret", per #152) **[VALIDATE]**: how a pre-#152 league acquires a
   key mid-season, and whether blocks already played under the old seed are excluded from markets;
3. the market module **fails closed** if the key is absent.
Building the economy and betting in draft branches before then is fine (R2); enabling is not.

Other confirmed facts used: `docs/random_events_design.md` (approved/built); the block model (`revealBlocks.ts`,
`seasonSegments.ts`: the online season is four blocks, weeks 1-4 / 5-9 / 10-13 / 14-18, deadline at week 9); `withLeague` =
`SELECT … FOR UPDATE` + version; append-only `events` table; `league_secrets`; `privacyView.ts`;
`analysis/30_win_probability.ts`; membership rules from #152 (leave→rejoin with invite; removed→`/admin/readmit`).

**Football is already decided at the checkpoint, before reveal.** A block is simulated once at its advance and each GM reveals
it later. A market open "until the game is watched" would be betting on a decided result, so R8's "close at advance, not at
reveal" is also the only workable rule.

---

## 2. Terminology

| Term | Meaning |
|---|---|
| **Credits (Cr)** (working name, D10) | Spendable currency. No cash value, not transferable, not purchasable (R3). |
| **Fantasy points (FP)** | A fantasy team's weekly score. Never spent. |
| **Fantasy record / rank** | Fantasy W-L-T and placement. Drives Credit *rewards*; is not Credits. |
| **NFL standings** | The simulated league's W-L-T, seeds, playoffs. |
| **Game score** | Points in a simulated game. |
| **Wager / ticket** | Credits staked on a market; the UI may say "prediction". |
| **Purchase** | Credits spent on an event ticket: an *opportunity*, not a guaranteed outcome. |

"Points" never stands alone in UI or code.

---

## 3. Economy (every number in this section is [P])

### 3.1 Wallet
One wallet per **(user, league)**; no cross-league portability. AI/CPU teams have **no wallet** and cannot grant, hold, stake
or spend (a ledger account requires a user id). Online leagues only: solo saves are editable client-side, so no authority
exists to hold a ledger.

### 3.2 Faucets
**Status key used below.** **[APPROVED RULE]** an owner policy. **[APPROVED PLAYTEST]** a number the owner approved on 2026-12-22 *for modelling and playtesting only*: not proven balanced, and approving it enables nothing. **[RECOMMENDED]** my proposal, not approved. **[P]** provisional, no approval.
| Source | Value and status | Notes |
|---|---|---|
| Starting balance | 600 **[P]**; *the same for every human* **[APPROVED RULE]**; the amount is unapproved | Once per (user, league) |
| Seasonal allowance | **240 Credits per eligible human [APPROVED PLAYTEST]**, distributed across the actual blocks so every supported format issues the same total: installment i = `floor(240·i/n) − floor(240·(i−1)/n)` ⇒ NFL 60/60/60/60, humans-only 120/120 **[APPROVED RULE: equal total and exact deterministic rounding]** | Installment i is credited when window i opens (§14.1). Late joining, inactivity, departure and delegation eligibility are separate and **not approved** |
| Fantasy weekly result | win **20**, tie **10**, loss **5** **[APPROVED PLAYTEST]** | Head-to-head result against any opponent, AI included **[APPROVED RULE]** |
| Weekly high score | **+10** **[APPROVED PLAYTEST]**, judged across all ten teams; **each tied human receives the full bonus; an AI receives nothing** **[APPROVED RULE]** | |
| Fantasy lineup participation | **No participation reward and no provenance-based eligibility is approved.** Whether weekly results pay only for human-set lineups is **undecided** (the model shows both) | Earlier proposals of 5/week for human-set lineups are withdrawn |
| Season placement, ranks 1-10 | **200 / 120 / 70 / 70 / 40 / 20 / 10 / 10 / 0 / 0 [APPROVED PLAYTEST]**, by overall rank among all ten **[APPROVED RULE]**; AI-held places unissued, never redistributed | Issued only to accounts that are current members at season completion (§14.2) |
| Relief grant | top up to **120** at a block open, max **2×/season** **[P]** | The only catch-up |
Hard clamp: nothing mints more than **1,000 Cr per user per season** (excess unpaid, logged).

### 3.3 Sinks and limits
- **Event tickets**: 80–250 Cr; **max 3 positive self tickets per user per season** whatever the balance.
- **House margin** ~8% single, ~12% parlay (a sink); **balance cap 2,000**; **rollover** in this order: settle futures → pay
  fantasy placement → decay → new allowance. Decay: first 800 carry 100%, above that 40%, carryover max 1,400.
- **Wager limits**: min 10; max `min(100, 25% of available)` per ticket; **250 open stake per block**; parlay stake ≤ 50;
  payout cap 800/ticket; block net-win cap 400 (the quote shows the already-clamped `maxPayout`); futures reserve ≤ 25% of
  available and ≤ 200/season.
- **Own-team-backing wagers [RECOMMENDED, not approved]** carry half these stake limits (§4.5).

### 3.4 Membership
| Event | Wallet | Open wagers | Unapplied event purchases |
|---|---|---|---|
| Late join | Start balance; allowance only for unopened blocks | Cannot enter closed markets | Untargetable by purchased *negative* events for 1 checkpoint [RECOMMENDED] |
| Voluntary leave / removal | Frozen, kept; rejoin/readmit restores | **Stay live**, settle into the frozen wallet (refunding on leave would let a user void a losing future by leaving) | Cancelled and refunded |
| GM fired / takes a different team | Account-level wallet unchanged | A wager now **against** the user's new team is voided and refunded at takeover (R5 would otherwise be violated); a wager *for* it stays | Cancelled and refunded if the buyer's team changed |
| Team vacated to CPU | Frozen | As leave | Cancelled and refunded; CPU never inherits a purchase |
| Franchise identity | Markets key on franchise id, not name; unmappable ⇒ void + refund | | |
R6 season exclusions are **kept** through leave/rejoin within the same season, so leaving does not reset them.

### 3.5 AI fantasy teams
They may fill matchups and standings and affect no wallet: no ledger account; **placement Credits are assigned on the
human-only rank** (an AI never occupies a payout slot); beating an AI pays the normal weekly amount; a CPU-run seat earns
nothing for anyone; no AI wager or purchase exists. The fantasy-side flag and rank source are **UNANSWERED** (§11).

---

## 4. Wager/purchase conflicts: what is enforceable, exactly

**Own-team betting [OWNER-CONFIRMED]:** limited to **outright game wins** and **division-winner / championship-winner futures**. Own-team spreads and totals are excluded. Own-team conference-winner futures are not in the confirmed list and stay unavailable until asked (D4b).

### 4.1 Two different claims I conflated
In revision 1 I called "no conflicting events while holding a wager" unenforceable. That mixed two questions:

| | Question | Enforceable? |
|---|---|---|
| **A. Same account** | Can the system stop *one user* from both holding a wager and buying an event that touches the same team? | **Yes, fully**, if "touches" is defined by **set membership on authoritative records** (§4.2–4.3), which is decidable at acceptance. |
| **B. Cross-account** | Can it stop *user A* buying an event against T while *user B* bets on T? | **No.** Nothing in the game can establish that A and B coordinate (§4.6). |

What I rejected was a *causal-influence* definition: "refuse any event that could influence a game I hold a wager on". That
is undecidable because a purchased effect is not local to the next game: a −2 rating lasts the whole season (existing rule),
changes every later game of that team, moves standings, tie-breakers, seeds and strength of schedule, changes the
opponents' opponents' results, and so moves futures on teams that never faced it. Enumerating "affected" games by causal
reach either bans nearly everything or silently misses cases. The approved rules R5–R7 are **not** that rule: they are keyed
to named teams, which is exactly the enforceable form (A). The design below implements R5–R7 as written and documents the
indirect remainder as a limitation.

### 4.2 Definitions
`participants(leg)` = the teams *named* in a wager leg. `affected(leg)` = participants plus the teams that directly compete for
the same outcome, fixed at market publication and stored with the market.

| Market | participants | affected (used only if the D4 extension is approved) | "Against own team O" [R5] |
|---|---|---|---|
| Game moneyline | both teams | same | Selecting the **opponent** of O. Backing O to win outright is **allowed** |
| Game spread | both teams | same | **Own-team spreads excluded entirely [OWNER-CONFIRMED]** (either side) |
| Game total (over/under) | both teams | same | **Own-team totals excluded entirely [OWNER-CONFIRMED]** |
| Division winner, pick U | {U} | U's division (4 teams) | Picking any **other** team in O's division |
| Conference winner, pick U | {U} | {U} ∪ U's division | **Not** treated as against (below) |
| Championship, pick U | {U} | {U} ∪ U's division | **Not** treated as against (below) |
| Parlay | ∪ legs | ∪ legs | Any leg that is against O |
For conference/championship markets, treating "another team wins it" as "against O" would bar 15–31 selections for every
user, yet is the least manipulable direction (tanking one's own season to cash a rival's long-shot title ticket).
**[RECOMMENDED]**: not counted as against in V1; disclosed as residual. Awaiting owner (D4).

### 4.3 Rules (all same-account; all checked under the user's wallet lock)
Authoritative records, outside the league document: `wagers` (user, ticket, legs, status accepted/settled/voided),
`event_purchases` (user, target team, kind, status), `team_exclusions(user, season, team, reason)`.

- **C1, never against [R5].** Refuse a leg that is *against* the user's own team (table above). Backing own team to win
  (ML, spread cover, division/conference/title pick of own team) is allowed.
- **C2, events refused while a conflicting wager is open [R7].** Refuse an event purchase for or against team T if the user
  holds any **accepted, unsettled** wager whose `participants` include T (D4 extension: whose `affected` includes T). The hold
  clears when the wager settles or is voided.
- **C3, wagers refused after an event [R6].** When a purchase is **accepted** (not applied) for or against T, write
  `team_exclusions(user, season, T)`. Refuse any wager whose `participants` include T for the **rest of that season**. That
  covers both sides of any game involving T: the user acted on T, so any wager that profits from T's outcome is out.
- **Consequences, stated plainly.** (i) A user who buys a positive event for their own team can no longer back that team that
  season; (ii) a user who backs their own team cannot buy it an event until the wager settles (futures: until the Super
  Bowl); (iii) none of this applies in release 1, which has no betting.
- **Timing.** Exclusions attach at purchase *acceptance*, not application, so the checkpoint delay cannot be used. An
  exclusion persists for the season even if the purchase is later refunded for target ineligibility **[RECOMMENDED]**
  (closes buy-refund cycling); it is released only if the system voids the purchase *by rule* (§8.4). D4 asks.
- **Races.** A bet and a purchase submitted together from two tabs must not both pass. Both paths take the same
  `SELECT … FOR UPDATE` on the user's **wallet row**, then evaluate C1–C3 on committed records, so one sees the other.
- **Decisive property:** the rule needs only `(user, team)` set lookups on records the same service writes; it never asks
  "could this change a result".

### 4.4 Indirect effects that remain (documented, not eliminated)
With the approved core (participants only), a user holding "KC wins the division" is not stopped from buying an event against
DEN (same division); the D4 extension stops that, but a user holding "KC wins the title" can still buy an event against a
team in the other conference that KC might meet. No set definition removes this without barring events for every user
holding any future. It is stated as a limitation; futures sizes are small (§3.3) so the value an indirect nudge can move
is small. It is **not** claimed to be zero.

### 4.5 Own-team backing and information edge
A GM knows their own plan, injuries and (after reveal) events; quotes are priced from **public** inputs only (§6.2). Backing
your own team therefore carries a private-information edge that the approved rule permits. Options in order of
recommendation: (1) **half stake limits and at most one own-team parlay leg [RECOMMENDED; not approved]**; (2) publish the
information-gap measurement (§6.2) and leave limits normal; (3) a **[DEPARTURE]** restricting own-team parlays or markets.
Awaiting owner (D4). Backing also aligns incentives with winning, which is why R5 allows it.

### 4.6 Cross-account collusion: what the game can and cannot do
| Scenario | Prevent? | Constrain / disclose |
|---|---|---|
| A buys an event against T, B (another account) bets on T | **No** | Small capped magnitudes (§7); per-target caps and shield; buyer named to target and league; stake caps; the house margin makes a ring a net loss unless the edge per event is large; commissioner read-only audit; **flag** (never penalise) co-occurrence of A's purchase and B's winning wager |
| A tanks fantasy/lineups to feed B | No | Flat rewards make a gifted win small; AI opponents also pay a win, so a human gains no more by a tanking friend than by an AI |
| One person, two accounts | **Cannot detect** | Per-league wallets, invite-code join (#152), no transfers |
| Same account, two tabs or retries | **Yes** | Wallet-row lock + idempotency keys |
No automatic account penalties, ever.

### 4.7 [DEPARTURE] option: block-level "wagers or purchases"
Per (user, block) allow only one of the two. Airtight for a single account but strictly stricter than R5–R7: it would stop a
user buying a self event while also backing an unrelated game that block. **Not adopted.** Default = approved team-based rules.
Question in D2.

---

## 5. Locks, ordering and preparation (R8)

### 5.1 Lifecycle per block
```
 A. checkpoint opens (previous block's advance committed): allowance, relief grant; previous settlements released
 B. MARKET PUBLICATION: quotes from PUBLIC inputs (§6), stored as immutable versions
 C. WINDOW OPEN: wagers and event purchases accepted (C1-C3 enforced)
 D. roster / game-plan / depth edits continue freely (they may invalidate any prepared block; irrelevant to markets)
 E. BACKGROUND PREPARATION (#155; optional cache; may run for the whole window; never read by anything that accepts a wager)
 F. AUTHORITATIVE ADVANCE: one transaction, in this order
      1. close the block's markets (market-window row; any later acceptance gets 409 closed)
      2. apply accepted event purchases to the league document
      3. run (or reuse a prepared) block simulation
      4. write settlement entries for every closed market (idempotent; tagged with a reveal gate for display)
 G. REVEAL at each GM's pace; their displayed balance releases settlements as they reveal, or all at next checkpoint open
 H. futures settle in the transaction in which the Super Bowl commits
```

### 5.2 Resolving the listed conflicts
| Conflict | Resolution |
|---|---|
| Rosters/plans change while prepared results are invalid | Preparation is a cache; quotes use public inputs fixed at publication; an accepted ticket never changes because a cache changed. |
| A game may already be privately simulated | Prepared output exists only in server memory (CONFIRMED), is consumed only by the advance transaction, and acceptance code has **no import path** to it (static check + test). After F.1 nothing is accepted for the block even though results sit unrevealed. |
| Purchased events alter simulation inputs | Purchases live in their own table until F.2. **Placing or buying never edits `league_state.state`, so it cannot invalidate preparation** (§5.3). The document changes only at F.2, inside the advance, as ordinary events already do. |
| Futures stay unsettled for many checkpoints | Reserved stake, stored odds, no re-pricing, no cash-out; settle once at Super Bowl commit; rollover runs after settlement. |
| Closing at prep start would shorten windows | Rejected. Preparation start is not a market event; close is the advance, whose timing the league already knows. `closesAt` shows "when the league advances (phase deadline X)". |

### 5.3 Why placement does not delay or invalidate preparation [R8] — [VALIDATE]
- Wagers, wallets and purchases are rows in their own tables, **outside** the fingerprinted league document.
- Placement does **not** take the `league_state` row lock (confirmed workable, below). It takes (a) the user's **wallet row** `FOR UPDATE` (serialises
  that user's own actions, C1–C3) and (b) the block's **market-window row** `FOR SHARE`. The advance takes the window row
  `FOR UPDATE` after the league row (fixed order league → window → wallet), so close is atomic with every acceptance and
  placement never waits on a league action or an in-flight preparation.
- **CONFIRMED by the precompute agent (against #155 `cdd5dd4`, not re-verified against this design):** `noteCommit` fires only
  from `withLeagueLocked` after a `league_state` COMMIT; rows outside `league_state.state`, written in a separate transaction
  without `withLeague`/`withLeagueLocked`, never touch the prepared result, epoch or debounce. **Caveat that binds this
  design:** any wager data copied into a top-level league-document key is a sim input (unclassified keys count) and would
  invalidate preparation, so none may be. It also has no objection to the extra window-row lock after the league row
  (preparation holds no DB lock); the added close work must stay cheap, inside the existing advance transaction (which has a
  worker deadline and a checkpoint token), and must not mutate sim inputs while closing.
- The prepared-hit path applies a delta of league keys only; ledger rows are written by F.4 in the same transaction on both
  the prepared and the ordinary path and must be byte-identical (acceptance criterion 5).

### 5.4 Approaches considered
| | **Close at advance transaction (= R8, recommended)** | Wall-clock close before advance | Close when prep begins | Close at kickoff/reveal |
|---|---|---|---|---|
| Serial with all writes | Yes | Needs a second clock | n/a | n/a |
| Independent of #155 | Yes | Yes | No (prep restarts on every edit) | Yes |
| Bets on decided results | None | None | None | **Yes: impossible** (block decided before reveal) |

### 5.5 Edge cases
Commissioner force-advance or timeout closes at F.1 as always; it is **logged** to `events`, `closesAt` is published and an
inbox notice goes out 6 h before the phase deadline. A paused league accepts nothing and re-opens the same window unchanged.
Restart or a second process: markets and ledger are Postgres rows; losing a prepared result costs speed only. Playoff rounds
are not prepared (#155 scope) and have no V1 market. **Display gating is an experience rule, not integrity:** a user's
spendable balance includes settlements only after their reveal marker or the next checkpoint open; the invariant that matters
is that no accept/reject decision depends on a settlement that user has not yet seen.

---

**Replies received 2026-12-22.** Precompute (#155 head `6b9dbe8`, CI green, draft): confirms preparation finishing writes nothing and never advances/closes/locks; settlement and fantasy-week writes outside `league_state` are invisible to the fingerprint; `reveal` is fingerprint-irrelevant, so moving markers does not invalidate preparation; any NEW league-document key would count as a sim input unless classified in #155's `prepareCore.ts` (needs owner approval). Betting (#156): **declined to implement anything from §5.6**, citing a newer instruction from its user for an *exclusive turn-based betting draft* (turns, accepted selection removed for everyone, pass allowed, possible new readiness gate), which conflicts with §5.6's "no turn queue". It will carry settlement-in-advance, void rows and the unchanged rules once reconciled and will not change `correct()` or the wallet schema without explicit approval. UNRESOLVED CONFLICT, owner to reconcile.

**OWNER DECISION 2026-12-22: betting is an EXCLUSIVE, TURN-BASED DRAFT** (users take turns; an accepted selection is removed for everyone else; passing allowed; any new readiness gate must be proposed for approval). This **supersedes §5.6's "no turn queue" for betting only**; fantasy lineups, the advance-time lock, settlement in the advance transaction from authoritative saved games, void rows, rollover and all earlier rules stand. The draft's own design (turn order, turn end, pass rules, selection definition, opposing side, timer/auto-pass, readiness gate) belongs to the betting agent and is **not yet received**; until it is, treat every such detail as UNDECIDED. Design consequences to validate: exclusivity makes a selection a scarce resource, so first-pick and order fairness become economy questions (D17); a claim must be one atomic transaction (unique selection, reservation, turn pointer); an exclusive market is not a pooled one, so the §6 pricing and the C1-C3 exclusions apply per claim; a timer would be a real-time clock, which the owner previously excluded, so any timer is a proposal needing approval.

**Fantasy agent reply 2026-12-22 (PR #157 head `da67f05`, draft, CI green, per the agent):** it is HOLDING the outbox/batch/revision work until its own user confirms scope (my messages are not user instructions). Built: week facts with revision and key; AI teams flagged `human:false`, `userId` null; audited commissioner-only corrections (revision+1); season `completed_at`; lineup provenance; `REWARDS_APPROVED=false`, no `grant()`. Not built: outbox and consumer cursors, batched `week.revised`/`season.revised`, `supersedes`/`batchId`, `human_delegated`, durable per-week finalisation separate from lock, non-18-week completion tests. **Conflict with #155:** it keeps two top-level league keys, `fantasyFootball` and `fantasyJournal`, which are in the preparation fingerprint (the journal survives multi-block commit and hook failures); an edit to the journal during a decision window would invalidate preparation unless #155 classifies them irrelevant (owner approval) or the journal moves out of `league_state`. A lineup edit itself touches neither key.

**Betting agent draft design received 2026-12-22 (PR #156 head `852f1ba`, draft, off by default; its report, not verified by me):** draft per market window (futures ride the first window); a turn is one selection plus stake, or a pass, validated and committed atomically with its reservation and turn advance; an offering (`kind|subject|line|side`) is claimed by primary key; the opposite side stays open; nobody holds both sides; a parlay claims all legs or none; draft tables are outside the league document (no preparation invalidation); settlement in the advance transaction from saved games, idempotent, void rows for never-played games, forced finalisation before rollover; lock order league -> window -> draft -> wallet. **PROPOSALS awaiting owner approval (D17):** seeded-random first-window order then worst-record-first snake; 3 picks each; pass ends participation; completion when nobody is on the clock or the checkpoint closes the window; **a turn timer (`pick_timeout_hours`) that auto-passes, never auto-bets** (a real-time clock, which the owner excluded earlier); a **readiness gate** refusing a seated press at commissioner-advance stages while a GM is on the clock. Not done: `correct()` floor, `recovery_due`, wallet schema, fantasy consumption. Reveal overlay open under D7/D14.

### 5.6 Turn-based model and the settlement checkpoint (owner clarification, 2026-12-22)
**Owner-approved.** Betting and fantasy are **turn-based**: they ride the existing league checkpoints, with no separate clock,
queue, mandatory stage or readiness system. For an eligible regular-season block (`currentBlock`, `revealBlocks.ts`; four online
blocks 1-4/5-9/10-13/14-18, two in humans-only): (1) users place bets and set lineups during the block's decision window;
(2) readiness and the commissioner's advance follow the existing rules (`readyUp`, `humanGate`, `rosterGate`, `checkpointToken`);
(3) the authoritative advance atomically closes betting and locks lineups; (4) results and settlement progress at a shared league
checkpoint; (5) bets settle and fantasy scores post with nobody watching a broadcast. Background preparation may finish at any
time without advancing, closing or locking anything. Bet and lineup edits never invalidate preparation; NFL roster and game-plan
changes still do. **Readiness:** betting and lineup actions are never readiness gates and never clear or set readiness; an unset
lineup takes the automatic fallback; a GM may edit until the advance commits; the stale-press check already refuses a stale advance.

**What the code does today (inspected).** A block is simulated once, in the advance that **opens** it (`simulateBlock`), and is
revealed afterwards per GM (`reveal.ts` markers move only on a GM's own action, capped at the current block). Nothing forces a
reveal, so an unwatched week stays private to that GM indefinitely; that is why owner-reveal settlement (PR #156 today) can
leave stakes reserved without bound. Decisions for block k+1 are made while block k is being watched.

**Approved checkpoint (D14a, 2026-12-22).** The shared checkpoint that leaves a block **discloses that block's results to all GMs** and **settles** its eligible bets and fantasy rewards, in the same transaction as the authoritative advance (league row, window rows ascending, wallets ascending), from the **authoritative saved games**, never the prepared cache. Nobody has to watch a broadcast for a wager to settle or for settled Credits to unlock. During a block nothing outcome-derived exists in balances, receipts, reward facts, standings or recovery displays. **D14b (approved):** before shared disclosure, show only player statistics already permitted by the reveal rules; label partial fantasy totals clearly as partial; **withhold complete fantasy matchup results and standings until every contributing game is permitted to be disclosed**. A viewer's NFL reveal marker alone does not prove every game contributing to their matchup is public (a fantasy roster draws players from many teams and weeks); the check must be "all contributing games disclosed", not "my marker passed week w". **D15 (approved):** winnings and fantasy rewards become spendable **at their settlement checkpoint** (not a block later). **D16 (approved):** division futures settle at regular-season completion, championship futures at playoff completion, pending beforehand, settled before the applicable rollover/pruning, with no blanket refund of completed wagers; genuinely cancelled or void markets keep the separate void rules (§5.6 below).

**Checkpoint and funds-availability timeline (inspected in `windows.ts`, `phases.ts`, `seasonSegments.ts` at #156 `852f1ba`).** A betting window is open for the NEXT block from the moment the previous block starts until the advance that simulates it. Four online blocks: B1 weeks 1-4, B2 5-9, B3 10-13, B4 14-18; humans-only leagues have two blocks.

| Checkpoint (advance) | Settles and discloses | Closes window | Opens window | What this means for funds |
|---|---|---|---|---|
| Preseason -> Regular Season | nothing to settle | W1 (B1, plus the season's futures) | W2 (B2) | W1 stakes come only from the starting balance and allowance |
| B1 -> B2 (in-season; **no stage between**) | B1 | W2 | W3 (B3) | B1 proceeds settle at the same instant W2 closes, so W2 **cannot** use them; first usable in **W3** |
| B2 -> Trade Deadline (**a stage**) | B2 | none (W3 stays open through the deadline stages) | none | B2 proceeds are spendable in **W3** for any turn taken after this checkpoint |
| Deadline -> Regular Season | nothing | W3 | W4 (B4) | |
| B3 -> B4 (in-season; **no stage between**) | B3 | W4 | none | B3 proceeds cannot fund W4; first usable in **next season's W1** (and B1+B2 proceeds were already usable) |
| Regular Season -> Playoffs | B4 and division futures | none | none | usable in next season's W1 |
| Playoffs -> Offseason | championship futures | none | none | usable in next season's W1 |
| Humans-only: B1 -> Deadline stage -> B2 | B1 at the first | W2 at the second | (W2 opened during B1) | B1 proceeds usable in W2 |

**Funds gap: OWNER-APPROVED 2026-12-22 (accepted as is, no new stage, no changed advancement).** A user may stake only Credits **available when their betting turn occurs**. Settlement proceeds become spendable at the settlement checkpoint. Proceeds cannot fund a window that has already closed, **including one that closes in the same advance**; later proceeds fund later windows. The earlier "recommendation to accept" and any wording that implied the gap was undecided or universal are superseded: it arises only at the in-season segment advances (NFL B1->B2 and B3->B4), never at a stage boundary (deadline stage, playoffs, offseason). **Interface rule:** show pending Credits as pending, with the control that settles them (for example "Settles when the league leaves Weeks 1-4"), and never imply immediate reuse; a window that has closed shows no pending funds as available to it.

**Timeline by supported format** (windows from `windows.ts`):
| Format | Window -> block | Funds from earlier blocks usable in the window |
|---|---|---|
| NFL, four blocks (B1 1-4, B2 5-9, B3 10-13, B4 14-18) | W1->B1, W2->B2, W3->B3, W4->B4 | W1: starting balance and installment 1 only. W2: not B1 (settles as W2 closes). W3: B1, and B2 for turns taken after the deadline-stage checkpoint. W4: B1 and B2, not B3. Next season's W1: all of B1-B4 and both futures kinds. |
| Humans-only, two blocks (B1 weeks 1..deadline, B2 the rest) | W1->B1, W2->B2 | W1: starting balance and installment 1 only. W2: B1 for turns taken after the B1->deadline-stage checkpoint (a stage lies between, so no gap). Next season's W1: B1, B2, futures. |


**Rejected:** settling internally at the opening advance with display gated per GM: spendable balance would reveal the result;
and gating on each owner's reveal (today's design), which can strand stakes.

## 6. Betting markets and pricing (R9)

### 6.1 Scope [APPROVED] and what is available when
Single-game markets, futures and parlays are **in scope**. A market type is **available only when its pricing is validated**;
otherwise it is not shown and any request is refused ("unavailable"), never approximated.

| Market | Pricing method | Status |
|---|---|---|
| Game moneyline | Engine's measured rating-gap logistic (`analysis/30_win_probability.ts`, 47,616 games; coefficients in `ui-source/src/sim/win-probability.ts`) | **[VALIDATE]** re-fit per `talentImpact` setting and for the current engine (coaching, synergy, realism pass); gate §6.4 |
| Spread, totals | None validated (real `points_sd` 9.93 vs engine 9.6–9.9 says nothing about per-matchup margin distributions) | **Unavailable** until a measurement pass |
| Futures | Monte Carlo over the schedule with pricing-only randomness | **[VALIDATE]**, gated like §6.4; **unavailable** until then |
| Parlays | Product of leg odds × flat margin, admitted combinations only | **[VALIDATE]** correlation study (§6.3); **unavailable** until then |

### 6.2 Estimating probability without the outcome or private inputs
1. The pricing module **never touches the game key, seed, prepared output or any result.** It uses its own domain-separated key
   and cannot import `simulateBlock`, `prepare*` or `replayInputs/Book`.
2. **Public inputs only**: team strength index at publication and venue. **Not used**: game plans, `potential`, unrevealed
   events, anything `privacyView.ts` or `redactRandomEventsFor` strips; otherwise quotes would leak the plan they price.
3. The engine costs ~45 ms/game (derived from #155's reported 2,189 ms for 48 preseason games), so per-game Monte Carlo at
   quote time is too slow; the fitted logistic is the only fast, already-measured method. It was measured at
   `talentScale = 1`; the new-league default is 1.5, so a coefficient set per setting is required.
4. The **information gap** between public-input price and full-information probability (plans, injuries, events) is **unknown
   until measured** [VALIDATE]. I do not claim prices are fair.

### 6.3 Parlays
Correlation sources here: the same team in two legs (injuries and depth carry across weeks within a block), the same game in
two markets, shared opponents. Admitted subset: **2–3 moneyline legs, distinct teams, no same game, one block, no futures leg,
each leg obeys C1.** Everything else is rejected with an explicit reason, never multiplied through. Price = product of leg
decimal odds × flat parlay margin, capped at 8.0×. **Independence is assumed only for admitted combinations and must be
measured**: simulate seasons and require pairwise |ρ| < 0.02 (provisional) between admitted legs; a combination that fails
leaves the subset. A pushed or voided leg drops out and the ticket reprices from stored `oddsBps`.

### 6.4 Launch gate for any market type
≥2,000 production-engine games; probability deciles within ±3pp; published information-gap measurement; owner sign-off.

### 6.5 Quotes, rounding, settlement
- Odds stored as integer `oddsBps` (decimal × 10,000); fractional is display only. `payout = floor(stake × oddsBps / 10000)`
  (rounds to the house); leg odds clamped to [1.20×, 8.00×]; markets outside p ∈ [0.12, 0.85] not offered; profit ≥ 1 Cr.
- Quotes are immutable versions with expiry; a stale or expired quote returns `409 stale_quote` with the new quote and
  **never** accepts at a different price.
- **Push** (moneyline tie, exact spread/total): leg odds 1.00; a single-leg ticket refunds. Half-point lines only. **Void**
  (game not played, voided by rule): refund, leg removed; all legs void ⇒ refund.
- **Results are never "corrected"**: authoritative at block commit and immutable. The only alternative settlement is a
  **void by rule** (§8.4). Any document-level restore/undo must void the affected markets and not reopen them (otherwise: bet,
  see result, undo, rebet). A branch named `engine-lock-and-dynasty-undo` exists; I have not reviewed it **[VALIDATE]**.

---

## 7. Event purchases

Mechanism: reuse `random_events_design.md` unchanged (six categories, tier Minor 50 / Moderate 35 / Major 15, 10 variants,
`EventAbsence`, `eventRatings`, replay). A purchase adds an **extra event slot** at a chosen checkpoint: the buyer fixes
category and sign; **tier and variant are drawn from the league's hidden-draw key** (#152) with label `purchase|<ledger id>`,
so a retry cannot reroll and the buyer cannot influence the dice. Effects land on the **next** block (existing rule).

### 7.1 Release-1 catalog: positive, self-targeted [APPROVED scope; prices and limits P]
| # | Ticket | Price [P] | Guaranteed | Randomized (published) | Max · duration | Limits | Refund |
|---|---|---|---|---|---|---|---|
| E1 | Cap windfall | 120 | + cap room | $1M/$2M/$3M (50/35/15) | $3M · this year at preseason/deadline, next year at the season checkpoint (existing) | 1/checkpoint | n/a |
| E2 | Early return | 150 | one injured player returns early | −1 wk / −2–3 wk / rest of season | existing | needs ≥2 wk remaining at application | 100% if none |
| E3 | Rating lift | 250 | +1…+3 on one starter (drawn) | +1/+2/+3 | +3 · rest of season, never preseason games; repeats on a player count half (existing) | 1/season | 100% if no eligible starter |
| E4 | FA appeal | 100 | small bonus on offers | small/medium/large | existing · through next FA | 1/season | n/a |
| E5 | Fan goodwill | 80 | + fan meter | small/medium/large | ±40 bounds, ×0.75 fade (existing) | 1/season | n/a |
Global: ≤3 positive self tickets/season; a user in the bottom third of **fantasy** rank pays 75% [RECOMMENDED] (a Credits-only
axis, so not farmable through football). A ticket may exclude Major (draw renormalised 59/41/0) at a lower price.

### 7.2 Later catalog: opponent-targeted (Phase D; **restrictions awaiting approval**)
| # | Ticket | Eligible target | Guaranteed · randomized | Max | Notes |
|---|---|---|---|---|---|
| N1 | Cap squeeze | a franchise on the buyer's **next-block schedule** | cap hit on **next** season; Minor 70 / Moderate 30, **no Major** | $2M | refund if it would breach legality at purchase |
| N2 | Rating dip | same | −1/−2 on one non-QB starter | −2 | one per target per season |
| N3 | Short setback | same | 1-week absence, non-QB, non-K/P, must leave a dressed man | 1 wk | one per target per checkpoint |
Limits: ≤1 purchased event applied per team per checkpoint; ≤2 purchased negative events per target per season; ≤1 per
(buyer, target) per season; **target shield** (immune until after the next checkpoint once hit); **no punching down** (target
not more than 3 NFL wins behind the buyer); buyer ≤2 negative purchases/season; **late joiners untargetable for 1
checkpoint**. R6 applies: the buyer is excluded from betting on the target for the season.
**Excluded entirely:** Moderate/Major setbacks, long or season-ending injuries, QB1 injuries, **any negative owner/fan meter**
(job-security path = back-door GM firing), Hooded Figure interaction, retirement, contract/guarantee/trade-value changes,
depth-chart or game-plan edits, account penalties, anything that removes a GM decision.

### 7.3 Visibility and refunds
| Who | Sees |
|---|---|
| Buyer | Receipt at purchase; outcome when their reveal marker passes |
| Target (human) | After the block before it reveals (existing rule): the event, that it was **purchased**, and **who bought it** |
| Commissioner | Read-only audit view only |
| Others | Existing rule: human-team events public after reveal; buyer named on negative purchases (deterrence) |
| CPU target | Existing redaction (CPU owner/fan events hidden); buyer named |
| Before application | Nobody but the buyer; server-redacted like `redactRandomEventsFor` |
Ineligible target at application ⇒ 100% refund with the reason. Ineligible buyer (left, removed, team changed) ⇒ cancelled,
100% refund. Pause/void/undo ⇒ refund. Server retry ⇒ same ledger id, same dice, never double-applied.

---

## 8. Authority, ledger, fairness

### 8.1 Ledger concept
Append-only `points_ledger` (proposed names, §9): `kind` (earn.* / reserve / release / settle / spend / refund / decay /
adjust), signed integer amount, **`idempotency_key` UNIQUE**, refs (market, ticket, purchase, fantasy week, season, block),
`visible_at` (reveal gate), actor (user/system/commissioner-audit). `points_accounts` holds `available`/`reserved` as a
**same-transaction cache** of ledger sums with `CHECK ≥ 0`. No update or delete of a posted row; corrections are new entries.
- **available** = released earn/settle/refund − spends − open reservations; **reserved** = open stakes. Balance cap and decay
  apply to available + reserved.
- Key examples: `earn:{L}:{S}:alw:b{n}`, `earn:{L}:{S}:w{wk}:{fantasyTeam}:rev{r}`, `stake:{ticket}`, `settle:{ticket}`,
  `spend:{purchase}`, `refund:{purchase}`. An insert that hits an existing key is a no-op returning the existing row.

### 8.2 Atomicity, concurrency, restarts
Accept = one transaction: lock wallet row → check market status, quote version/expiry, C1–C3, caps → insert reservation +
ticket. Advance and acceptance serialise on the market-window row: a ticket either precedes close (accepted → settled) or
gets `409 closed`. Client retries use an idempotency key; restarts and multiple processes change nothing because correctness
lives in Postgres rows (prepared output is explicitly outside it). Settlement commits atomically with the block's games; a
failed advance rolls its settlement back with it. Stale quotes never silently re-price.

### 8.3 Caps are server-side
Stake, block budget, payout cap, net-win cap, ticket counts and futures reserve are checked in the transaction that writes
the reservation; the quote's `maxPayout` is already the clamped value.

### 8.4 Settlement correction and reversal (revised: no silent flooring)
Results are immutable; a reversal is a **void by rule** (e.g. restore past close) or a **reward correction** (§8.8). Every
negative adjustment keeps three quantities **separate**:

| Quantity | Meaning | Sign |
|---|---|---|
| **Signed adjustment** | The full amount of the correction, recorded permanently as one ledger entry, never reduced or rewritten | negative or positive |
| **`available`** | Spendable balance after the adjustment is applied against *unreserved* funds only | ≥ 0 |
| **`recoveryDue`** | The part of a negative adjustment that could not be taken from `available` | ≥ 0, outstanding |

A −130 correction against 60 available posts one entry of −130 with `available_delta −60` and `recovery_delta +70`; it is
**not** recorded as −60 and the remaining 70 is **not** discarded. The adjustment never debits `reserved` stakes, never
touches unrelated entries, and never rewrites history. Stake refunds are unaffected: a voided wager returns its stake to
`available` in the same transaction before any reversal of its profit is applied.

**State per user.** `available` A, `reserved` R, `recoveryDue` D (account-level, attributed per logical reward as `d_r`, so
ΣD_r = D), plus per reward `recognized` E and `lastAppliedRevision`. Invariant for each reward: Σ signed ledger entries =
E − original entitlement, and Credits the reward has net-delivered to the wallet = E + d_r.

**Rules.** *Negative* delta: take `min(|delta|, A)` from available (never from R), record the rest as `d_r` and D.
*Positive* delta (a later correction): first repay **that reward's own** `d_r` in full, only the remainder is spendable; one
signed entry carries all three parts (`available_delta`, `recovery_delta`). A positive correction restores an entitlement, so
it is **not** a new earning and is never itself offset against *other* rewards' recovery. **Refunds and released reservations**
return the user's own Credits (R→A, same amount, one transaction): they are **never** offset and never reduce D, and D is never
netted against A or R, so no Credit is counted twice (check: `A + R − D` is unchanged by a refund; a loss or win changes it by
exactly the wager result). Until D13 is approved **no collection happens**: D accrues and is displayed only after reveal.

**Recovery policy: OWNER-APPROVED 2026-12-22 (D13a-d).** Collection is approved; the reward AMOUNTS are not.
- **D13a** shortfalls from corrected, already-spent awards are **recovered**, not forgiven immediately.
- **D13b** each eligible incoming grant is offset by **50%, rounded down (`floor(0.5 × grant)`), capped at the remaining recovery**; the user always keeps the rest. Oldest recovery first.
- **D13c** eligible income is **block allowances, fantasy weekly rewards and fantasy season-placement rewards** only. Approving collection from a category does **not** approve that category's amount (amounts remain provisional).
- **D13d** **no automatic forgiveness or expiry.** Recovery persists across seasons until repaid. Any future forgiveness policy needs a separate owner approval; no `adjust.forgive` entry is ever written automatically.
- **Never eligible for general recovery:** stake refunds, released reservations, wager payouts (stake and profit), relief grants, event refunds. Reserved stakes are never debited to collect recovery. Positive corrections cancel recovery **attributable to the same reward** first, at 100%, regardless of the 50% rate; only the remainder is spendable. A positive correction is not an eligible grant for other rewards' recovery. Known gap: a user in recovery can still win Credits by wagering, accepted because payouts are earned risk.
- **Not yet enabled:** structure, collection and consumers stay off in the implementation until the betting agent ships and the owner enables them; the approval above is of the rule, not of any switch.

### 8.8 Reward entitlements and revisions (consumers and payouts stay DISABLED until reward rules and D13 are approved)
**Division of labour.** Fantasy emits authoritative corrected **facts**; the wallet/reward layer (betting agent, sole wallet
owner) derives the Credit **entitlement**. Fantasy never states an amount or a rule version.

**Complete facts.** Every revision is a **full restated fact** for its logical reward `(league, season, kind, week,
fantasyTeam, owner)`, never a patch. That is what makes skipping an intermediate revision safe (apply the latest; the
difference is taken from what was recognised). If fantasy ever emitted partial facts, skipping would be unsafe and revisions
would have to be applied strictly in order; the interface requires complete facts, and a partial fact is rejected.

**Correction batches.** A correction to a matchup, a weekly high-score award or a season ranking changes **several**
participants. Fantasy therefore publishes **one batch**: a single `week.revised` / `season.revised` outbox row carrying the
complete revised facts of **every affected team**, committed in one transaction (the batch id is unique). A consumer can never
see half a batch. Season rewards are emitted only after `season.completed` **and** with no open batch; a correction after
completion is a `season.revised` batch with all teams' complete final facts.

**Applying a batch (wallet side, one transaction).** Lock the batch row (second consumer waits, then sees it applied and
no-ops); lock entitlement rows by `logicalId`, then wallet rows by ascending user id; for each entitlement:
1. key `reward:{logicalId}:r{n}` exists ⇒ no-op (duplicate);
2. `n ≤ lastAppliedRevision` ⇒ zero-amount `stale_revision` audit entry, no balance effect (out of order);
3. else `E = entitlement(facts_n, pinned ruleVersion)`; `delta = E − recognized`; one signed entry split per §8.4; update
   the row. All entitlements of the batch commit together or not at all, so standings-derived rewards are never half-updated.
A reward appearing for the first time in a correction (e.g. the new high-score holder) takes the rule version pinned for that
week at its first finalisation. AI-owned facts (no `userId`) never create an entitlement; the wallet refuses a grant with no user id.

**Privacy.** Facts carry `visibleAt (phase, week)`. Balances, D, receipts and any client response derived from the outbox
reflect an entry only once the viewing user's reveal rules permit it; the outbox is a server-only read, never an endpoint.

**Worked examples.** Approved playtest rewards: weekly win 20, tie 10, loss 5, high score +10 (no participation reward); season
placement 200 / 120 / 70 / 70 / 40 / 20 / 10 / 10 / 0 / 0. All figures are reproduced by `python3 docs/points_economy_model.py recovery`
(which asserts them). Format `A / R / D` = available / reserved / recoveryDue.

| # | Situation | Revisions and entitlement | Ledger entries | Result (A/R/D) |
|---|---|---|---|---|
| 1 | **Award increases** | weekly r1 loss 5 → r2 win 20 | +15 | recognised 20 |
| 2 | **Decrease, funds available** | r1 win 20 → r2 loss 5, A 300 | −15 (A −15) | 285 / – / 0 |
| 3 | **Decrease after spending** | season r1 1st 200 → r2 3rd 70, user holds 60 / 100 / 0 | **−130 (A −60, D +70)**, R untouched | 0 / 100 / 70 |
| 4 | **Same correction delivered twice** (or two consumers) | r2 delivered twice | −15 once; second hits key `…:r2` ⇒ no-op | unchanged |
| E1 | **Negative then positive** (continues 3) | r3 → 2nd 120: delta +50; r4 → 1st 200: delta +80 | +50 (D −50, A +0); +80 (D −20, **A +60**) | after r3 0/100/**20**; after r4 **60/100/0**, i.e. exactly the pre-error state; ledger −130 +50 +80 = 0 |
| E1b | Allowance while D = 70, approved policy | grant 60, offset floor(0.5×60)=30 | one grant entry +60 (A +30, D −30) | 30 / 100 / 40; a refund or payout of the same size is **not** offset |
| E2 | **Out of order** | weekly r1 win 20, r3 win+high score 30, r2 loss 5; arrival r1, r3, r2 | +20, +10, stale r2 = 0 | A 30, identical to in-order arrival (20 → −15 → +25) |
| E3 | **Corrected matchup** (batch of 3): week 5, B's corrected 131.0 beats A and the week's high score | U1 (A) win 20 → loss 5; U2 (B) loss 5 → win + high score 30; U3 (old high score, win) 30 → win 20 | −15 (U1 has only 10: A −10, D +5); +25; −10 | U1 0/0/5; U2 40 → 65; U3 500 → 490; ledger nets 0, spendable nets +5 with 5 owed |
| E4 | **Corrected season ranking** (one batch restating all ten teams; T1-T3 are human here): T3 moves 3rd → 1st, T1 1st → 2nd, T2 2nd → 3rd | T1 200 → 120; T2 120 → 70; T3 70 → 200; the other seven unchanged | −80; −50 (T2 has A 20: A −20, D +30); +130 | T1 500 → 420; T2 0/0/30; T3 0 → 130; ledger nets 0 |
| E5 | **Reserved stake while recovery exists**, user at 0 / 100 / 70 | stake settles or refunds | lost: R −100; void: R −100, A +100; won at 2.00: R −100, A +200; later +130 correction: D −70, A +60 | lost 0/0/70 (`A+R−D` −100); void 100/0/70 (**0 change, no offset, no double count**); won 200/0/70 (+100); correction 60/100/0 (+130) |

| E6 | **Approved policy over time, no expiry** (D = 70, A = 0): allowance 60; fantasy weekly win 20; weekly loss 5; stake refund 100; season rollover; allowance 60 | offsets floor(0.5×60)=30; floor(0.5×20)=10; floor(0.5×5)=2; refund not eligible = 0; rollover = 0 (no expiry); last allowance capped at remaining 28 | posted as one entry per grant, each with `recovery_delta` | after each step A/D: 30/40; 40/30; 43/28; 143/28; 143/28; **175/0**. Grants 145 = 70 recovered + 75 spendable; refund 100 spendable; 175 = 75 + 100. A grant of 1 offsets 0 (floor); a remaining recovery of 5 against a grant of 60 offsets 5 and delivers 55 |

In 3 and E5 the −130 was taken only from the 60 available; the 100 reserved stake is never debited and the 70 is neither
discarded nor hidden. In E3 and E4 the batch is atomic: all users update together or none do, so a ranking is never half-applied.

### 8.5 Abuse summary
Prevent: wagers against own team; conflicting same-account wager/purchase pairs (C1–C3, including races); reroll by retry;
quotes leaking hidden plans; bet-after-undo; double minting. Constrain: AI farming, multi-accounting (invite-gated), tanking
(flat rewards), griefing (shield, per-target caps). **Cannot prevent, only disclose:** cross-account collusion and one person
on two accounts (§4.6).

### 8.6 Commissioner limits
May: pause/resume, force-advance (logged), remove/readmit (existing), enable/disable the economy per D9, read the audit
page. May **not**: edit balances, grant/remove Credits, void an individual ticket, reopen a market, change odds or caps once
tickets exist, see pending tickets before close. A mistake is repaired by the league-level void rule, refunding everyone
equally; every economy action writes a public `events` row. The commissioner is bound by C1–C3 and has no extra Credits.

### 8.7 Privacy
Ticket contents, stakes, balances and purchases are owner-private until the reveal marker passes; the commissioner sees closed
data only. Pricing key, hidden-draw key and prepared output are server-only; logs carry ids, durations and reasons only.

---

## 9. Wallet and ledger ownership; interface

**ASSIGNED by the product owner (relayed 2026-12-21): the betting agent is the sole implementation owner of the shared wallet
and ledger; fantasy and event purchases are clients. Betting agent ACKNOWLEDGED (2026-12-21; see §11). Fantasy agent: PENDING (notified,
none received).** The module is the betting agent's `economy-core`. It already designed `points_accounts` + `points_ledger` and offered to ship the minimal
schema if none is on master. It is delivered as a **standalone change that can merge before betting** (release 1 needs it for
fantasy grants and event spends); betting layers on top, disabled (R2). Fantasy and event purchases are **clients**. I am
**not** building a wallet. If the betting agent declines, the owner names one.

All calls run inside a transaction already holding the relevant locks.

| Call | Purpose |
|---|---|
| `grant(wallet, amount, key, kind, refs, visibleAt?)` | allowance, fantasy rewards, relief, starting balance (idempotent) |
| `reserve(wallet, amount, key, ref)` / `release(key)` | stake hold / full refund of an unsettled hold |
| `settle(key, payout)` | consume a reservation, credit payout (0 = loss) |
| `spend(wallet, amount, key, ref)` / `refundSpend(key)` | event purchases and their refunds |
| `applyRewardRevision(logicalId, revision, facts)` | §8.8: derive entitlement under the pinned rule version, post the difference once; **disabled** until reward rules are approved |
| `correct(key, delta)` | a negative delta records the full signed entry, reduces `available` toward 0, and records the remainder as `recoveryDue` (§8.4); never floors silently |
| `recordExclusion(user, season, team, reason)` / `assertNoConflict(user, season, teams, intent)` | C1–C3; **one shared registry used by both bet acceptance and event purchase** |
| `view(wallet, revealMarkers)` | reveal-gated balance and receipts |
Amounts, caps and prices come from one **economy config object**, never constants. Fantasy's side (**proposed**):
`FantasyWeekFinal {league, season, week, team, fp, result, highScore, lineupSetByHuman, revision}` and
`FantasySeasonFinal {league, season, placements[{team, rank, userId?}]}`, keyed as in §8.1.

---

## 10. Numerical model, worked examples, and what they do not show

Script: `docs/points_economy_model.py` (untracked; standalone; not part of any build). Reproduce with
`python3 docs/points_economy_model.py` (table) and `python3 docs/points_economy_model.py worked` (examples). Seeds are fixed;
two runs gave identical output.

### 10.1 Assumptions (all [P])
Five fixed behaviour profiles (casual, engaged, successful, unlucky, hoarder); weekly fantasy win probability exogenous
(.45/.50/.70/.30/.60); 18 fantasy result weeks (the fantasy PR schedules two round robins over 18 weeks); a 3% tie chance and a top-score chance of 0.10 x (wp/0.5)^2 per week are modelling assumptions; placement rank = 1 + the number of nine other teams that finish ahead (each with probability 1 - wp), so an average team expects 54; **every member is placed, whatever their lineup activity** (absence alone does not disqualify); casual sets 60% of lineups, which matters only in scenario B below;
spenders buy tickets evenly across blocks until the 3-ticket or balance limit, at a flat 160; engaged, successful and unlucky
place 6 single moneylines per block at p = 0.55 with an 8% margin; successful has a +2pp edge; relief grant, 2,000 cap and
decay as in §3 (the 1,000/season mint clamp is never reached). Placement is a simplified probability rule, not a simulated
fantasy league. **Whether weekly results pay only for human-set lineups is not approved either way, so the model prints both scenarios (A: every human-owned team week pays; B: only weeks with a human-set lineup).** Only casual differs. The 240 allowance is the approved playtest total (60 x 4, cumulative-floor installments). 4,000 users per profile, 5 seasons.

### 10.2 Result: median end-of-season balance (p10–p90), script output verbatim
```
-- weekly results pay for every human-owned team week (scenario A, NOT approved either way)
archetype | s1 income | end-of-season balance median (p10-p90) by season 1..5
casual    |  497 | 940 (750-1115) | 1201 (975-1388) | 1307 (1075-1494) | 1354 (1127-1533) | 1369 (1144-1558) | s1 bet net mean +0
engaged   |  521 | 613 (434-855) | 624 (394-941) | 637 (390-991) | 644 (387-1009) | 654 (398-1007) | s1 bet net mean -63
successful|  629 | 742 (560-996) | 878 (621-1183) | 968 (686-1262) | 1015 (717-1298) | 1032 (740-1316) | s1 bet net mean -36
unlucky   |  433 | 523 (347-766) | 466 (268-775) | 421 (248-776) | 395 (238-753) | 383 (239-716) | s1 bet net mean -63
hoarder   |  572 | 1170 (1115-1230) | 1521 (1461-1584) | 1660 (1599-1724) | 1716 (1654-1781) | 1739 (1678-1804) | s1 bet net mean +0
-- weekly results pay only for weeks with a human-set lineup (scenario B, NOT approved)
archetype | s1 income | end-of-season balance median (p10-p90) by season 1..5
casual    |  406 | 850 (655-1025) | 1065 (820-1262) | 1158 (916-1347) | 1199 (965-1380) | 1215 (991-1403) | s1 bet net mean +0
engaged   |  521 | 613 (434-855) | 624 (394-941) | 637 (390-991) | 644 (387-1009) | 654 (398-1007) | s1 bet net mean -63
successful|  629 | 742 (560-996) | 878 (621-1183) | 968 (686-1262) | 1015 (717-1298) | 1032 (740-1316) | s1 bet net mean -36
unlucky   |  433 | 523 (347-766) | 466 (268-775) | 421 (248-776) | 395 (238-753) | 383 (239-716) | s1 bet net mean -63
hoarder   |  572 | 1170 (1115-1230) | 1521 (1461-1584) | 1660 (1599-1724) | 1716 (1654-1781) | 1739 (1678-1804) | s1 bet net mean +0
engaged mean season-1 income 522
```
All values are approved playtest settings or provisional assumptions, not proven balanced. Scenario A is the default; engaged, successful, unlucky and hoarder are identical in both.

### 10.3 Worked examples: one concrete simulated user per profile (user 0, scenario A), `worked` output verbatim
These are single draws, not typical outcomes; use §10.2 for claims about typical behaviour.
```
casual (user 0): start 600
  S1: open 600 +allow 240 +relief 0 +fantasy 235 +placement 10 events -160 bets +0 -> end 925; rollover carry 850
  S2: open 850 +allow 240 +relief 0 +fantasy 235 +placement 40 events 0 bets +0 -> end 1365; rollover carry 1026
  S3: open 1026 +allow 240 +relief 0 +fantasy 210 +placement 20 events 0 bets +0 -> end 1496; rollover carry 1078
engaged (user 0): start 600
  S1: open 600 +allow 240 +relief 0 +fantasy 285 +placement 40 events -480 bets -153 -> end 532; rollover carry 532
  S2: open 532 +allow 240 +relief 0 +fantasy 190 +placement 70 events -480 bets -69 -> end 483; rollover carry 483
  S3: open 483 +allow 240 +relief 0 +fantasy 270 +placement 10 events -480 bets -69 -> end 454; rollover carry 454
successful (user 0): start 600
  S1: open 600 +allow 240 +relief 0 +fantasy 300 +placement 70 events -480 bets -153 -> end 577; rollover carry 577
  S2: open 577 +allow 240 +relief 0 +fantasy 310 +placement 70 events -480 bets +10 -> end 727; rollover carry 727
  S3: open 727 +allow 240 +relief 0 +fantasy 355 +placement 40 events -480 bets -99 -> end 783; rollover carry 783
unlucky (user 0): start 600
  S1: open 600 +allow 240 +relief 0 +fantasy 215 +placement 0 events -480 bets -153 -> end 422; rollover carry 422
  S2: open 422 +allow 240 +relief 0 +fantasy 140 +placement 70 events -480 bets -65 -> end 327; rollover carry 327
  S3: open 327 +allow 240 +relief 0 +fantasy 155 +placement 0 events -480 bets -80 -> end 162; rollover carry 162
hoarder (user 0): start 600
  S1: open 600 +allow 240 +relief 0 +fantasy 290 +placement 20 events 0 bets +0 -> end 1150; rollover carry 940
  S2: open 940 +allow 240 +relief 0 +fantasy 295 +placement 70 events 0 bets +0 -> end 1545; rollover carry 1098
  S3: open 1098 +allow 240 +relief 0 +fantasy 250 +placement 70 events 0 bets +0 -> end 1658; rollover carry 1143
```
Reading two rows: engaged S1 = 600 + 240 + 285 + 40 − 480 (three tickets at the model's flat 160) − 153 wager net = **532**,
under the 800 free carry so no decay. Hoarder S1 = 600 + 240 + 290 + 20 = **1,150**; carry = 800 + 0.4 × 350 = **940**.
(In the model each block buys `3/4` of a ticket on average, drawn at random per block and stopped at the 3-ticket cap or when
the balance is under the price, so a season buys 2 or 3 tickets: 320 = two, 480 = three. Real users choose; this is a
simplification.)
One quote worked by hand, outside the model: BUF moneyline at p = 0.509, 8% margin ⇒ odds 1/(0.509 × 1.08) = 1.819 ⇒
`oddsBps` 18182; stake 40 ⇒ `floor(40 × 18182 / 10000)` = **72** (profit 32).

### 10.4 What the model does **not** establish
- **Exploit resistance.** Five fixed profiles do not search for exploits. It models no adaptive user, multi-account ring,
  event-timing game, quote edge-seeking, parlay correlation or deliberate tanking.
- **Real-player balance.** Win rates, wagering and spending are assumed. Real skill spread, activity, league sizes (2–4 human
  leagues, humans-only two-block seasons) and churn are unmeasured. It says nothing about whether Credits are fun or whether
  3 tickets/season is right.
- **Football effect.** It does not simulate what events do to games. Magnitudes come from the approved random-event table and
  are untested for balance when purchased on demand and aimed (positive self events are chosen at the user's discretion,
  unlike rolled events).
- **Pricing truth.** Wagers are modelled as p = 0.55 plus margin; the real information gap (§6.2) is unmeasured.
- It does show **bounded drift under these five fixed profiles**: balances converge (hoarder ≈ 1.7k; successful ≈ 1.8× unlucky
  at season 5) because rewards are flat, stake caps absolute, ticket counts capped and carryover decays. A first parameter
  set (start 1,000, allowance 400, weaker decay) inflated every profile and pinned the hoarder at the 3,000 cap, which is why
  the current values are tighter; that is a reason to re-tune after playtest, not evidence of safety.
Required before enabling: an adversarial or agent-based exploit search (criterion 11) and a playtest.

---

## 11. Coordination status

| Counterpart | CONFIRMED | PROPOSED by me | UNANSWERED |
|---|---|---|---|
| **Precompute agent** (#155 `cdd5dd4`; provisional until re-integration with #152's next SHA) | Fingerprint = every top-level league key except nine irrelevant ones + job list (incl. hidden key) + build tag; silent, discard-only invalidation; prepared output in server memory only, consumed only by the advance transaction, nothing committed or visible earlier; committed documents byte-identical to an ordinary press; scope preseason + regular season only; **separate-transaction rows outside `league_state.state` never touch prep; no objection to the market-window lock order (2026-12-21)** | Wagers/wallet/purchases outside the fingerprinted document; placement takes wallet row + market-window `FOR SHARE`, never the league row; advance takes the window row `FOR UPDATE` after the league row. **Both now confirmed compatible by the agent (see §5.3)**; it states it has not re-verified against this design | Nothing outstanding from this agent |
| **Betting agent** (own session) | **Designated sole wallet/ledger owner by the product owner; ACKNOWLEDGED.** It reports (unverified by me; not yet pushed; draft PR planned) a module `online/src/economy/{config,ledger}.ts` on its branch `claude/points-betting`: `points_accounts` + append-only `points_ledger`, `ensureAccount/balanceOf/grant/reserve/release/settle/spend/refundSpend/correct`, account-row `FOR UPDATE`, all values from a config object adopting §3 defaults as provisional, betting off by default (`BETTING_ENABLED`). It built spreads/totals/futures with uncalibrated pricing, flag-gated. **Deviations/risks I recorded:** (1) it takes the `league_state` row `FOR UPDATE` for placement, which is *not* covered by the precompute agent's confirmation and so is an **unresolved risk to R8** (objection sent); (2) it refuses all own-team spreads, stricter than the approved "may back own team" (pending D4); (3) no block-level rule, as intended; (4) availability must be gated per market type. Owns betting only; proposed `points_accounts`/`points_ledger` and `grantStarting/reserve/release/settle/correct`; will ship a minimal schema if no wallet is on master; its numbers (start 1,000; 250/leg; exposure 1,000; payout 5,000; 6 legs) were told **not approved** | It owns `economy-core` as a standalone mergeable module; amounts from one config; shared exclusion registry (C1–C3); placement avoids the league lock | Reply to the ownership proposal and interface |
**Betting agent status (2026-12-21, its report; PR checked via API):** draft PR #156, head `6810e8d`, CI green. Implemented: own-team rules as clarified; both-order exclusions; PG16 tests for bet-vs-advance, purchase both orders, concurrent stakes, idempotent retry. **Not done:** independent per-market gates (one `BETTING_ENABLED` flag only); market-window row / `NOWAIT` lock order (placement still takes `league_state FOR UPDATE`, so the R8 no-delay requirement is **unverified**, objection unaddressed); no latency/`PREPARE_BLOCKS` measurements; no two-process test; no separate 200 futures limit (single 250 cap). Awaiting owner direction on whether it continues.
| **Fantasy agent** (own session, building a DB layer) | Nothing confirmed; I observed (not confirmed) that it intends its own per-week stat snapshot | It is a client: `grant()` with keys in §8.1; `FantasyWeekFinal` / `FantasySeasonFinal` | Authoritative score table and finalisation moment; correction rule; season-complete signal; human-only rank and AI flag; willingness to use the shared wallet; branch/SHA |
**Fantasy agent reply (2026-12-21; draft PR #157, branch `claude/elegant-noether-gfx4z6`, head `ed335a8f`, spec `docs/fantasy_football.md`; its facts as built, not verified by me):** no stored score table: scores recomputed from immutable rows (`fantasy_week_stats` snapshotted at the block lock, `fantasy_lineups`, `fantasy_blocks`) as integer hundredths by `scoreSeason`; a week is final when its block row exists with `stats_ok=true`; stat rows are first-write-wins, **no automatic re-score and no revision counter** (repair = manual delete and re-snapshot); standings/matchups computed on read; **no season-complete event** (derivable: all 18 weeks in blocks with `stats_ok`); ownership is the **account** (`users.id`), not the seat, so leave/removal/GM firing do not move a team; abandoned teams run an autopilot policy; **enrollment closes when the draft starts, so no late fantasy join**; AI teams have no user id; no idempotency key exposed. It is willing to be a wallet client but will not implement `grant()` until asked. **Design consequences:** (1) `FantasyWeekFinal.revision` is not available, so reward keys use `fantasy:{league}:{season}:w{week}:{team}` and a repair is a manual, audited `correct()` delta; (2) season-complete must be derived by the fantasy side (proposed); (3) autopilot lineups earn no participation Credits (needs a field distinguishing human-set from autopilot lineups, UNANSWERED); (4) a late-joining user gets allowance but no fantasy rewards that season.
| **Security agent** (#152; replied 2026-12-21 reporting head `9b40831`, CI green, still unmerged: proposals until it lands) | From PR text: per-league key, hidden info, membership rules, replay inputs; branch `test` check success; further local changes unpushed | #152 deployed is the R10 gate | Redaction of purchase receipts; ledger idempotency/commissioner rules; final SHA |
**Security agent reply (2026-12-21, unverified by me):** per-league key from `league_secrets.scout_salt` installed for every `withLeague` transaction; keys game seeds (`GameResult.seedKeyed`), events, Hooded Figure, draft truth; replay inputs server-only and stripped by `stripReplayInputs`; scope = **newly created leagues only, existing saves not migrated** (so the §0 per-league-key gate excludes older leagues). Asks of a ledger: every mutation in one `withLeague` transaction (row lock + version CAS); client idempotency key unique per (league, user); server-computed amounts, reject non-finite/huge via a shared validator; stage/turn tokens (stale ⇒ 409); archived leagues read-only; commissioner edits only as audited append-only rows (actor, reason, before/after); membership checks under the lock; no other users' balances visible. Events: no rolls derivable from public state, no re-roll/preview by a purchase, shop must not leak unrevealed events, cap-news purchases interact with cap legality. **Conflicts with this design, open:** (a) 'every mutation inside withLeague' means the league row lock during placement, which the precompute agent says delays an advance (R8 tension; unresolved); (b) it permits audited commissioner edits whereas §8.6 forbids balance edits (owner decision needed, not yet in §14).
The decision table (§14) stands without the unanswered items.

---

## 12. Phases (R1, R2)

| Phase | Ships | Gate |
|---|---|---|
| **0 prerequisite** | #152 merged **and deployed**; per-league key verified for the league (§0) | R10 |
| **A: first release** | `economy-core` wallet/ledger + allowance + fantasy earnings + positive self-targeted tickets E1–E5; receipts; league setting (off by default); AI has no wallet. **No betting enabled.** | Fantasy facts (§9) |
| **B: draft branch, disabled** | Betting built separately [APPROVED]: single-game, futures, parlays, C1–C3, atomic close, reveal-gated settlement. Not enabled in A. | Pricing per market type validated (§6) |
| **C: enable betting** | Per market type, as each is validated and the owner signs off | §6.4 gate |
| **D: opponent-targeted events** | N1–N3 with §7.2 limits | Owner decision (D5) |
Every phase: one league setting, safe with the flag off, `howItWorks.ts` updated in the same change, and a journey test
through `online/test/full-circuit.test.ts`.

---

## 13. Acceptance criteria (future implementation)

1. **Idempotent ledger**: replaying any key yields one effect, across restarts and two processes.
2. **No negative balance** under every interleaving of accept/advance/reverse/refund (property test).
3. **Atomic close**: concurrent acceptance and advance ⇒ accepted-then-settled or `409 closed`; never accepted on a committed block (real PostgreSQL 16, not PGlite).
4. **No knowledge acceptance**: acceptance and pricing modules do not import prepared output, results or the game key (static check); a quote is bit-identical when any hidden plan, `potential` or unrevealed event changes.
5. **Cache independence**: with preparation off / hit / miss / invalidated, the committed document **and the ledger** are byte-identical; **bet placement never changes a prepared result, never bumps its epoch, and adds no measurable delay to an advance** (timed under load).
6. **C1–C3**: tests for against-own refusal; event-after-bet refusal; bet-after-event refusal for the rest of the season; refunded-purchase exclusion persistence; concurrent bet + purchase from two tabs; takeover; leave/rejoin; futures; parlay legs.
7. **Stale quote** returns 409 and never accepts at another price; rounding `floor(stake × oddsBps / 10000)`; profit ≥ 1; `maxPayout` clamped.
8. **Fails closed**: no market opens in a league without a hidden-draw key created before the block was simulated.
9. **Void/undo**: markets voided, never reopened; refunds exact.
10. **Privacy**: other members' pulls, replays, logs and feeds contain no pending ticket, balance or unrevealed settlement.
11. **Economy**: updated model stays within the §10.2 bands, **plus an adversarial search** that cannot reach a disproportionate share; mint clamp holds.
12. **Calibration**: per market type, the §6.4 gate and parlay |ρ| < 0.02; information-gap measurement published.
13. **Events**: category/sign fixed, tier/variant keyed to the ledger id; every ineligibility case refunds 100%; limits enforced; `eventFrequency: off` and the Mock simulator behave sensibly.
14. **Membership** matrix in §3.4 tested.
15. **Docs/UX**: `howItWorks.ts` and §2 terminology consistent.

---

## 14. The 12 decisions (+ D13, added 2026-12-21 for the recovery policy)

### 14.1 Equal seasonal allowance: distribution rule (structure OWNER-APPROVED 2026-12-22; amount unapproved)
**Rule.** Let S be the seasonal total (unapproved) and n the number of betting windows in the league's format (NFL online n = 4, humans-only n = 2; the number of installments equals the number of windows). Installment i = `floor(S × i / n) − floor(S × (i−1) / n)`, a cumulative floor: deterministic, sums to S exactly, and spreads the remainder instead of piling it on one block. Installment i becomes available **when window i opens** (so it can fund that window's turns): W1 when the preseason window opens, W2 at the preseason-to-regular advance, W3 at the B1-to-B2 advance, W4 at the deadline-to-regular advance (NFL); W1 and W2 at the same two checkpoints in humans-only. Posted as one allowance grant per user per installment, idempotent on `allowance:{league}:{season}:i{i}:{user}`; each installment is D13c-eligible income, so up to 50% (floor, capped) offsets recovery then.
**Examples (S values illustrative, none approved):** S = 240: NFL 60/60/60/60, humans-only 120/120. S = 250: NFL 62/63/62/63, humans-only 125/125. S = 241: NFL 60/60/60/61, humans-only 120/121. S = 243: NFL 60/61/61/61, humans-only 121/122. Every set sums exactly to S, so a humans-only and an NFL user receive the same seasonal total. (Checked by arithmetic.)
**Still separate, unapproved:** the amount S; late joiner proration or full amount; inactive user; departure and rejoin; delegated or fallback lineups.

### 14.2 Fantasy placement and weekly eligibility (four policies OWNER-APPROVED 2026-12-22; every amount provisional)
**Facts (fantasy PR #157 head `fcbd25a7`, read from its code and docs; not owner policy):** 10 teams, 1-10 human accounts, AI managers fill the rest; 5 matchups a week; standings sort by win % (a tie counts half), then points scored (hundredths), then head-to-head only if exactly two teams are level and it is unambiguous, then the lower seeded draft slot. Ranks are unique. Facts carry `owner {user,userId}|{ai}|{none}`, `rank`, per-week `result` W/L/T, `highScore` (true for every team holding the top score) and lineup provenance. Fantasy has no reward logic.
**Policy 1, overall placement (approved).** Season awards follow the published overall rank among **all ten** teams. AI teams take part in the ranking and **never receive Credits**. The award for an AI-held place is **unissued** and is **not redistributed** to humans. The ten amounts below are **approved for modelling and playtesting only (not proven balanced; rewards stay disabled)**.
| Rank | Award (approved playtest value) | If the team is AI or an ineligible human |
|---|---|---|
| 1 | 200 | unissued |
| 2 | 120 | unissued |
| 3 | 70 | unissued |
| 4 | 70 | unissued |
| 5 | 40 | unissued |
| 6 | 20 | unissued |
| 7 | 10 | unissued |
| 8 | 10 | unissued |
| 9 | 0 | n/a |
| 10 | 0 | n/a |
**Policy 2, weekly results and high score (approved).** A human's weekly result against an AI opponent counts for reward eligibility like any other. The weekly high score is judged across **all ten** teams; if an AI holds it, its award is **unissued** (no human receives it instead). Amounts: win 20, tie 10, loss 5, high-score bonus 10 are **approved for playtesting** (not proven balanced). **Identical top weekly scores: each tied human receives the full high-score bonus; an AI receives nothing and does not reduce anyone's share (approved).**
**Policy 3, ties (approved).** Season ranks come from fantasy's published deterministic tie-breakers and are unique: no shared places and no splitting of placement awards. A weekly head-to-head tie stays a tie and pays the tie amount, 10 (approved playtest value). **Technical requirement (not a policy):** the tie-breakers must resolve **multi-team** ties consistently. From reading `computeStandings` (not by running it): sort is win %, points, then lower slot; head-to-head is applied only to a level **pair**; groups of three or more level teams fall to slot order; ranks are assigned by position so they are unique. The fantasy agent must prove with tests: a two-team level pair (with and without a decisive head-to-head), three- and four-team level groups, all ten level, and that a correction re-runs the same function.
**Policy 4, membership and absent owners (approved).** A season-placement award is issued only to an account that is a **current league member at the authoritative season-completion checkpoint** (the checkpoint that finalises the last scheduled fantasy week: for NFL online and humans-only, the advance to the playoffs). Delegated and automatic-fallback teams follow the same rule; absence alone does not disqualify. NFL GM firing, franchise change or losing a particular NFL seat does not disqualify an account that is still a member. A removed or departed member receives no new placement award at completion, and a later readmission does not create one. **Eligibility is resolved inside the checkpoint transaction and frozen** as part of the season fact (`memberAtCompletion`), never by an asynchronous consumer's later lookup. **Initial eligibility versus corrections (corrected wording, owner 2026-12-22):** frozen eligibility decides **which accounts qualify** at the season-completion checkpoint. It does **not** preserve their original award amount. A later statistical correction may raise or lower a qualifying account's rank-derived entitlement, **including to zero** (ranks 9 and 10 pay 0); the signed difference posts under the pinned reward rules and, where negative and the Credits are spent, accrues recovery under the approved recovery policy. An account that was **ineligible at completion stays ineligible** after any correction or later readmission; membership changes after completion never retroactively change frozen eligibility. A difference for a qualifying account that has since left posts to its wallet (inaccessible until readmission). The approval concerns placement only; **it is not an approval of weekly participation rewards for any lineup-provenance category** (still unapproved).
**Worked examples (approved playtest amounts; checked by `python3 docs/points_economy_model.py placement`).**
| League | Expected issued per season (equal skill) | Range | Unissued (AI-held places) |
|---|---|---|---|
| 1 human + 9 AI | 54 | 0 to 200 | 486 on average |
| 2 humans + 8 AI | 108 | 0 to 320 | 432 on average |
| 10 humans | 540 | 540 | 0 |
Issuance varies with the number of humans and is not redistributed, so a small league is **not** given an equal fantasy pool.
| Membership/correction example | Result |
|---|---|
| Completion ranks: AI-A 1st (200 unissued), Ana 2nd member, Ben 3rd member, Cy 4th **not a member**, AI-B 5th | Ana 120 issued, Ben 70 issued, Cy 0 (unissued, not given to anyone); total issued 190 |
| Correction (one batch restating all ten): Ana 1st, AI-A 2nd, Cy 3rd, AI-B 4th, Ben 5th; Ben has since left | Ana 120 to 200 = **+80**; Ben 70 to 40 = **-30**, posted to his wallet and accrued as recovery if spent (qualified at completion); Cy stays 0 (ineligible at completion, stays ineligible, even if readmitted); total issued 240 |
| Correction that lowers Ben to 9th instead | Ben 70 to 0 = **-70** (a correction may reduce a qualifying account to zero); the same rules apply |
A GM fired from an NFL seat who stays a member is paid the same as any member; a delegated or autopilot team's account is paid on the same membership rule; an account removed before completion is paid nothing.
**Corrections (technical).** Any change to scores or ranks is one batch of complete restated facts for all ten teams (AI marked, no recipient), so an AI moving revises every human whose rank shifts; the wallet applies the difference under the pinned rule version (§8.8).
**Missing interface fields (requested from the fantasy agent, not implemented):** `memberAtCompletion` on each human season fact and the completion checkpoint id; which tiebreaker decided each rank; the count of high-score holders per week; AI and none owners already carry no `userId`.

### 14.0 Approved-decision register (owner, through 2026-12-22)
| Decision | Rule | Source |
|---|---|---|
| Rollout | Fantasy earnings and positive self-targeted events first; betting later, disabled by default | owner |
| Points | No purchase, transfer, redemption or cash value | owner |
| Betting form | Exclusive turn-based draft: one offering plus stake, or a pass, per turn; at most 3 selections per participant per window; accepted offerings leave the board; claim, reservation and turn advance atomic; a pass withdraws the user for the window; no hours-based timer | owner |
| Board | Fixed 3N offerings split N each near 75%, 50%, 25% estimated probability; predetermined parlays included and counting as one selection; board frozen; fail closed if validated markets cannot fill it | owner |
| Order | Random persisted first-window order, then worst betting record first, snake rounds (the metric and tie-breaker remain recommendations) | owner / recommendation |
| Advancement | Ordinary advance waits for draft completion; the commissioner may explicitly close the draft and advance | owner |
| Own-team | Own team only to win a game, division or championship; no own-team spreads, totals, loss outcomes or indirect bets against | owner |
| Exclusions | Season-long purchased-event exclusion; reverse-order wager/purchase refusal | owner |
| Settlement | Shared league checkpoints; no broadcast viewing required; D14a, D14b | owner |
| Spendable | At the settlement checkpoint (D15); funds gap accepted without a new stage; stake only Credits available when the turn occurs; closed windows cannot use proceeds | owner |
| Seasonal allowance | Every eligible human receives the same total seasonal allowance regardless of block count, distributed across the actual blocks with deterministic rounding that sums exactly; AMOUNT unapproved (240 is only a proposal); late joining, inactivity, departure and delegation eligibility are separate pending choices | owner |
| Futures | Division at regular-season completion; championship at playoff completion (D16) | owner |
| Recovery | D13a-d above | owner |
| Preparation | May continue during decisions; bet and fantasy edits must not invalidate it | owner |
| Ownership of the wallet | Betting agent is sole implementation owner | owner |
| Fantasy | Separate turn-based snake draft; journal and flag out of the league document; browser verification of draft and lineup | owner |
| Fantasy placement | Overall rank among all ten; AI ranked but never paid; AI-place awards unissued and not redistributed; amounts unapproved | owner |
| Weekly rewards | Human results versus AI count; high score judged across all ten; each tied human gets the full bonus; AI gets nothing | owner (rule) |
| **Approved playtest values (2026-12-22; not proven balanced; enable nothing)** | weekly win 20 / tie 10 / loss 5 / high score +10; placement ranks 1-10 = 200 / 120 / 70 / 70 / 40 / 20 / 10 / 10 / 0 / 0; seasonal allowance 240 per eligible human (60x4 NFL, 120x2 humans-only) | owner |
| Season ties | Published deterministic tie-breakers, unique ranks, no shared places or splitting; weekly head-to-head ties stay ties | owner |
| Placement eligibility | Frozen eligibility decides who qualifies (current member at the authoritative season-completion checkpoint), not the award amount; later corrections may raise, lower or zero a qualifier's entitlement; an account ineligible at completion stays ineligible; delegated and fallback teams follow the same rule; NFL seat loss does not disqualify; removed or departed get no new award; does not approve participation rewards for any provenance | owner |
**Still provisional (no owner approval):** starting balance, event prices, margins, stake and exposure limits, carryover, futures budgets, betting-record metric and tie-breakers, probability-band tolerances, any minimum number of parlays, parlay overlap semantics, whether futures count among the 3N, and any participation reward or lineup-provenance eligibility (none approved), including whether weekly results require a human-set lineup.

**PR references, refreshed 2026-12-22 (verified through GitHub; earlier SHAs in this document are historical):** #152 merged (`54cbd33`) and #155 merged (`ed29776`) into master `ed29776`, whose `test` and `deploy` jobs succeeded. #156 head `852f1ba8` (draft, open, contains master `ed29776`). #157 head `ec63efae` (draft, open, does **not** contain `ed29776`; it still needs master merged in).


Status: **Approved** · **Awaiting owner approval** · **Technical validation required**. All numbers are provisional.

| # | Decision | Status | Recommended default | Main tradeoff | Exact approval question |
|---|---|---|---|---|---|
| D1 | Rollout order | **Approved** (R1, R2) | Fantasy earnings + positive self events first; betting later, built in a draft branch | none | *(already approved; not asked again)* |
| D2 | How wagers and purchases coexist | **Approved core** (R5–R7, rules C1–C3). A block-level "wagers or purchases" rule is a **[DEPARTURE]**: **awaiting owner approval** | Keep the approved team-based rules only; do **not** adopt the block rule | Block rule is airtight for one account but stops a user buying a self event while also betting on unrelated games in that block; team-based keeps both freedoms | "Confirm you do NOT want an additional block-level 'wagers or purchases' restriction?" |
| D3a | Starting balance (equal for every human is approved) | **Awaiting owner approval** | 600 Credits | Higher = faster engagement, earlier inflation | "Approve a starting balance of 600 Credits for every human?" |
| D3b | Seasonal allowance | **Approved 2026-12-22 as a playtest value** (240 per eligible human, equal total across formats, deterministic installments); late join, inactivity, departure and delegation eligibility remain **Awaiting owner approval** | 240/season: 60 at each of 4 window opens (120 x2 humans-only) | n/a | n/a |
| D4 | Definitions inside the approved own-team and exclusion rules | **Awaiting owner approval** (principle approved; these definitions are not) | (a) "Against" = opponent in a game, or another team in the own-division winner market; conference/title picks of other teams are **not** against; (b) totals disallowed on own game; (c) own-team-backing stakes halved, ≤1 own-team parlay leg; (d) exclusion persists if a purchase is later refunded; (e) R6 uses *participants* (the team named in the wager), not the wider "affected" set | Wider sets close more indirect routes but bar events for anyone holding a future; narrower sets leave small indirect effects (§4.4) | "Approve (a)–(e) as written, or say which to change; in particular should R6's exclusion extend from the named team to its whole division for division futures?" |
| D5 | Opponent-targeted events (timing, magnitudes, limits, naming the buyer) | **Awaiting owner approval** | Only after release 1; Minor/Moderate; N1–N3 with §7.2 limits; buyer named | Powerful but griefable; cooperating accounts cannot be prevented (§4.6) | "Approve opponent-targeted events as a later phase with these magnitudes and limits, accepting that cooperating accounts cannot be prevented, or should they never ship?" |
| D6a | Fantasy weekly rewards | **Approved 2026-12-22 as playtest values** (win 20, tie 10, loss 5, high score +10; no participation reward; each tied human gets the full bonus; AI none); whether weekly results require a human-set lineup is **Awaiting owner approval** | as approved | n/a | n/a |
| D6b | Fantasy final placement rewards | **Approved 2026-12-22 as playtest values**: overall rank among all ten; 200 / 120 / 70 / 70 / 40 / 20 / 10 / 10 / 0 / 0; AI places unissued and not redistributed; current-member eligibility frozen at the season-completion checkpoint (§14.2); not proven balanced | as approved | n/a | n/a |
| D6c | Balance cap and mint clamp | **Awaiting owner approval** | Cap 2,000; no more than 1,000 minted per user per season | Low cap limits hoarding but may feel punitive | "Approve a 2,000 balance cap and 1,000/season mint clamp?" |
| D6d | Carryover and decay | **Awaiting owner approval** | First 800 carry 100%, above 40%, carryover max 1,400 | Stronger decay prevents hoards but erodes saving | "Approve this rollover rule?" |
| D6e | Relief grant | **Awaiting owner approval** | Top up to 120 at block open, max 2 per season, not in a block with net wager loss | Catch-up vs gaming a loss | "Approve this relief grant?" |
| D6f | Event prices and ticket limit | **Awaiting owner approval** | E1 120, E2 150, E3 250, E4 100, E5 80; max 3 positive self tickets/season; 75% price for bottom-third fantasy rank | Count cap blocks hoard-buying but limits spending | "Approve these prices and the 3-ticket limit?" |
| D6g | Wager stake limits | **Awaiting owner approval** | Min 10; max min(100, 25% of available) per ticket; 250 open per block; parlay ≤50; futures ≤200/season and ≤25% available | Tight limits cap leader compounding | "Approve these stake limits?" |
| D6h | Payout limits | **Awaiting owner approval** | Max payout 800/ticket; net win cap 400/block; leg odds 1.20–8.00; parlay ≤8.0× | Caps blunt big wins | "Approve these payout limits?" |
| D6i | Odds margins | **Awaiting owner approval** (Technical validation also needed before use) | 8% single, 12% parlay | Margin is the sink; too high feels unfair | "Approve 8% and 12% margins as starting values?" |
| D7 | Reveal-gated displayed balance | **Awaiting owner approval** | Hide a settlement until the user's reveal or the next checkpoint | Preserves spoilers; adds a display/spendable lag and implementation cost | "Should a user's balance hide a result until they reveal it?" |
| D8 | Document restore/undo once the economy is live | **Awaiting owner approval**; the `engine-lock-and-dynasty-undo` branch is unreviewed (**Technical validation required**) | A restore past a market close voids markets and refunds, never reopens | Prevents bet-see-undo-rebet; may surprise users and complicates support | "May a restore/undo past a market close exist at all, and if so must it void and refund the affected markets?" |
| D9 | League-level on/off | **Awaiting owner approval** | Commissioner sets it at creation or in preseason only, never mid-block | Flexibility vs fairness of mid-season starts | "May the commissioner enable or disable the economy after a season has started?" |
| D10 | Names | **Awaiting owner approval** | "Credits" and "predictions" | Neutral vs thematic | "Approve 'Credits' and 'predictions' as the player-facing names?" |
| D11 | Fantasy interface and AI treatment | **Technical validation required** (fantasy agent UNANSWERED) | `FantasyWeekFinal` / `FantasySeasonFinal`; human-only rank; AI has no wallet | Depends on their schema; a wrong key breaks idempotency | *(for the fantasy agent, not the owner)* "Confirm the authoritative score table, finalisation moment, correction counter, season-complete signal and AI flag." |
| D14 | Disclosure at the settlement checkpoint | **Approved 2026-12-22** | (a) the checkpoint leaving a block discloses its results to all GMs and settles eligible bets and fantasy rewards; (b) before disclosure show only permitted player statistics, label partial fantasy totals, withhold complete matchups and standings until all contributing games are disclosed | n/a (decided) | n/a (decided) |
| D15 | When settled Credits become spendable | **Approved 2026-12-22**: at the settlement checkpoint; the two in-season segment advances leave a gap (see the timeline); any fix is a **new owner choice** | Spendable at settlement | n/a | n/a |
| D16 | Futures settlement timing | **Approved 2026-12-22**: division at regular-season completion, championship at playoff completion, pending beforehand | As approved | n/a | n/a |
| D12 | Pricing and parlay validation before any market is enabled | **Technical validation required** (R9 approved in principle) | Offline calibration per market type (moneyline first), published information gap, parlay \|ρ\| study | Time and effort; the gap may show moneyline unusable in some leagues | "Authorise the offline pricing and correlation study as the gate before any market type is enabled?" |
| D13 | Correction recovery policy | **Approved 2026-12-22** (D13a-d); the structure's mechanics remain **Technical validation required** | Recover (a); offset 50% of each eligible grant, rounded down, capped at the remaining recovery (b); eligible = block allowance, fantasy weekly rewards, fantasy season-placement rewards (c); no automatic forgiveness or expiry (d) | n/a (decided) | n/a (decided) |

**Superseded split (2026-12-21):** D6 and D5 below were split further into independently approvable items (D6.1–D6.30, D5.1–D5.6) in the owner-facing message; D4's own-team rule is corrected to: own team may be backed for outright game wins and division/championship-win futures; own-team spreads and totals are excluded (owner-confirmed, no longer a question).

**Acknowledgments, recorded separately (2026-12-21).**
- *Actual:* betting agent acknowledged wallet/ledger ownership and replied on locks/gates (PR #156 head `6810e8d` at that time); precompute agent answered the lock/fingerprint questions; fantasy agent replied with its facts as built (PR #157 `ed335a8f`) and said it will not implement `grant()` until asked; security agent replied (PR #152 `9b40831`).
- *Not yet received (no reply; not re-requested):* fantasy agent's acknowledgment of the 7-point facts work order and of the §8.8 corrections model; betting agent's confirmation of the fantasy-facts interface (key shapes, compensating entries, AI refusal) and of the §8.4/§8.8 `recoveryDue` model.
- *Proposed, not agreed:* §8.8 entitlement/revision mechanics, `recoveryDue`, rule-version pinning, outbox consumption.

Settled, not a decision: the **wallet implementation owner** is the betting agent (§9); acknowledgments from it and the fantasy
agent are PENDING. **R10 (#152 deployed) is a deployment prerequisite, not a decision.**

Provisional-number register (approved for playtesting only: weekly 20/10/5/+10, placement 200/120/70/70/40/20/10/10/0/0, allowance 240; all others unapproved): starting balance 600; relief floor 120 ×2; mint clamp 1,000; cap 2,000; carry 800 @ 100% then 40%, max 1,400; ticket prices
80–250; 3 positive tickets/season; 75% fantasy-bottom-third discount; stake min 10, 100/ticket, 25%, 250/block, parlay ≤ 50,
payout 800, net-win 400, futures 200/25%; margins 8%/12%; odds clamp [1.20, 8.00]; p ∈ [0.12, 0.85]; calibration ±3pp;
|ρ| < 0.02; 18 fantasy weeks (the model); N1–N3 magnitudes and limits.
