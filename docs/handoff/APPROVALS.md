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

## Approved for playtesting and modelling only (enables nothing)

**Confirmed by the owner directly** (2026-12-28, to the coordinator):

- Shared disclosure (checkpoint disclosure).
- Equal seasonal allowance of 240.
- 50% recovery.
- Placement rewards. The recorded schedule is 200/120/70/70/40/20/10/10/0/0, AI ranked but unpaid (F4 = 142/58/14/2).
- Equal-area playtest mapping when F < 10.

**Reported approved by the economy sessions, not restated by the owner:**

- Weekly 20/10/5, plus 10 per week, every format; no issuance clamp.
- Three picks in the exclusive betting draft (`docs/POINTS_BETTING.md` marks the draft itself owner-approved).

## Not approved

Starting balance 600; price 160; limit 3; margin; stake, exposure and futures numbers (250 / 200, ±0.10, ≥ 3
participants); carryover; cap 2000; relief; late-join or inactive allowance; competition sizing; odd F and byes;
season-length normalization; weekly reward lineup eligibility; participation bonus; small-format parlays
(`BETTING_SMALL_FORMAT_PARLAYS`, off); **production activation of betting or rewards**.

## Unconfirmed

- The two "reported approved" items above.

## Pending owner decisions

1. #166: merge? After C's review. Merging deploys.
2. Full reference pool in production (`NFL_POOL_PATH`), and what happens to leagues in progress.
3. Betting activation in production, and the margin-based calibration rule in `docs/BETTING_CALIBRATION.md`.
4. #167, after its review and calibration.
5. Server size (paid upgrade not approved).
6. Who carries design Steps 2–3 if the old design session is to be archived.
