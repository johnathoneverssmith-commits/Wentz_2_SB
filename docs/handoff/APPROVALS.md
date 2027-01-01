# Approvals and decisions

Only a **direct** owner message counts as approval. A peer session reporting one does not. Times are UTC.

## Direct owner instructions found in session records

| When | Session | Words or answer | What it covers |
|---|---|---|---|
| 12-23 22:22 | wallet (`…1tr6dVQNB`) | closeout instructions | monitor the #159 deploy and check read-only; no enabling betting, rewards or payouts; no merging |
| 12-24 17:14 | economy designer (`…1ry9yabR2`) | "yes, was autyhorzied" | after the fact: merging #159 and deploying master `ad4177d` |
| 12-24 20:51 | Lead 1 (`…1tXsGNWh`) | "Mark 166 ready" | marking #166 ready. **Not** merging it |
| 12-24 21:42 | Lead 3 (`…1qyH9VAS`) | "Keep current settings" | Render job timeouts stay as they are |
| 12-27 23:54 | reviewer (`…1qucdBrt`) | close out the review | no merging, deployment, activation or runtime fixes |
| 12-27 23:57 | default-on (`…1qjEJPfQ`) | "we are NOT creating a new neon server." then "just use the existing infrastructure. do NOT design anyhting that requires new infrastructure that is not currently in place" | no new servers, databases or services |
| 12-27 23:58 | default-on | "Review PR #167 before requesting merge or activation approval." | review first. **Not** a merge approval |
| 12-27 23:58 | wallet | "Verify F1–F6 on current master" | verification only |
| 12-27 23:59 | design (`…1t1SRtPM`) | three answers | key plays default; keep today's menu; games behind only |
| 12-28 | coordinator | this consolidation task | documentation on a coordination branch; no PR, merge, deploy, paid upgrade, activation or new feature |
| 12-28 | coordinator | "Choose the local three-person rehearsal with both fantasy and betting—not a fantasy-only live session." | scope of the next playthrough; production unchanged |
| 12-28 | coordinator | "Your approvals are recorded here: Steps 2–3 may proceed; shared disclosure, 240 seasonal allowance, 50% recovery, placement rewards, and equal-area playtest mapping were approved." | see below |
| 12-28 | coordinator | "Reviewing #166 is authorized investigation. Merging it is a separate decision." | review only |
| 12-28 | coordinator | "No economy-document merge is authorized. C should inspect and reconcile those documents, not merge them." | |
| 12-28 | coordinator | "B should reproduce the integrity bugs before attempting a full rehearsal, then fix confirmed defects within its existing authorization. C independently reviews." | no new authority granted to B |
| 12-28 | coordinator | "we directly inspected Render and found Free, 0.1 CPU / 512 MB. Current variables still need separate verification." | hosting fact |
| 12-28 | coordinator | "Preserve uncommitted work and download temporary artifacts before archiving old chats." and "Keep the three new agents active." | retirement |

