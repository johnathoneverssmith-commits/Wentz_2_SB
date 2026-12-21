# Online leagues

One league, one team per human GM, played asynchronously over months. Sessions
are short, the gaps between them are days, and no two GMs are ever online
together. The league lives here, not in anybody's browser.

It is deployed on Render (see `DEPLOY.md`), and runs locally against a local
Postgres or PGlite for development.

## Running it

```bash
createdb nfl_franchise
export DATABASE_URL=postgres://localhost:5432/nfl_franchise
npm run online:migrate      # once
npm run online              # :8788
```

Two environment variables matter in production and neither has a safe default:

| | |
|---|---|
| `SESSION_SECRET` | Signs session cookies. The server refuses to start in production without it. Changing it logs everyone out. |
| `TRUST_PROXY` | Set to `1` when a proxy you run sits in front (Render sets `RENDER`, which counts). Only then is the last `X-Forwarded-For` entry used to count sign-in attempts; reached directly, the header is ignored. |
| `CLIENT_ORIGIN` | The exact origin the UI is served from. Sessions are cookies, so CORS can't use `*`. |
| `SERVE_UI` | Optional: a path to the built UI's `index.html`. The server then serves it at `/`, from its own origin. |

**Safari and the session cookie.** With the UI and the API on two
`onrender.com` subdomains, the session cookie is a third-party cookie
(`onrender.com` is on the public suffix list, so each subdomain is its own
site). Safari blocks third-party cookies outright, and Firefox's strict mode
does too — a GM there can sign in and is signed straight back out. So the
league server serves the UI from its own origin, where the cookie is
first-party everywhere. On Render this is automatic: the root `postinstall`
(`scripts/render-build-ui.mjs`) builds the UI with `VITE_LEAGUE_API=""` and
the server serves `ui-source/dist/index.html` at `/`. Elsewhere, build it
the same way and point `SERVE_UI` at the file. The static site stays up for
single-player dynasties (their saves live in the browser, per address) and
sends online players to the league server's address.

## What is different from `server/`

`server/index.ts` stays exactly what it was: a stateless dev adapter that
exposes the engine as pure functions, with permissive CORS and no auth, for a
single-player client on the same machine. It is still the right thing for
local play and the standalone build.

This server owns leagues. It has a database, accounts, and the authority to
say no.

## The three decisions worth knowing

**The league is a document; everything else is a table.** `league_state.state`
holds the whole `LeagueState` as JSONB. The rules that govern a league
(`ui-source/src/state/rules.ts`) are pure functions over that entire object —
shredding it across thirty tables would mean rewriting every one of them
against rows, and those functions *are* the game. Users, franchises, invites
and the event log are ordinary tables, because finding a league, knowing who
owns a team and answering "what's waiting on me" are things a database should
do.

**One set of rules governs both sides.** The client greys out a button using
`checkTrade`; the server refuses the request using the same `checkTrade`,
re-run against the league as it is at commit time rather than as the client
last saw it. That's why the rules were lifted out of `store.ts` into
`rules.ts` — importing them used to drag in zustand and `localStorage`, which
is fine in a tab and fatal in Node. `rulesPortable.test.ts` keeps it that way.

**Concurrency is `SELECT … FOR UPDATE` and a version column, and nothing
cleverer.** Every mutating action goes through `withLeague`, which locks the
league's row, hands the handler the state as it is *now*, and asserts the
version it read when it writes. Two GMs bidding on the same free agent seconds
apart is the case this exists for: the second one's cap check runs after the
first one's signing has committed, sees the money gone, and is refused —
rather than both succeeding and leaving a team $30M over.

## Sessions, sign-in throttling and membership

