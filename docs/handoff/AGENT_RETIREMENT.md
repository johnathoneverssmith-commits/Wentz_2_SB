# Retiring the old sessions

**No session has been archived by the coordinator.** Archiving releases a session's container, so anything uncommitted or
only in its scratch space is lost. Preserve branches and worktrees; delete nothing.

Old sessions stop making changes after handoff and stop only their own helpers. Owner, 2026-12-28: archive old agents
only after their artifacts and ownership are safely transferred; keep the coordinator, B and C active.

## Do not archive yet

| Session | What would be lost or is missing | Needed first |
|---|---|---|
| Economy designer, `session_01UpTx1ry9yabR2M3qoL9kcN` | **uncommitted** edits to `docs/points_economy_design.md` and `docs/points_economy_model.py` | bundled request 2 |
| Default-on / #167, `session_01UpTx1qjEJPfQo2kw9aHX5E` | interrupted review; calibration scripts in its scratch space | bundled request 3, or Agent C takes over |
| Balance analyst, `session_01UpTx1t4XU27iVWAevg5vg7` | raw probe tarball exists only as an attachment to the owner | owner downloads it |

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

## Preservation requests

Sent by the coordinator on 2026-12-28, one each, to the five sessions under "Do not archive yet". A session is clear to
archive only when its reply names a pushed branch and SHA (or the owner holds the file) and that has been checked.
Design Steps 2–3 also needs an ownership decision.

| Session | Asked for | Reply |
|---|---|---|
| Design steps 2–3 | push its unpushed work to its own branch, then pause | **done**: `679c5255` on `claude/dazzling-johnson-hqy1gz`, checked on the remote. Its work is safe; PR #168 is now open; archive once it is decided who follows its checks and reviews |
| Economy designer | push its two edited documents to its own branch, or send the diff | 2026-12-28: not committed (needs the owner's authorization in that session); sent the diff. The coordinator applied it to `88598391` in scratch space and both file hashes matched (`038694c5`, `3671f26f`). The patch was sent to the owner; **archive after the owner has downloaded it** |
| Default-on / #167 | review state, scripts, running processes | waiting |
| Balance analyst | push the raw probe tarball to its own branch | 2026-12-28: not committed, needs the owner's authorization in that session. File exists (65,098 bytes, sha256 matches `FINDINGS.md`; its scan found no secrets). Everything else pushed at `b2960b25` |
| Lead 3 | push the timing runs to its own branch | **done**: `6aabd0f0` (`docs/audit/render-settings-check/`) and gate register `e63a45c2` on `claude/cool-shannon-qzwiol`, both checked on the remote. Can be archived |
