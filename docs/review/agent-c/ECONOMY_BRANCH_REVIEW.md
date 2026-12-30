# Independent review: fantasy payout runner and fortune shop (Agent C), 2026-12-30

`claude/affectionate-ritchie-024n57` at `cc4bb2eb`, no PR, CI not run. Report only; nothing merged or switched on.

Local, not CI, merged onto `master` `45328b7c`, PostgreSQL 16.16: engine, online and UI typechecks passed; engine 1248
passed, 3 skipped; UI 1554 passed, 4 skipped; online 1541 passed, 9 skipped. Browser suite not run; neither feature was
tried in a browser.

**Verdict: no blocker to merging with every switch off. Fix S1 and S2 before the shop is switched on.** (Betting on this
branch fails the pass bar; see `BETTING_PASS_RESULTS.md`.)

## Fortune shop

Checked by reading: purchases are outside the league document, serialized against an advance, idempotent by client key;
the dice come from the league's hidden key and buying never re-draws them; nothing about another GM's purchase leaks
through a refusal; applied and refunded states show only after the buyer's reveal; the roll still happens with random
events off; the die is theatre only and is skipped with motion off.

| # | severity | finding |
|---|---|---|
| S1 | Medium | If `FORTUNE_SHOP_ENABLED` is turned off with purchases open, no roll happens and refunds cannot be reached: they run only inside the shop view, whose route then answers 404. Points stay spent until the switch returns. |
| S2 | Low | Refunds are lazy: an unused or lapsed purchase is returned only when that GM opens the shop, so their balance is understated until then. Refund at the advance or reveal instead. |
| S3 | Low | A jinx on a team the hooded figure has already hit this season cannot land (bad wedges are excluded) but is marked used and charged. The same applies whenever no event is eligible. |
| S4 | Low | Raise then a 1000 boost is accepted (it raises the bad side only); 1000 boost then Raise is refused as changing nothing. The order should not matter. |
| S5 | design | The ladder built is the approved one, under which saving does not pay (still the owner's open question). |

## Fantasy payout runner

Off behind a code constant and a server variable. Idempotent, cursor only moves forward, a failing league does not stop
the others, no back pay for earlier seasons. No finding in the code read.

For the owner before it is switched on:

- A week with no lineup the GM set earns nothing by default, and a lineup carried over from last block counts as not set.
  This rule is **not approved**.
- Switching on mid-season pays that season's already played weeks.

## Follow-up: `69b40348`

S1 fixed (refunds run with any advance or reveal, whatever the switches, and when the commissioner switches the shop off).
S2 fixed (no longer depends on opening the shop). S3 fixed (a purchase that could not land is refunded). S4 fixed (same
refusal in either order). Local, merged with `master`: online and UI typechecks passed; fortune UI and How It Works 19
passed; online fortune, side-games, betting, economy and preseason suites 203 passed, 1 skipped. Full suites not rerun.
**No open finding on the shop except S5 (design).**
