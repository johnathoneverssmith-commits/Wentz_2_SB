# Random events — design (approved in conversation, not yet built)

Status: **proposed mechanics** except where marked *existing*. Nothing here is implemented.
Hooded Figure is a separate catch-up mechanic and is **not** changed by this work
(known limitation, deliberately left: its league-wide `firstNegativeConsumed` flag makes
the forced-negative depend on which GM resolves first; three Tier IV events can sideline
a whole CPU roster; League Developments only opens when Hooded Figure entries exist).

## Shape

Three checkpoints, using the existing reveal blocks (`revealBlocks.ts`):

| Checkpoint | Header | Effects land on |
|---|---|---|
| End of preseason | Pre-season events | Weeks 1 → deadline |
| Trade deadline | Early-season events | Second half |
| End of regular season | Late-season events | Playoffs (and next offseason) |

Two click-through pop-ups per checkpoint (display only; see Multiplayer):
1. Injuries + random events (with the dice and the three-step reveal).
2. Fan tweets, an owner email, the GM rating. Built after pop-up 1. Tweets reuse
   `fanReactions.ts` (*existing*, seeded, per-game); the mid-season GM rating is the
   hot-seat score computed on the season so far and labelled "so far".

## Rolling

League setting `eventFrequency`: Off, Low, Medium, High.

- **Count die** (one d6 per team per checkpoint): events for that team —
  Low 0/1/2, Medium 1/2/3, High 2/3/4 for rolls 1–2 / 3–4 / 5–6.
- **Per event**: a seeded draw picks category + sign from the weighted table, then a
  magnitude tier (Minor 50 / Moderate 35 / Major 15), then one of 10 variants.
  Ratings are barred from event slot 1.
- Seed: `league|season|checkpoint|team|slot`. Separate from game-sim RNG. Stored once in
  state; reconnects, retries and replays read it and never reroll. Submission order cannot
  matter (no shared flags).
- CPU teams roll silently. Human GMs click to reveal; the outcome never depends on the click.

| Wedge | Good | Bad |
|---|---|---|
| Availability | 11% | 13% |
| Owner | 10% | 10% |
| Fans | 8% | 8% |
| Cap room | 8% | 8% |
| FA appeal | 7% | 7% |
| Ratings | 5% | 5% |

Weights shift by at most a few points per checkpoint. Repeat events on the same player in a
season count for half (compounding allowed, runaway not).

## Effects and duration

| Effect | Size (Minor / Moderate / Major) | Duration |
|---|---|---|
| Ratings | ±1 / ±2 / ±3 on one player | The season (expiring modifier; true rating, contract and trade value unchanged) |
| Availability | Setback 3 wk / 4–5 wk / 6–8 wk (only a player listed "out", three weeks or more, sits out, so Minor is three), or an early return of 2 wk / 3 wk / cleared | Existing injury infrastructure; skips players the Hooded Figure made unavailable |
| Cap room | $1M / $2M / $3M | Good: this season (next season at the late checkpoint). **Bad: next season's cap.** |
| FA appeal | Small / medium / large flat bonus or penalty on the team's offers (about ±0.04 score at most) | Through the next free-agency period |
| Owner / fan meters | Small / medium / large | **Persistent reputation**; a quarter of the offset fades each rollover; reset on taking a new team |

Owner and fan offsets feed the GM job-security score (`hotSeat.ts`, *existing*), uncapped
(the meters are bounded at ±40: 0.5 point per owner point, 0.25 per fan point). Nobody is fired before their third season (*existing*). CPU GMs use the same inputs.

## Reveal

Sealed card → click → hype motion → **size and direction** (screen shifts ethereal for good,
hellish for bad) → narrative line + effect line. The background stays painted behind the lines;
intensity scales with magnitude (Minor subtle, Moderate clear, Major full-screen). Honor
`prefers-reduced-motion`.

## Copy

10 variants per wedge-side for Minor/Moderate (grounded) and 10 for Major (absurd): 240 lines.
Style: a specific, relatable cause, a deadpan consequence, a last sentence that lands the joke,
and an explicit effect line. Reference lines: Navy SEAL + goat (+3), *The Bachelor* (−3), mascot
bite (4+ weeks out), bonus paid to the wrong player who moved to Portugal (cap).

## Multiplayer

- Rolled server-side when the block checkpoint is entered; stored in `state`.
- Pop-up is display only: per-GM "seen" marker alongside the reveal markers. It never gates
  readiness, so disconnected GMs, commissioner force-advance and CPU sweeps are unaffected.
- Human-GM teams' events are visible to everyone; CPU teams' appear in the digest except
  their owner and fan meters.
- Local and online leagues use the same code path; humans-only leagues use the same checkpoints
  from `seasonShape(state)`.

## Build order

1. Engine/state: event record, count die, tables, modifiers, meters, hot-seat input, injury hook.
2. Online wiring at the three checkpoints; redaction; seen markers.
3. Pop-up 1 UI + animation; League Developments opens for events, not only Hooded Figure.
4. Pop-up 2.
5. How It Works text in the same change as each mechanic.

## Tests (invariants)

Same seed → same events; reload/retry never rerolls; order-independence across GMs; count and
category frequencies on the tables within tolerance; ratings never in slot 1; modifiers expire at
rollover and stay within 1–99; meters persist and fade; bad cap lands next season; no event
touches Hooded Figure–unavailable players; Off produces nothing; leagues with no human GM and
humans-only leagues complete a full year; league averages (points per game) unchanged within noise.

## Final decisions as built (supersedes earlier tiers/notes above)

