# Independent review: PR #174 (repeat clicks) and PR #175 (betting guards), Agent C, 2026-12-30

Heads `611ae1b2` and `34f221b4`. Report only; nothing merged. CI `test` and browser jobs passed on both heads.

Local, not CI, both merged onto `master` `45328b7c` (they auto-merge), PostgreSQL 16.16: engine, online and UI
typechecks passed; UI 1548 passed, 4 skipped; online 1533 passed, 9 skipped; browser suite 234 passed. The engine test
suite was not run (neither change touches the engine).

## PR #174: READY

The server joins only an identical request by the same signed-in user, on the same path, while the first is unanswered;
each request is still authenticated on its own; errors are shared; cookie-setting account routes are excluded.

- Low: one server process only, and a repeat sent after the answer is a new request (stated by the author).
- Note: two identical simultaneous presses now both answer 200. Intended; the action is applied once.
- Not checked: the "Working on it" notice by eye.

## PR #175: READY, with one narrow gap

- R167-1 fixed. My earlier probe (betting opened mid-season in a default-on league) now advances normally with no draft,
  ledger entry or account.
- C166-1 fixed: quotes, placements, passes and the board are closed while a block is being played. An abandoned run can
  keep markets closed for up to an hour, which errs on the safe side.
- R175-1, Low: the "season missed betting" mark is judged when the block is **committed**. If betting is switched on
  while that block is still being played (a server restart mid-run), no mark is left and a draft can start mid-season.
  The same holds if the first block had betting on but failed another prerequisite. Avoid flipping the server switch
  while a block is running.
- Stated limit: a league already mid-season at deploy is marked only at its next block.
- Fantasy second-season button: covered by the changed test and typecheck; not tried in a browser.

Neither PR opens a market. Betting stays off; the pass bar (`BETTING_PASS_BAR.md`) is unchanged.

## Follow-up: #175 at `5f42d93d`

The commissioner's betting switch is now refused while a block is being played, which closes R175-1 for that switch. Code
and added assertion read; not run by me. CI was still in progress when read, so READY for this head depends on it
passing. The server environment switch still should not be flipped while a block is running.
