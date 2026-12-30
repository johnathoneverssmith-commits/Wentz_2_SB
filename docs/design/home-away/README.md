# Home & Away: design reference

Direction C, "Home & Away", is the direction the owner selected. These files are
design references, not application code. Nothing in the game loads them.

Where a file and this README disagree about approval, this README is current: the
files were made before the owner decided, and are kept exactly as delivered.

## Files

Download all three into one folder and open `design-review.html`. Fonts, photos and
sample data are inside each file, so they work offline. GitHub shows only their source.

| File | What it is | SHA-256 |
|---|---|---|
| `design-review.html` | Critique, comparison of A, B and C, measurements, limits | `ab595aed93d9a276d1de72768acc07797628fa3a303422a93e03f7ae88ebcb91` |
| `prototype.html` | Direction C, interactive. Actions are simulated | `828f98ef32ab1b38dbc4eaa6e9ddbdcfe6e36c7581d7b844c8e87cda12846a69` |
| `concepts.html` | Directions A and B, not selected; kept for comparison | `7392eeed8e323d1db9b14147a2f36b7c691e6db44983ad61f96c59bf9141e3b0` |

- Version: the first and only delivered version, 23 December 2026.
- Reference build: `57f511646101cba6c9938010e3b97f76808260b3` (`master`).
- Data: a generated solo test league (seed 4242). No real or private league.
- Photos, via Wikimedia Commons: Baltimore, Quintin Soloviev, CC BY 4.0;
  Cleveland, Michael Barera, CC BY-SA 4.0. Keep the credits.

## Step 1: built and live

The owner replied "Approve step 1" to a message listing these five changes. The quoted
words are that message's. OPUS Lead 2 built it, and it is live.

| # | Screen | Approved change | Intended behavior |
|---|---|---|---|
| 1 | Game plan | "keep the game plan's Save button visible" | Save can be reached while scrolling the dials |
| 2 | Franchise draft | "turn on comparison in the franchise draft" | The rookie draft's existing player comparison works here too |
| 3 | Weekly hub | "move the stakes to the top of the hub" | The existing "What's at stake" block moves up |
| 4 | Game Day | "hide injuries and other scores until your final" | Your injury report and other games' scores appear once you reach your final |
| 5 | Draft room, phone | "use compact draft rows on phones" | More players fit on a phone screen |

**Decided on 3: move only the stakes.** `design-review.html` also moves the six
head-to-heads ("Where the game is won"). The owner chose not to: that block stays where
it is.

**Extended on 4: hide it on the hub too.** The owner also approved holding back that
week's results on the weekly hub until your final, with buttons to go to Game Day or show
the results now. The schedule, stats and other pages are not included.

**Suggestions, not approved requirements:** a Save bar fixed to the bottom; keeping
Reset and the saved status visible too; new Game Day masthead wording; a 55 px row
height or a set list of row fields.

## Steps 2 and 3: built and live, except the menu

The owner then wrote "proceed w/ steps 2 and 3" and settled what was
open.

| Question | The owner's answer |
|---|---|
| How a replay opens | Key plays the first time. Every play is one press away, and the last choice is remembered |
| Playoff race | Games behind only, such as "1.5 games behind Pittsburgh, 2 to play". No playoff scenarios |
| Menu | Keep today's menu. The five-item menu and phone tab bar are dropped |

- **Step 2:** matchup header, persistent next-step bar, draft needs filters, key plays,
  "What it changed" summary.
- **Step 3:** dark game screen, then the bracket, results and season-end screens.

The bracket, results and season-end screens were never drawn. They reuse Step 2's parts:
the matchup header when you have a playoff game, the next-step bar, and "What it changed".

The prototype's line "Beat Cincinnati, and if..." is a playoff scenario, so it is not built.

## Player review

Still to be done with real players. Use the live game against the reference build, not the
prototype. Five to eight people, half new to the game, alternating which build comes
first. At least two on phones. Don't help or explain. About 15 minutes each.

| Task | Record | Concern if |
|---|---|---|
| Look at the hub for ten seconds, then look away. What is at stake this week? What would you do next? | Answers | They can't name the stakes or a next action |
| Make the defense blitz more, save it, then return to the hub. | Time, wrong turns, whether it saved | Anyone leaves with an unsaved plan, or is unsure it saved |
| From the hub, start your game, reach the final, then carry on to next week. | Wrong turns, when they learned any injury or other score | They learn one early, or feel forced to watch |
| In the franchise draft, compare a quarterback with an edge rusher, then pick one. | Time to find comparison, reasons given | They can't find it, or draft someone by accident |
| On a phone, find a named player and open their details. | Time, mis-taps | Slower than the reference build, or names are unreadable |
| Watch your game. Then find a way to see every play, not just the big ones. | Whether they notice "Key plays", time to switch | They think plays are missing, or press Continue by accident |
| After your game: what did this week change for your team? | Answer, where they looked | They leave without seeing "What it changed", or misread games behind |
| From anywhere on the hub, a results page or the bracket, move the season on. | Time, whether they scrolled to look for it | They miss the bar at the bottom, or it hides something they need |
| In the draft, show only the positions you are short of. | Time, first thing they tried | They don't read "OL 0/8" as have and minimum |

Ask last: "Which was easier, and what made the difference?" This group is too small to
prove an improvement; it finds problems.

### Walkthrough by Claude, 30 December 2026

Every task above was done once in a browser at 1440 and 390 px, by script, on a generated
league. This finds faults, not opinions: it is not a player's review and doesn't replace one.

| Task | Result |
|---|---|
| Stakes and next action | Both on the first screen at both sizes |
| Blitz, save, return | Works in 3 presses. Save is always beside the dial, but the blitz dial is about 2,000 px down the page |
| Play, final, next week | No injury or other score showed before the final |
| Compare a QB with an edge rusher | Works. On a phone the comparison opens above the list, out of sight |
| Find a player, open details | Works at both sizes; drafting asks for confirmation |
| Every play | Was below the first screen on desktop. Fixed |
| What changed | On a phone it is more than a screen below the final. The bar now says where it is |
| Move the season on | No scrolling needed. The bar appeared late on every page change. Fixed |
| Filter by need | Chips are on the first screen, but scroll away with the list on a phone |
