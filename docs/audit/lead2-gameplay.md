# Lead 2: gameplay findings

Real engine through the online path in process, with scripted GMs, on master `57f51164`. Real players' choices, waiting in
practice and enjoyment were not tested.

## Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| PLAY-101 (LIFE-14) | P1 | Humans-only leagues recorded every team as missing the playoffs. Of 180 GM-seasons, 90 were in the field and 51 won the title. Rescored, 7 of 18 firings would not have happened | Fixed, 0d738fb8 |
| PLAY-102 | P1 | CPU trade offers arrive in the offseason with an inbox item, and Accept is always refused: 56 of 56 offers over 36 GM-offseasons | Owner decision |
| PLAY-103 (LIFE-15) | P1, rare | Two GMs fired with one team open: the second could never check in | Fixed, d6231265 and df6ea294 |
| PLAY-104 | P2 | Guides and trade history told GMs to do things the rules refuse, and the coaching market did not say whose turn it was | Fixed, 169d188c and 784d17bf |
| PLAY-105 | P3 | A first-round bye counts as a round won for job security; a code comment says it should not | Owner decision; today's behaviour is pinned by a test |
| PLAY-106 | P2 | How It Works was wrong on rookie growth, title points, humans-only odds, MVP rules and the last two minutes | Fixed, 169d188c and 761412b2 |
| PLAY-107 | P2 | A GM can be fired without warning: of 17 NFL-format firings, 9 were on the hot seat the year before, 5 were warm and 3 secure | Proposal |
| PLAY-108 | P2 | A solo GM is always the league's "losing franchise": all 12 eligible GM-seasons met the Hooded Figure, title winners included | Proposal |
| PLAY-109 | P2 | Humans-only talent glut: 32 to 43 unsigned players rated 95 or more by year 6 (three seeds); none in the NFL format (one seed) | Proposal |
| PLAY-110 | P3 | With no cap room, the staff roster fix signs a 0-rated placeholder where the dialog promises a one-year minimum free agent | Open |
| PLAY-111 | P3 | "Ready for Week 10" and the "after week 9" tip are wrong in leagues with another deadline week | Open |
| PLAY-112 | P3 | A "skip" choice resets at every market, and the hint does not say so | Open |
| PLAY-113 | P3 | The Hooded Figure can arrive when the GM has no cap room to pay | Proposal |

## Administration, per GM per year

NFL format: 28 league-years, seeds 11 to 14. Humans-only: 54 league-years, seeds 11 to 16. Three human GMs in each.

| Stage | NFL | Humans-only | Can it be delegated? |
|---|---|---|---|
| Trade deadline | 3.0 turns, 1.0 answers | 3.0, 0.5 | Turns can be skipped; answers cannot |
| Mid-season free agency | 3.0 turns | 3.0 | Can be skipped |
| Rookie draft | 2.8 picks | 3.2 | Clock, commissioner or round setting |
| Rookie signings | 7.0, optional | 7.2 | Staff signs |
| Offseason free agency | 3.0 turns | 3.0 | Can be skipped |
| Coaching market | 3.7 turns | 2.2 | Yes |
| Training camp | 1 | 1 | Only if the commissioner forces it |
| Roster fixes | 1.6 | 1.8 | Staff button |
| Check-ins | about 10.5 | about 10.4 | No |

That is about 25 decisions and 25 acknowledgements a year in the NFL format, and 24 and 21 humans-only. The commissioner also
advances the season (1.7) and the playoffs (1.7 and 0.7). An NFL-format year has about 40 hand-offs between people, on a
default 12-hour turn clock; check-ins have no clock.

**Three-human progression:** all 12 leagues reached their planned end (48 NFL-format and 60 humans-only seasons). The one
stoppage was PLAY-103, which the commissioner could force past.

## Dynasty balance

| | NFL, staff policy | NFL, passive GMs | Humans-only | NFL solo |
|---|---|---|---|---|
| Seeds and seasons | 11–14 × 8 | 21–22 × 8 | 11–16 × 10 | 41–43 × 5 |
| Year-to-year win correlation | 0.25 | 0.24 | 0.27 | 0.32 |
| Bottom quarter: wins, next year | 5.3 → 7.7 | 5.1 → 7.8 | 5.9 → 8.2 | 5.3 → 7.8 |
| Bottom quarter in the playoffs next year (all teams) | 31% (44%) | 31% (44%) | 39% (50%) | 33% (44%) |
| Playoff teams that repeat | 53% | 54% | 58% | 54% |
| Different champions | 5–7 of 8 | 7–8 of 8 | 3–4 of 10 | 4–5 of 5 |
| Human GMs fired, per GM-season | 8 of 96 | 9 of 48 | 18 of 180, before the fix | 0 of 15 |

Poor teams recover quickly, and no NFL-format team ran away with a league. Passive GMs averaged 6.4 wins against 7.8 for the staff policy;
teams and seeds differ, so that is only indicative. Rookies still playing gained 1.9 overall after one year (n=166), 2.6
after two (n=93) and 3.8 after three (n=39).

## Decisions for the owner (none implemented)

1. **Offseason CPU offers (PLAY-102):** stop them, or open a real offseason trade window. A patch for stopping them is in
   `proposals/`, not applied; it touches `store.ts` and `online/src/phases.ts`, which are shared files. Recommended: stop them.
2. **Late-game decisions:** the engine patch in `lead2-strategy.md`.
3. **First-round bye (PLAY-105):** keep the credit, or remove it.
4. **Firing (PLAY-107):** warn a year ahead, or require a hot-seat season first.
5. **Hooded Figure (PLAY-108, 113):** also require a missed postseason, and skip it when no payment is possible.
6. **Administration:** merge check-ins that only acknowledge, and offer "keep skipping".
7. **Humans-only talent (PLAY-109):** scale the draft class or free-agent pool to the league.
8. **Camp results:** mark first-year players and say why each changed.

## Limits

Humans-only leagues above four teams were covered by unit tests only. The rate intervals behind the dynasty table treat
team-seasons as independent, so differences between columns should not be read closely.
