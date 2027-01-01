# Deploying the online server

Two services, two free tiers, no credit card. ~20 minutes if the signups go
smoothly.

- **Neon** — Postgres. Free, permanent (not a trial), no card.
- **Render** — one free *web service* for `online/`, one free *static site*
  for the built UI. No card. (Fly.io no longer has a free tier as of late
  2024 — it now requires a card — which is why this isn't a Fly guide.)

The one thing worth knowing going in: Render's free web service spins down
after 15 minutes idle and takes ~30-60s to wake on the next request. For a
private test with a few people that's a minor "first click of the night is
slow" quirk, not a real problem — it's an artifact of the free tier, not a
bug.

## 1. Neon — the database

1. [neon.com](https://neon.com) → sign up (GitHub or email, no card) → New
   Project.
2. Copy the connection string it gives you (starts `postgresql://...`,
   includes `?sslmode=require`). Keep it — you'll paste it into Render in
   step 3.

## 2. Render — the server

1. [render.com](https://render.com) → sign up (no card) → connect your
   GitHub account.
2. **New → Web Service** → pick this repo.
3. Settings:
   - **Root Directory:** leave blank (repo root)
   - **Build Command:** `npm install`
   - **Start Command:** `node_modules/.bin/tsx --tsconfig online/tsconfig.json online/src/index.ts`
     (what `npm run online:start` runs, without npm in between: npm's shell ends on the stop signal and the server under
     it is never told, so a deploy cuts off whatever it was doing; see "Stopping and restarting")
4. **Environment** → add:
   | Key | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `DATABASE_URL` | the Neon connection string from step 1 |
   | `SESSION_SECRET` | a long random string — generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
   | `CLIENT_ORIGIN` | leave blank for now; comes back in step 4 |
   | `NFL_POOL_PATH` | a full league's player pool, which the engine centres its ratings on. Without one it uses the eight-player sample, and rosters hardly affect results: the server says so at start-up, and `/version` shows `referencePlayers: 8`. **On a league already in progress this changes results and retires stored replays: decide it first.** |
   Optional, each needing its own decision: `BETTING_ENABLED=1` with `BETTING_MARKETS` opens points betting for **every** league whose
   switch is on, which new leagues have by default (docs/POINTS_BETTING.md, "Measured calibration": a player who simulates the games
   himself can still beat the odds), and `FORTUNE_SHOP_ENABLED=1` lets a commissioner switch the fortune shop on
   for a league (docs/POINTS_BETTING.md, "Fortune shop"; off otherwise), and `FANTASY_ENABLED=0` stops new fantasy
   football enrollments and drafts (docs/fantasy_football.md).
5. Deploy. Note the URL Render gives this service
   (`https://<something>.onrender.com`) — the schema applies itself on
   first boot, no separate migration step needed.

## 3. Render — the UI

1. **New → Static Site** → same repo.
2. Settings:
   - **Root Directory:** `ui-source`
   - **Build Command:** `npm install && npm run build`
   - **Publish Directory:** `dist`
3. **Environment** → add `VITE_LEAGUE_API` = the server URL from step 2.5
   (Vite bakes this in at build time, so it has to be set *before* the
   first deploy — or you trigger a rebuild after adding it.)
4. Deploy. Note *this* URL too.

## 4. Wire the two together

Back on the **web service** (step 2) → Environment → set `CLIENT_ORIGIN` to
the static site's exact URL from step 3 (no trailing slash) → save, which
redeploys it.

That's it — cookies won't flow and CORS will refuse the UI until this step
is done, so if sign-in fails with a CORS error, this is almost always why.

## The browser simulation engine (issue #74 Phase 4)

Both services also serve a copy of the browser simulation engine at `/sim-engine/` (a manifest and three
content-hashed files, about 1.1 MB gzipped, fetched only when a page first needs it). Nothing in the dashboard has
to change for it:

| Service | What builds it | What serves it |
|---|---|---|
| Web service | the root `postinstall` (`scripts/render-build-ui.mjs`) calls `scripts/prepare-sim-engine.mjs`, using the root's production dependencies | `online/src/http.ts`, gzip, the manifest uncached and the hashed files cached for good |
| Static site | `npm run build` in `ui-source` calls the same script, which first installs the repo root's production dependencies (`npm ci --omit=dev --ignore-scripts`) | Render's static hosting, from `dist/sim-engine/` |

The static site's Root Directory stays `ui-source`: Render clones the whole repository, so the build can reach the
root. If a build ever fails with "the repository root isn't part of this build", clear Root Directory, set Build
Command to `npm --prefix ui-source install && npm --prefix ui-source run build` and Publish Directory to
`ui-source/dist`. After a deploy, `node scripts/verify-deployment.mjs` confirms both services serve the same complete
engine; `node scripts/verify-sim-engine-dist.mjs <ui-source/dist>` runs the engine in a real Chromium from a built
directory (it needs Playwright's browser: `npx playwright install chromium`).

## Where GMs play

The web service also serves the UI itself, at its own URL — that is the
address to give GMs. The root `postinstall` builds the UI there during
`npm install` (it only runs when Render's `RENDER` variable is set), and the
server serves it at `/`. Served from the same origin as the API, the session
cookie is first-party, which Safari requires: from the static site it is a
third-party cookie and every iPhone signs the GM straight back out.

The static site keeps working for single-player dynasties, whose saves live
in the browser under that address. Online players who open it are sent on to
the web service's URL, once that URL is serving the UI.

## Sanity check

Open the static site URL, register an account, create a league, get the
invite code, hand it to whoever's joining. If a request hangs for the first
~45 seconds, that's the free tier waking up — not broken.

## Make deploys verifiable

This repository publishes the Render commit in both artifacts:

- The static site's HTML contains `franchise-commit` and `franchise-api` meta tags.
- The online server exposes `GET /version` with its Render commit.

After both services deploy, verify that they are serving the same expected
commit:

```bash
npm run deploy:verify -- --ui https://wentz-2-sb-2.onrender.com --api https://YOUR-API.onrender.com
```

The command exits nonzero if either service is stale or if the UI and API are
on different commits.

For automatic deployments, add these GitHub repository settings and keep the
included `.github/workflows/deploy-render.yml` workflow enabled:

- Secret `RENDER_UI_DEPLOY_HOOK`: the static site's secret Render deploy hook.
- Secret `RENDER_API_DEPLOY_HOOK`: the web service's secret Render deploy hook.
- Variable `DEPLOY_UI_URL`: `https://wentz-2-sb-2.onrender.com`.
- Variable `DEPLOY_API_URL`: the online API's public Render URL.

The workflow tests the exact pushed commit, sends that SHA to both Render
deploy hooks, and waits until both public services report the same SHA. This
turns a missing or stale deployment into a visible failed GitHub check instead
of leaving the live game silently behind the repository.

## Local dev is untouched

`DATABASE_URL` unset (or pointing at `localhost`) skips TLS entirely, and
`NODE_ENV` unset keeps cookies at `SameSite=Lax` — nothing here changes
`npm run online` against a local Postgres.

## Test the online game locally before you push

The workflow runs every suite — engine, UI and `npm run online:test`, the
league server's own — so a change that works in the dynasty and breaks the
online league fails the check instead of reaching the live game. To see it
end to end first, with no Postgres install:

```bash
npm run online:db       # PGlite on :5433, in memory
npm run online:local    # the real server on :8788 against it
npm --prefix ui-source run dev   # the UI on :5173, which calls :8788
```

Then drive whole seasons over HTTP, as real GMs would, with checks for the
things that have gone wrong online before (spoilers from unwatched weeks,
events skipped by a ready click, records and awards not written):

```bash
npx tsx --tsconfig online/tsconfig.json online/dev/e2e-http.ts --seasons 2 --humans 2
npx tsx --tsconfig online/tsconfig.json online/dev/e2e-http.ts --seasons 2 --humans 2 --fantasy
npx tsx --tsconfig online/tsconfig.json online/dev/e2e-http.ts --seasons 2 --humans 3 --format humansOnly
```

`--browser` leaves the first GM to you in the UI (it prints the sign-in
name) and plays the rest; `--resume <leagueId> --users a,b` picks a league
back up after a server restart. If you kill the server mid-request and every
query then fails with "Connection terminated unexpectedly", restart
`online:db` too — PGlite is one session behind every socket.

## Blocks of games are played week by week (`STEP_BLOCKS`)

When the league advances into a block that background preparation has not finished, the server plays it one week at a time,
outside any database transaction, and keeps the league as it stands after each week in `block_runs` (one compressed row per
league, removed when the block is committed; it holds unseen results, so do not read it out to anyone). The block is still
committed all at once. This is what lets a small host (0.1 CPU, 512 MB) get through a block: a restart, a deploy or an idle
host falling asleep costs the week being played and nothing else, and the next server finishes a press that was under way
(at start-up, or within a minute).

While a press waits for its games, changes to rosters and game plans are refused with 423; everyone sees which week is being
played. A request is answered after `STEP_ANSWER_MS` at the latest, and the screen follows `GET /leagues/:id/playing`.

| Variable | Default | |
| --- | --- | --- |
| `STEP_BLOCKS` | on | `off`, `0`, `false`, `no`, `disabled`: play a whole block inside the advance transaction, as before |
| `STEP_ANSWER_MS` | 15000 | how long a press is held before it is answered with its progress |

`SIM_JOB_TIMEOUT_MS` applies to one week here, not to a block; a week that runs out of time is tried up to three times. The log
has a `block-step` line for every block played this way (`resumed` is the number of weeks an earlier run had left).

## Background precomputation of season blocks (`PREPARE_BLOCKS`)

While a league waits at a checkpoint whose advance plays a **preseason or regular-season block**, the server plays that
block speculatively, on a copy, on its own worker thread (`online/src/prepare.ts`, `prepWorker.ts`), and keeps the answer in
memory. A press that finds every simulation input unchanged applies it instead of simulating; any other press simulates as
it always did. Playoffs and every other offseason stage are never prepared. The only writer is still the existing advance
transaction: it re-checks the seat, the commissioner and the checkpoint token under the row lock, then compares a fingerprint
of the document it holds (after the real stage transition) with the one the result was computed from. Any commit that changes
a simulation input (a roster, depth chart, game plan, staff, injury, setting, schedule...) also throws the result away at
once and prepares again from the new document, after a quiet period.

| Variable | Default | Valid | Meaning |
|---|---|---|---|
| `PREPARE_BLOCKS` | on | `off`, `0`, `false`, `no`, `disabled` turn it off | the switch; off means every press simulates exactly as before |
| `PREPARE_DEBOUNCE_MS` | 4000 | 0-600000 | quiet time after the last change before a preparation starts |
| `PREPARE_TTL_MS` | 1200000 | 1000-86400000 | how long a prepared result stays usable |
| `PREPARE_MAX_ENTRIES` | 6 | 1-64 | most results kept, across leagues (oldest out first) |
| `PREPARE_MAX_QUEUE` | 8 | 1-64 | most leagues waiting for the one preparation worker |
| `PREPARE_MAX_CHARS` | 80000000 | 1e6-2e9 | most characters of results kept (a block's result is a few MB) |
| `PREPARE_JOB_TIMEOUT_MS` | 120000 | 1000-600000 | how long a preparation may go without finishing another week before its worker is stopped |

It is a cache in one process's memory: a restart, another server instance or an expiry is a miss, never a wrong answer.
After a restart the leagues waiting at a checkpoint are prepared again; a result that expired or was evicted is prepared again
when a member next opens the league (nobody about, nothing runs).

A press always comes first. While any block is being played for real, the preparation in progress is stopped (`gave-way`) and
started again afterwards. A press that arrives while its *own* block is being prepared from the same document waits for that
run (`joined`, at most a third of what the request has left) rather than starting over; if it does not end in time, the block is
simulated as usual.

Log lines are `block-prep {...}` (`queued`, `prepared`, `invalidated`, `cancelled`, `hit`, `miss`, `expired`, `evicted`,
`failed`, `gave-way`, `joined`, `late-output-discarded`, `disabled`); they carry ids, durations and reasons only, and a `league-tx` line says
`"sim":"prepared"` when a press used one. Cost: one extra worker thread (its own CPU and memory, never the pool a real press
uses) and, per preparation, roughly one block's simulation time plus a copy of the league document.

## Simulation deadline and the request budget

A season checkpoint plays its block of games on a worker thread while the league's transaction holds its row lock
and a database connection. A worker that accepts a job and never answers would hold both for ever, so the work is
bounded (`online/src/simPool.ts`, `online/src/db.ts`):

| Variable | Default | Valid | Meaning |
|---|---|---|---|
| `LEAGUE_REQUEST_BUDGET_MS` | 270000 | whole ms, 10000-285000 | **the whole request**: the league's turn, a pooled connection, the row lock (`lock_timeout`) and the simulation all draw on it |
| `SIM_JOB_TIMEOUT_MS` | 120000 | whole ms, 5000-240000 | how long a job may *run* on the worker, from dispatch (clamped to what the request has left) |
| `SIM_QUEUE_WAIT_MS` | 30000 | whole ms, 1000-240000 | how long a job may *wait* behind other jobs before it is refused unstarted (enforced while it waits) |
| `LEAGUE_QUEUE_WAIT_MS` | 120000 | whole ms | how long a request waits for its league's turn (it also counts against the budget) |

Invalid values are ignored with a warning and the default is used. **The budget is not an absolute request deadline.**

- *Obey it* (cut off at the budget's end with a 503 and nothing written): the wait for the league's turn, the wait for a
  pooled connection, every wait for the league's row lock (`lock_timeout`), and the simulation on the worker (its queue
  wait and deadline are clamped to what is left; a job whose budget is spent is never started, on the worker or on the
  main thread). An expired request is never written: the budget is checked after the simulation and again just before
  COMMIT is sent, and an expired request is rolled back.
- *Can exceed it*: the simulation when it runs on the main thread (the fallback for a worker that cannot start or has
  crashed) cannot be interrupted and blocks the event loop meanwhile, though its result is then discarded if the budget is
  spent; any single database statement (no `statement_timeout`, which could cancel a COMMIT), after which the pre-COMMIT
  check rolls the request back; and the COMMIT and the reply after it.
- 270 s leaves the browser's 300 s action timeout 30 s for those, but a proxy in front of the server may give up sooner
  than either; the client then reconciles (4-minute bounded recovery). A single advance is one dispatch however many jobs
  it carries, so one deadline covers the batch.

On a deadline, a refusal or an expired budget the transaction rolls back before COMMIT is sent (so "nothing was saved" is exact,
and the same checkpoint token is still valid) and the GM gets a 503. If the connection is lost while COMMIT is in flight the
answer is the commit-unknown one from #149 ("we can't tell whether that move went through"), never "not saved". A timed-out job is never re-run on the main
thread. A league whose own jobs time out three times in a row is refused for 60 s without affecting other leagues;
timeouts across several leagues quarantine the whole pool for 60 s. There is one worker for every league: while one
league's job is hung (up to the deadline) other leagues' jobs wait behind it.

Log lines: `block-sim` (`outcome` `timeout` / `queue-wait-exceeded` / `request-budget-exhausted` /
`refused-quarantined` / `refused-league-quarantined` / `late-reply-discarded` / `terminate-failed`, with `deadlineMs`,
`queueMs`) and `league-tx` (`sim: "timeout after N ms"`, `queueMs`, `lockedMs`).

## How much server it needs

Measured with `online/dev/advance-latency.ts`: this start command, real workers, PostgreSQL 16 on the same machine, one
league, a 512 MB limit and a full reference pool, 2-3 presses a row. Median seconds from press to answer:

| CPU | Preseason | Weeks 14-18 (the longest) | Wild Card round | Weeks 14-18 already prepared |
|---|---|---|---|---|
| 1 | 5.5 | 7.5 | 1.6 | 1.2 |
| 0.5 | 11.9 | 19.5 | 3.2 | 2.8 |
| 0.25 | 28 | 52 | 7.7 | 5.6 |
| 0.1 | 77 s once, otherwise stopped at 120 s, nothing saved | stopped at 120 s, nothing saved | 56 | cannot be prepared (90 s limit) |

- **0.5 CPU and 512 MB is the smallest size worth running.** 0.1 CPU cannot finish a season. Memory peaked at 381 MB.
- Leagues share one simulation worker: three pressing at once wait for each other (4.4, 8.5 and 13.1 s on 4 CPUs).
- Do not set `--max-old-space-size` above the instance's memory: Node sizes its heap to the machine by itself, and overriding
  that got a 512 MB server killed.

## Stopping and restarting

On SIGTERM (every deploy sends one; `online/src/lifecycle.ts`) the server:

1. starts no new league transaction: a new request, or one waiting its turn, gets a 503 saying nothing was saved. Preparation
   stops and event streams close (browsers reconnect by themselves);
2. gives the transactions already running `SHUTDOWN_GRACE_MS` to finish and answer;
3. stops a simulation still running after that, which rolls its transaction back, so "nothing was saved" is exact and the same
   press works on the next process. A COMMIT already sent is never interrupted: if its reply does not come, the answer is the
   commit-unknown one;
4. closes the database pool and exits, 0 if every transaction ended and 1 if one had to be abandoned. Log lines: `lifecycle {...}`.

| Variable | Default | Valid | Meaning |
|---|---|---|---|
| `SHUTDOWN_GRACE_MS` | 20000 | whole ms, 0-280000 | step 2's wait. The whole stop takes up to 8 s more, and Render kills the process 30 s after SIGTERM unless the service sets a longer shutdown delay |

**This needs the start command above.** Through `npm run` the server never receives the signal. That is safe (the database
rolls the transaction back when the connection drops) but the GM who pressed gets a dropped connection instead of an answer.

If a process freezes, or its machine disappears without closing its connections, PostgreSQL ends its league transaction itself
30 s after the request's budget (`idle_in_transaction_session_timeout`, set for that transaction only), and the league can be
written again. `DB_POOL_MAX` (default 8) must be a whole number above zero; anything else is the default.

A new server applies `schema.sql` while the old one may still be playing. It waits 250 ms for a lock, lets go and tries again,
so a deploy during a press neither fails it nor holds up other leagues; "schema ready" can come some seconds later.