**Sessions.** A session cookie is `userId.expiry.jti.hmac`; `jti` is random per sign-in. Logout writes the `jti` to
`revoked_sessions` (pruned after the token's own expiry), so a copied cookie is refused on every route and on a stream
reconnect, and that session's open streams end at once in the process that handled the logout and at the next heartbeat
revalidation (`stream.ts`) in any other. The same user's other sessions are untouched. A token minted before ids existed
(`userId.expiry.hmac`) keeps working until it expires, so a deploy does not sign everybody out, but it **cannot be revoked
individually**: logout only clears it from that browser. A password change (or reset code) ends every session, old format
included, and every open stream; its time is stamped with the app server's clock, the clock that stamps `issuedAt`.
Cookie renewal keeps the `jti`, so revoking it ends the renewed cookie too.

**Sign-in throttling** (`throttle.ts`, `index.ts` `admit`). Goal: guessing is expensive, and failing under someone's name
can never lock that person out.
- Per (address, name): at most 10 attempts per 15 minutes, cleared by a success. Only that address is affected. Behind a
  proxy the address is the last `X-Forwarded-For` entry (`TRUST_PROXY=1` or `RENDER`), unchanged.
- Per name, across all addresses, a **guess budget that slows instead of blocking**: the first 30 unknown-device attempts
  per 15 minutes are free; after that one attempt per 30 s is admitted for that name however many addresses it comes from
  (429 + `Retry-After` for the rest). Address rotation therefore buys an attacker about 30 + 2/min guesses per name. A
  success refunds the unit it spent.
- A **known device** is never slowed by the name budget: a successful sign-in/registration/reset sets a signed, HttpOnly,
  180-day `dv_*` cookie for that account name. It only proves "this browser signed in before"; it grants no access. A
  known device is bounded only by its own address (60 per window).
- Registration, a signed-in password change and the commissioner's reset code are not gated by the name budget (the reset
  code is the way back in for a GM on a new device during a sustained attack on their name).
- Limitation: an attacker who sends a request at every slot opening can occupy the slots, so a GM on a brand-new device
  may need several tries while an attack is under way. State is in process memory (a restart forgives it).

**Membership.** `league_exits` records how someone's last seat ended. A member who **left** may rejoin with the invite
code and an open seat. A member the **commissioner removed** (vacate) is refused (403) on `claim` however well they know the
invite code until the commissioner calls `POST /leagues/:id/admin/readmit {userId}`; re-admission is permission only, the
invite and an open seat are still needed, and it is checked against the commissioner under the league lock.
`GET /leagues/:id/gms` lists removed members for the commissioner. (API and client method only; no screen yet.)
On a vacated seat, **team-owned** state stays with the franchise for its next GM (game plan, camp plan and results,
scouting reports, roster, finances); **person-owned** state goes with the person (strategy, starred draft prospects,
readiness, push subscriptions, session, and all access: seat, stream, every pull). Existing leagues need no migration.

## Async play

Nobody can be allowed to stall a league by not logging in, and nobody should
be punished for going on holiday. So every phase carries a real-world
deadline (`phase_timeout_hours`, default 48; the draft uses
`pick_timeout_hours`, default 12, because one pick shouldn't get two days
while the room waits). A GM who shows up acts for themselves. A GM who
doesn't gets played by the same AI that runs the unclaimed teams.

`sweep()` runs every minute, finds leagues whose clock has run out, takes the
absent GMs' turns and moves on. It's idempotent and takes the same row lock
an action would, so running it twice or during somebody's action is safe.

The commissioner — whoever created the league — can force a phase on early,
for the cases a timeout handles badly.

## Hidden draws

The league document, seed included, goes to every member, and the generators are shared code the client holds. So
anything the league keeps hidden must not be a function of the seed, of an id, or of the matchup. `online/src/hiddenDraws.ts`
derives a per-league key from the `league_secrets` salt (the row online scouting already keeps outside the document)
and installs it for each league transaction and for league creation. These draws take their dice from it
(`ui-source/src/state/hiddenDraws.ts`): a prospect's true rating, a rookie's hidden ceiling, a DNA league's players'
ceilings, who retires, which random event lands where, and every game's seed. A game played under it carries
`seedKeyed: true` and is replayed under it (the broadcast route reads the key; a keyed game with no key is refused,
never replayed as some other game). Games and classes from before this existed carry no flag and replay from the public
seed, exactly as they did. The key travels to the simulation worker inside the queued block job, in memory only.