**2026-12-29 22:27Z, to Agent B (read by the coordinator in B's session):** "Approve the proposal" — B's
`READINESS.md` release: merge #169, #166, then #167, each deploying; the two server variables; betting stays off.

**2026-12-29, to Agent C (as C reports it):** betting stays off; a spread-only trial was chosen and then withdrawn.
See `docs/review/agent-c/FINAL_VERDICT.md` on `claude/funny-pascal-7pz3rz`.

**2026-12-29, to the coordinator:** "168 was supposed to merge." (#168, design Steps 2-3, master `1f8d50f4`.)

**2026-12-29, to the coordinator:** "Test the final build" — B rehearses and C checks the final master SHA
before the playthrough. Local testing only. Sent to both.

**2026-12-30, to the coordinator:** "we won't do the playthrough for another 2 weeks, so let's make all the improvements
we can now. Seems like we should create a protection away from repeat clicks disrupting the server, and implement betting
so that we are testing the final alpha testing product rather than a prior version." Approves building. Not an approval
to merge, deploy or switch betting or rewards on in production.

**2026-12-30, to the coordinator:** "Include the shop" (in the alpha). Scope to build; no shop numbers, merge or switch
approved. C writes the spec and the owner decisions first.

**2026-12-30, to the coordinator, shop design:** "use odds tilting but I think the % should be allowed to exceed 50 and
60. I would make different costing options ... (eg if you spend 100 its a minor boost, 300 its moderate, 500
moderate/severe, 750 severe, etc. these are examples though). Enable multiseason saving. Have it scaled so saving
multiple seasons can make it more cost effective". Approved: odds tilting instead of tickets, tiered prices, saving
across seasons. **Not approved:** any specific prices or percentages (the owner called theirs examples).

**2026-12-30, to the coordinator:** "the other options you stated were great!" Read as keeping Boost, Jinx, Raise the
stakes and Protect, with the shield, named buyers and no betting against a jinxed team (coordinator's reading).

**2026-12-30, to the coordinator:** "yes - although make 75% the cut-off for good or bad." Approves the price ladder as a
playtest starting point, with no good or bad chance above 75%. Ladder (cost: chance, minor/moderate/severe): 100: 35%,
50/35/15; 300: 60%, 20/60/20; 500: 75%, 10/45/45; 750: 75%, 0/25/75; 1000: 75%, all severe; 2000 (self): two rolls at
75%, all severe. Protect: 100 halves, 300 quarters the bad chance. Raise the stakes: about 50. The 1000 price (was 1200)
is the coordinator's adjustment, reported to the owner and not yet confirmed.

**2026-12-30, to the coordinator:** after a Boost or Jinx the buyer gets a die roll or animation, then waits for the reveal
at the next checkpoint. (Coordinator's reading: the roll never shows or changes the outcome.)

**2026-12-30, to the coordinator:** "keep working on the betting until they work. betting will be on. need to make it so
that works". Betting is required for the alpha. Not an approval to merge, deploy or set the production switches.

**2026-12-30 16:02Z, to Agent B (read by the coordinator in B's session):** "merge 174 and 175". #173 was not named.

**2026-12-30, to Agent C (as C reports it):** confirm betting on more leagues: main arm 48, game arms 1-3 24, one look,
limits unchanged.

**2026-12-30, to the coordinator:** "Merge 173 too". Passed to Agent B.

**2026-12-30, to the coordinator:** (shop) "the shop should influence the likelihood of random events being
positive/negative and their magnitude, but should NOT replace. for instance, if nobody invests in one user's random
events, that player should receive the event default odds." (fantasy) "yes. Lineups will be set at each block of games
and should NOT be updated week to week" — weekly pay is paid with no lineup set.

**2026-12-30, to the coordinator:** "1 - yes. for the random events, should NOT guarentee that a random event WILL occur,
but SHOULD guarentee thta you have the chance of getting a rnadom event". Read (and told to the owner) as approving C's
tilt ladder (`d8f4b473`) for the playtest. Refunding a purchase that gets no event is C's recommendation, not yet ruled
on. This replaces the earlier separate-roll ladder.

**2026-12-30, to the coordinator:** "Block own-team bets": a Boost or Protect buyer cannot bet on their own team for the
block it lands in.

**2026-12-30, to Agent C (as C reports it, verbatim):** "shoiuld not have weekly pay, should only be block based." Replaces
the weekly fantasy amounts. New amounts not decided.

**2026-12-30, to the coordinator:** "Add weekly results": one fantasy payment per block, the sum of its weekly results at the
current amounts.

**2026-12-30, to the coordinator:** "League should wait": the next block waits for the odds and the betting draft. (Told to
the owner as part of the option: the commissioner can skip.)

**2026-12-30, to the coordinator:** "the issue is that betting blocks should never be skipped" and "Start odds early":
compute the odds right after each block, show them only once all GMs have watched. Paying the allowance on an emergency
skip is proposed, not confirmed.

**2026-12-30, to the coordinator:** "fix extreme to[o]": rather than gate moneyline, spread and parlay off at Extreme.

**2026-12-31, to the coordinator:** "drop the Extreme fix". **Owner exception, not a pass:** Agent C's bar requires every
setting; moneyline, spread and parlay failed test 5 at Extreme on 6d3c29b8. They are to be refused in Extreme leagues
(totals only) and offered at Realistic and Amplified. Decided after seeing the results.

**2026-12-31, to the coordinator (new feature list):** asked, among the defaults, "merge [PR 179] once CI and C's review pass?
Merging deploys, with betting still off", the owner answered their own points and "all others should be default". Their points: the
draft headline's hype can be wrong; the injuries tab shows your injuries and unit grades show injured players and grade the backup;
up to 10 contract adjustments per off-season; "he" for everyone, the three GMs included. Merged as `a48a6e58`, live 00:25Z
2027-01-01, betting false.

## Approved for playtesting and modelling only (enables nothing)

**Confirmed by the owner directly** (2026-12-28, to the coordinator):

- Shared disclosure (checkpoint disclosure).
- Equal seasonal allowance of 240.
- 50% recovery.
- Placement rewards. The recorded schedule is 200/120/70/70/40/20/10/10/0/0, AI ranked but unpaid (F4 = 142/58/14/2).
- Equal-area playtest mapping when F < 10.

**Approved earlier, stated by the owner to the economy design session (2026-12-22):** weekly win 20 / tie 10 / loss 5
and high score +10, the same per week in every format; three picks per betting draft window (a parlay counts as one); no
issuance clamp. Source: the approved-decision register (§14.0) in `docs/points_economy_design.md` at `88598391`, and the
economy designer, who cites messages at 12-22 03:32, 04:42 and 13:41 (relayed by Lead 3; the coordinator has not read
those messages themselves).

## Not approved

Starting balance 600; price 160; limit 3; margin; stake, exposure and futures numbers (250 / 200, ±0.10, ≥ 3
participants); carryover; cap 2000; relief; late-join or inactive allowance; competition sizing; odd F and byes;
season-length normalization; weekly reward lineup eligibility; participation bonus; small-format parlays
(`BETTING_SMALL_FORMAT_PARLAYS`, off); **production activation of betting or rewards**.

## Pending owner decisions


- R167-1, before any market opens: a running season stays off betting until its next preseason (C's recommendation), or
  the commissioner may switch it off while the season has no draft or bet.


- Full pool in production would also need `NODE_OPTIONS=--max-old-space-size=256` (CAP-2), a production setting change.
  Do not switch the pool without it.

0. #169 (integrity fixes, draft): merge? C says conditionally ready; CI must be green. It adds a table, `betting_season_records`. Merging deploys.

1. #166: merge? C's review says conditionally ready. Merging deploys. Rollback is `STEP_BLOCKS=off`.
   - C166-1: should betting close when the press starts? Needed before betting is activated, not before this merge.
2. Full reference pool in production (`NFL_POOL_PATH`), and what happens to leagues in progress.
3. Betting activation in production, and the margin-based calibration rule in `docs/BETTING_CALIBRATION.md`.
4. #167, after its review and calibration.
5. Server size (paid upgrade not approved).