- Availability: Minor 1 week, Moderate 2-3, Major 4-6 (early return: 1 / 2-3 / rest of season). Enforced week-exact through `EventAbsence`; the injury status is also set so the report shows it. A bad event never shortens an existing injury; a good one only shaves games off. A player hurt earlier at the same checkpoint is not picked for an early return.
- Replay: each game stores `eventRatings` (per-game rating shifts) next to `sidelined`; `regenerateBroadcast` reads the game, never current event state.
- Cap: good news at preseason/deadline helps the current year; good news at the season checkpoint, and all bad news, are pending and land on next season's cap at the year turn (`turnEventCapYear`, once).
- Meters: signed offsets from 0, owner and fans each clamped to [-40, +40], fade x0.75 per rollover, reset on GM change. Job-security effect owner*0.5 + fans*0.25, uncapped. Nobody is fired before a third season.
- Hooded Figure: encounters filed under season-1; a hit team gets no bad ordinary event; sidelined players are excluded.
- Visibility: events on human GM teams are visible to all; CPU owner/fan events are visible only to that team. The UI only reads stored rolls.
- Copy: 240 lines in `state/eventNarrative.ts` (10 grounded + 10 major per category and sign).

## Verification round (local) and what is approved vs provisional

**Approved by the original brief:** the six categories, the three checkpoints, Minor 1 / Moderate 2-3 / Major 4+ weeks, ratings are real but never permanent (rest of season, never in the preseason games), repeat events on one player count half, bad cap lands on next season's cap, owner/fan effect on job security is uncapped, human-GM-team events are public, three-season firing protection stays.

**Provisional (implementation choices, not approved):** owner 0.5 / fan 0.25 job-security points per meter point; meter bounds +-40; x0.75 yearly fade; the good-cap-at-season-end-lands-next-year rule; Major availability capped at 6 weeks in the draw (the brief said "4+"); "week" = elapsed league week (a bye inside a window is not a missed game). Measured at High over 120 seasons, reputation moves the job-security score with standard deviation about 7 points (range -25 to +22); at Medium it is smaller, in proportion to event count. Recommendation: keep the defaults, reassess after playtest.

**Availability semantics:** a window is `fromWeek..toWeek` in league weeks, enforced by `EventAbsence`; the sit-out is recorded in `sidelined`. A setback never takes the only healthy man at a position (a sole punter "sat out" would still play, because a stripped position fields its least-hurt man); an early return never targets a player an event hurt at the same checkpoint.

**Visibility (server-enforced, `redactRandomEventsFor`):** a checkpoint's events and effect records reach a GM only after their own reveal marker has passed the block before it (preseason: whole preseason watched; deadline: through the deadline week; season: through the last regular-season week); earlier seasons are history. Owner/fan events of CPU teams reach nobody (a human GM sees only their own and human teams'). Only the viewer's own meters are sent, less any hidden checkpoint's movement. The engine's own injury report is unchanged: an event injury shows as an injury once the block it affects has been simulated, same as any injury.

**Mock simulator:** applies none of an event's effects, so a league on the Mock rolls no events (`eventFrequencyOf` returns off) rather than showing events its games ignore.

**Replay scope:** online `regenerateBroadcast` replays the current season's games exactly from the game's own `eventRatings`, `sidelined` and `plans`; archived games keep those fields, though past-season replay is not offered by the UI. Staff are not snapshotted on games (pre-existing): a replay after a coaching change differs with or without events. Solo stores its broadcasts, so they never change.

## Integration round (after PRs #139-#141)

- **Replay.** Master stores plans and staffs on every game; events add `eventRatings` and `sidelined`. The three travel together on every game-creation path (block sim, playoff block, the legacy weekly sim, which now stamps the event ledger too), and `regenerateBroadcast` reads only the game. Tested through event expiry, rollover, plan edits, coach transfer and deletion, on a regular-season and a playoff game; archived games keep all of it.
- **Visibility (extends #140).** `redactRandomEventsFor` runs after reveal redaction and plan stripping, on the per-request copy (stored data is never touched). It also removes event-caused ("undisclosed") injuries and per-game `eventRatings` for checkpoints the viewer has not reached. Plan previews are preseason-only and preseason games carry no events, so they cannot carry an event.
- **Setting.** `eventFrequency` is on solo setup, the online create form and (through the same screen) the commissioner's settings, validated by `cleanConfigPatch`. A league on the Mock simulator keeps its configured level, rolls none, and says so on the setup screen and in How It Works (no standing notice on the hub: it pushed the game action below the fold on a phone, which the browser CI caught).
- **Setbacks.** A setback must leave a position at least one dressed man (not hurt, not sat by the Figure, not holding out). A closed wedge is dropped and the rest renormalised, so counts are unaffected and the category/sign mix shifts only where a wedge has nobody to happen to (good availability needs an injured player).
- **Provisional (not approved):** owner/fan job-security weights 0.5/0.25; meter bounds +-40; yearly fade x0.75; setbacks count elapsed league weeks (a bye is a week); Major setbacks drawn from 4-6 weeks; positive end-of-regular-season cap events land next season.

## Product approval

Approved by the product owner after the integration round (master `fc1ec3d`): the six choices formerly listed as provisional are now approved as built: owner/fan job-security weights 0.5/0.25; meter bounds +-40; yearly fade x0.75; setbacks count elapsed league weeks (a bye is a week); Major setbacks drawn from 4-6 weeks; positive end-of-regular-season cap events land next season; and Medium as the new-league default frequency. Earlier "provisional" notes above are superseded. Push authorization is separate and has not been given.
