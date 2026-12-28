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

## Approved for playtesting and modelling only (enables nothing)

Recorded by the economy sessions; the coordinator has **not located the direct wording**, so treat as *reported approved*.

- Checkpoint disclosure.
- Equal seasonal allowance of 240; 50% recovery.
- Placement 200/120/70/70/40/20/10/10/0/0, AI ranked but unpaid, equal-area mapping when F < 10 (owner message id cited
  as `382c2d0c-ba87-8b66-b431-f0be59bb8f9d`; F4 = 142/58/14/2).
- Weekly 20/10/5, plus 10 per week, every format; no issuance clamp.
- Three picks in the exclusive betting draft (`docs/POINTS_BETTING.md` marks the draft itself owner-approved).

## Not approved

Starting balance 600; price 160; limit 3; margin; stake, exposure and futures numbers (250 / 200, ±0.10, ≥ 3
participants); carryover; cap 2000; relief; late-join or inactive allowance; competition sizing; odd F and byes;
season-length normalization; weekly reward lineup eligibility; participation bonus; small-format parlays
(`BETTING_SMALL_FORMAT_PARLAYS`, off); **production activation of betting or rewards**.

## Unconfirmed

- "Proceed with design Steps 2 and 3": reported by the design session; the direct message was not located.
- The four economy policies: reported as owner-confirmed; direct wording not located.

## Pending owner decisions, in the order they unblock work

1. **Which playthrough first?** (a) fantasy only, live, no flag changes; (b) local rehearsal of both, then decide;
   (c) wait and do both live. Coordinator recommends **(b)**.
2. May Agent B fix F2 and F3 (production code)?
3. #166: merge after Agent C's review? (Merging deploys.)
4. Full reference pool in production (`NFL_POOL_PATH`): yes or no, and what happens to leagues in progress.
5. Betting activation in production, and the margin-based calibration rule in `docs/BETTING_CALIBRATION.md`.
6. #167: after its review and calibration.
7. Server size (paid upgrade not approved today).
