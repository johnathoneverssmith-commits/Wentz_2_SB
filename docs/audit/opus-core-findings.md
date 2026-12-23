# Core audit: shared findings register

Owner: Lead 3 (the only editor; Leads 1 and 2 submit entries by message). Reference build: master `57f51164` (#158).
Out of scope: betting, fantasy football, credits, purchased events (#156, #157, #159) and the held experiment #145.

**Class** is one of *defect* (reproduced, against a stated rule), *bottleneck* (measured), *recommendation*, *hypothesis* (not reproduced).
**Severity**: P0 blocks play or loses data; P1 breaks a core rule or is an exploit any GM can use; P2 wrong but bounded or recoverable; P3 minor.
IDs: `SIM-` Lead 1, `UX-`/`PLAY-`/`STRAT-` Lead 2, `LIFE-` Lead 3.

## Summary

| ID | Sev | Class | Finding | Status |
|---|---|---|---|---|
| REL-001 | P0 | defect | Online NFL playoffs: every advance press is refused as an already-passed checkpoint | Lead 1, fix in progress |
| LIFE-1 | P1 | defect | An extension erases the unpaid guarantee | fixed `71fa1788` |
| LIFE-2 | P1 | defect | Demoting to the practice squad empties a position; staff then sign a star at the minimum | fixed `71fa1788` |
| LIFE-3 | P2 | defect | Extending a restructured deal without a split loses or invents deferred money | fixed `71fa1788` |
| LIFE-4 | P2 | defect | Extension cap check ignores another player's franchise-tag tender | fixed `71fa1788` |
| LIFE-5 | P2 | defect | Server accepts practice-squad moves while a block is being revealed | fixed `71fa1788` |
| LIFE-6 | P3 | defect | A deal extended on the practice squad is missing from commitments and erased by promotion (API only) | fixed `71fa1788` |
| LIFE-7 | P3 | defect | Inbox cap warning ignores dead money, so it disagrees with the check-in gate | fixed `71fa1788` |
| LIFE-8 | P3 | recommendation | Rollover pays the finished season's hit out of a new extension's guarantee | owner decision |
| LIFE-9 | P3 | recommendation | Restructuring already-guaranteed salary raises the guarantee owed | owner decision |
| LIFE-10 | P3 | recommendation | Retirement voids what is left of a deal, restructured money included | owner decision |

## Entries

All LIFE-1..7 were reproduced on `57f51164`; their tests fail there and pass on the fix. Tests:
`ui-source/src/state/extensionObligations.test.ts`, `online/test/practice-squad-lock.test.ts`. Confidence: high.

### REL-001 (Lead 1; reported by message, mechanism confirmed in the source by Lead 3)
- **Build**: `57f51164`, which Lead 1 states is production.
- **Repro (Lead 1)**: three humans, NFL format, real server over HTTP. At the playoffs the commissioner's advance answers 409 "The league has already advanced past that checkpoint" on every press.
- **Cause**: `GET /leagues/:id` (`online/src/index.ts`) replaces `state.bracket` with the redacted `visibleBracket`, then computes `checkpointToken` from the same object. Byes count as decided on the server (`WC:2`) and are hidden in the redacted copy (`WC:0`), so the client's token never matches.
- **Fix**: compute the token before redaction. Restores approved behaviour (#149); no policy change.
- **Uncertainty**: not yet confirmed in a browser. Only known way out today is the phase-deadline sweep.
- **Dependency**: separate from issue #132 / PR #137 (nobody alive to press).

### LIFE-1
- **Repro**: a declined WR on [30, 30, 30] with $70M guaranteed owes $70M on release. A one-year extension he accepts left guarantee 0 and $13.2M owed.
- **Policy**: "Releasing a player never makes his guaranteed money disappear" (`howItWorks.ts`); "nothing is cut for free" (#152).
- **Files**: `contracts.ts` `applyExtension`, `extendContract`.
- **Fix**: the unpaid guarantee carries; a deal too small to hold it is refused. New refusal is visible to GMs.

### LIFE-2
- **Repro**: at the free-agency summary, demote every cheap young QB, press "Let my staff fix the roster": a 96-rated free agent signed for $1M.
- **Policy**: `checkRelease`: a GM must not open a hole for the staff to fill.
- **Files**: `reconciliation.ts` `checkDemotion`/`demotePlayer`, `decide.ts`, `store.ts`, the button in `RosterCapManagement.tsx`.

### LIFE-3
- **Repro**: [24, 24, 24, 24] restructured owes $12.9M on later years; extended by 1 / 2 / 5 years it carried $4.3M / $8.6M / $21.5M.
- **Policy**: "Extensions carry the bonus left on the years they replace".
- **Files**: `contractStructure.ts` `planExtension`, `contracts.ts` `applyExtension`.
- **Assertion changed**: `contractMoves.test.ts` "still owes the money it pushed forward" pinned the per-year figure ($8.6M of $12.9M on its fixture). It now checks the conserved total.

### LIFE-4
- **Repro**: after a $36M tag, an extension was accepted that put next year $35M over the cap. The tag and option checks already count other tenders.

### LIFE-5
- **Repro**: `decideContractMove` with `practiceSquad` or `promote` in `preseason` / `regularSeason` succeeded; releases and depth changes are refused there, and the screen disables the buttons.
- **Uncertainty**: no wrong game result was shown; the block's games are already played.

### LIFE-6, LIFE-7
- LIFE-6 has no button in the app; the API accepted it. LIFE-7: `inbox.ts` `itemsFor`.

### LIFE-8, LIFE-9, LIFE-10 (owner decisions, not changed)
- LIFE-8: an extension signed with $27M guaranteed on a $20M final year has $7M left after the rollover. Applies to CPU re-signings, so changing it moves CPU cut behaviour.
- LIFE-9: $40M guaranteed on [20, 20, 20, 20] becomes $54.3M owed after a restructure. Pinned by `guaranteeFlow.test.ts`.
- LIFE-10: documented as existing behaviour in `docs/decisions.md`; restructuring an old star shortly before he retires avoids the deferred bill.