**Scope: newly created leagues.** These guarantees hold for leagues created after this change. There is deliberately
no migration or regeneration of existing saves: a league created earlier keeps the hidden values it already generated
(its draft classes, rookies' and DNA players' ceilings, its past games' dice), and those stay regenerable from the
seed in that league's own pull. From the moment such a league is touched by a server that has the key, draws made
*afterwards* (later classes, rookies, retirements, events, new games) are keyed; the leak that remains is for values
already drawn. Treat the secrecy of an older league as best-effort, not guaranteed.

Not covered, for any league: what the seed still decides and a client legitimately shows (draft-order tie-breaks,
portraits, cap growth, coaching market).

## Layout

```
schema.sql          the tables, with the reasoning for the document/table split
src/db.ts           the pool, and `withLeague` — the one transaction shape
src/auth.ts         scrypt passwords, signed-cookie sessions, ownership checks
src/http.ts         a router over node:http; no framework, matching server/
src/decide.ts       what each action *decides* — pure, no database
src/actions.ts      the same actions as endpoints: lock, decide, persist, log
src/phases.ts       readiness, deadlines, and the AI taking an absent GM's turn
src/simulate.ts     running a week once every human GM is ready
src/prepare.ts      background precomputation of preseason / regular-season blocks (see DEPLOY.md)
src/inbox.ts        "what's waiting on me", and the league's event feed
src/stream.ts       server-sent events: telling an open tab the league moved
src/leagues.ts      create, invite, claim
test/               decisions and phases run without a database; concurrency
                    needs one and says so in the test name when it's missing
```

`ui-source/src/sim/OnlineLeagueClient.ts` is the client half.

## Tests

```bash
npm run online:test
```

Not in CI: `online/dev/readmit-browser-journey.mjs` drives commissioner re-admission through the real screens in
four browser contexts (it registers accounts, so loopback and a disposable database only). Start the server with
the built UI as in `docs/MULTIPLAYER_RELIABILITY.md` ("browser journey"), then
`BASE_URL=http://127.0.0.1:8790 CHROMIUM=/opt/pw-browsers/chromium SHOTS=/tmp/readmit-shots node online/dev/readmit-browser-journey.mjs`.

47 pass without a database. The five concurrency tests need one — set
`DATABASE_URL` and they'll run; without it they report themselves as skipped
in the test name rather than passing quietly.

**An in-memory Postgres won't do.** `pg-mem` was tried, so that the database
half could run in CI without one. It applies `schema.sql` cleanly and handles
the inserts, the versioned update, `BIGSERIAL` and the joins — and then fails
on the two things that matter. `SELECT … FOR UPDATE OF s` doesn't parse,
which is the row lock the whole concurrency design rests on. Worse,
`WHERE league_id = ANY(ARRAY[…])` — the stream's poll — returns no rows
rather than an error, which is a wrong answer rather than a missing feature.
A suite that passes against a database behaving differently from the one this
server requires is worse than a suite that says it was skipped. Run a real
Postgres.

## The client seam

`ui-source/src/sim/OnlineLeagueClient.ts` is the transport.
`ui-source/src/state/online.ts` holds the session — which league, which team,
and the version token that goes out with anything that spends money.
`ui-source/src/state/useLeagueActions.ts` is the interface a screen uses: one
set of async verbs that either mutate the local store or call the server,
depending on which kind of league you're in.

Every verb is async, and that's the design problem in one word. Locally a cap
check fails instantly; online it fails after a round trip, against a league
that may have moved since the page loaded. A screen that assumes the first
can never work online, so the shared interface takes the slower shape and the
local implementation resolves immediately.

The store's own actions keep their synchronous signatures on purpose.
Single-player is finished and working; converting twenty screens to `await`
for a mode that isn't switched on would risk a working game for no gain
today. Screens move onto the hook one at a time, and the ones that haven't go
on calling the store directly.

## Hearing about it

A GM with the app open should not have to refresh to find out they've been
offered a trade, and should not have to poll to avoid it — eight clients each
re-downloading a multi-megabyte league every few seconds to learn that
nothing happened is worse than the problem.

So `GET /leagues/:id/stream` holds a server-sent-events connection open and
pushes a small frame when the league changes: the new version, and the
one-line summaries of what happened. The client compares versions and only
pulls the league when the frame says something it doesn't already have —
which means its own actions, which it has already applied, cost nothing.

Two things deliver a change. An in-process hook fires the instant a
`withLeague` transaction commits, which is the path that actually runs and is
immediate. A slow poll of `league_state.version` covers what that hook can't
see — a second server process — and costs one indexed query every few
seconds, only while somebody is watching. `LISTEN`/`NOTIFY` would replace the
second and is more elegant, but it wants a dedicated connection with its own
reconnect story; for a league whose interesting events are hours apart, a
five-second floor on cross-process news buys nothing worth that.

`EventSource` reconnects on its own after a dropped connection, and a browser
without it falls back to the polling the caller already does rather than
failing to join. Three things it doesn't do by itself, which the client adds:

- **Catching up.** Every (re)connect opens with a `hello` frame carrying the
  current version; a client that slept through changes pulls once.
- **Surviving an error response.** A proxy's 502 while the server restarts
  closes the stream for good; the client reopens it with backoff, and pulls
  once in case the answer was "you're not in this league any more".
- **Being told to stop.** The stream checks membership when it opens, so
  leaving, reopening a seat and archiving close the streams of anyone no
  longer in (`pruneWatchers`).

A poll that already holds the current version (`GET /leagues/:id?have=V`) gets
`{ unchanged: true }` from one row instead of the whole league. Batch moves —
signing a draft class, a staff trim, a whole depth chart (`actions/rookies`,
`actions/releases`, `actions/depths`) — are one transaction and one push to
the league, not one per item.

### With the game closed: Web Push

The stream only helps a GM with a tab open, and an asynchronous league is
mostly GMs without one. `src/push.ts` sends a real push notification to every
device a GM has switched "Turn alerts" on for: when a change puts them on
the clock (their pick, their free-agency or coaching-draft turn, their move at
the deadline), when a trade offer arrives, and when a new stage opens that is
waiting on them. `withLeague` computes who was being asked for what before
the action and after it, and notifies the difference once the transaction
commits. The push is fire and forget, so a push service that is down never
touches the action.

It is RFC 8291/8292 on Node's own crypto, so there's no dependency to audit. The server's
VAPID key pair is made on first use and kept in `push_keys`, so there is
nothing to configure (`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` /
`VAPID_SUBJECT` override it). Subscriptions are refused unless they point at
a browser's own push service, because the server POSTs to whatever endpoint
a subscription names. The service worker is `ui-source/public/sw.js`, served
at `/sw.js` beside the page. On an iPhone, Safari only allows push for a site
added to the home screen.

## The way in

`ui-source/src/screens/OnlineLobby.tsx`, at `#/online`. Sign in or create an
account, see the leagues you're in and what each one is waiting on you for,
join one with an invite code, or start your own and get a code to hand out.

It is the only screen that talks to this server directly rather than through
the store, and that's deliberate: signing in, creating a league and claiming a
team all happen *before* there is a league to put in the store.

With nothing listening on :8788 it says so — plainly, with the two commands
that would start it — rather than spinning. A single-player dynasty is
untouched either way.

## Still to do

- Move the screens onto `useLeagueActions` — Free Agency and Trade Proposal
  first, since they're the ones where a stale view actually costs something.
- Deploy: a host, a managed Postgres, and a check that the engine's
  `artifacts/**/portable/*.json` reads work from the deployed filesystem.
