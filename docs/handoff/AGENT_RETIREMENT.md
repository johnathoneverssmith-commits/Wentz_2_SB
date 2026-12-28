# Retiring the old sessions

**No session has been archived by the coordinator.** Archiving releases a session's container, so anything uncommitted or
only in its scratch space is lost. Preserve branches and worktrees; delete nothing.

Old sessions stop making changes after handoff and stop only their own helpers.

## Do not archive yet

| Session | What would be lost or is missing | Needed first |
|---|---|---|
| Design steps 2–3, `session_01UpTx1t1SRtPM8uDeMV55zT` | unpushed Step 2/3 work | bundled request 1 |
| Economy designer, `session_01UpTx1ry9yabR2M3qoL9kcN` | **uncommitted** edits to `docs/points_economy_design.md` and `docs/points_economy_model.py` | bundled request 2 |
| Default-on / #167, `session_01UpTx1qjEJPfQo2kw9aHX5E` | interrupted review; calibration scripts in its scratch space | bundled request 3, or Agent C takes over |
| Balance analyst, `session_01UpTx1t4XU27iVWAevg5vg7` | raw probe tarball exists only as an attachment to the owner | owner downloads it |
| Lead 3, `session_01UpTx1qyH9VASVUXUBtXk3k` | timing runs in its scratch space (conclusions recorded here) | archive if the raw runs are not wanted |

## Can be archived once the owner accepts this record

| Session | Role | Where its work lives |
|---|---|---|
| `session_01UpTx1tXsGNWhcH3eJGwP7w` | Lead 1, reliability | #166 (it may still receive PR events) |
| `session_01UpTx1qDtC4tPevesPHNnQB` | design step 1 | merged, #165 |
| `session_01UpTx1tr6dVQNB5MVBBsckB` | betting/wallet | merged, #159; F1–F7 here |
| `session_01UpTx1ryCU3npGaG6Ucc2RC` | fantasy | merged, #159; `docs/fantasy_football.md` |
| `session_01UpTx1qucdBrtvUBEWpXXTf` | independent reviewer | branch `claude/affectionate-bohr-f6l9p2` `1ea30bc9` |
| `session_01UpTx1rHD9kzqDAPdN3Zmrq` | calibration analyst | branch `claude/exciting-franklin-ysgrws` `976dd73b` |
| `session_01UpTx1t9jkWdM7UurejcT2S` | readiness check | conclusions in `PROJECT_STATE.md` |
| `session_01UpTx1rMz99e49rRvrvnNEo` | playtest observer | observation never started; no notes |
| `session_01UpTx1qn6CZWnp7ChDesEnS` | bug-fix guidelines | never received a defect |
| `session_01UpTx1rnwpdp9S3R4qiAgtD` | #158 | merged |
| Older sessions titled DONE or IGNORE | various | not re-read for this record |

Check before archiving (older, waiting or failed, not re-read here): `session_01UpTx1sVjzQ9maHMDV4jtvA` (alpha audit,
#135), `session_01UpTx1sxfjbMFPbuFGpnAaF`, `session_01UpTx1sKAFvxYiPjVinLZH4`, `session_01UpTx1sgLiwSriY6vFCCJLN`
(#152 work, `claude/gallant-darwin-mkhx9s` `b2f18e2a`).

Not for retirement: coordinator, Agent B, Agent C.

## Bundled handoff requests (paste one into each; none has been sent)

The owner interrupted several sessions around 2026-12-28 00:04Z, so the coordinator did not wake any.

**1. Design steps 2–3**
> Handoff only. Make no further feature changes. Commit your own uncommitted Step 2/3 work to your own branch and push it
> (no PR, no merge). Reply once with: branch and SHA, what is done, what is untested, anything not committed and why, and
> any background process you started (stop only your own).

**2. Economy designer**
> Handoff only. Your two edited documents are uncommitted. You may commit and push those two files to your own branch
> (no PR, no merge). Reply once with the branch and SHA and any decision or approval not already in your documents.

**3. Default-on / #167**
> Handoff only. Do not resume the review or change #167. Reply once with: review points checked so far and their results,
> what remains, scripts worth keeping (commit them to your branch under `analysis/`, or say they can be discarded), and
> any server or database you left running (stop only your own).

Request 2 and 1 ask a session to commit its own files; sending them is the owner's permission to do so.
