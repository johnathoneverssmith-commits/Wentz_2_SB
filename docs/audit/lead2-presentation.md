# Lead 2: presentation findings and fixes

Measured in Chromium against a build of master `57f51164`, then against the fixes, at 1440, 390 and 320 px. Contrast and
layout figures are measurements, not a verdict on how the screens look.

## The four issues reported before this audit

| Issue | On `57f51164` | Now |
|---|---|---|
| Floating tabs over phone content | Reproduced | Fixed |
| Roster-profile Back | Pop-up player card: not reproduced. Inline card on a phone: Back left the roster for the hub | Fixed |
| Trade dialog padding | Reproduced (about 2 px) | Fixed |
| Roster-lock wording | Reproduced: "the next break" was untrue after weeks 4 and 13 | Fixed on the screens; two places remain (below) |

## Fixed

| ID | Severity | Defect | Commit |
|---|---|---|---|
| UX-101 | P1 | Playbook: a league refresh wiped unsaved dials | a65c4c07 |
| UX-102 | P2 | #133: a reload during the online draft stayed on League Setup | dc31a452 |
| UX-103 | P3 | Hub: stakes card and team rank disagreed; "Week 9" hard-coded | 62c70026 |
| UX-104 | P1 | Phone: help buttons covered page controls, such as "Draft Lamar Jackson" | 4bd46ccf |
| UX-105 | P1 | Phone: the Unit Grades drawer's Close button sat under the top bar and could not be tapped | 4bd46ccf |
| UX-106 | P2 | Phone: the top bar was 111 px tall; now one row | 4bd46ccf |
| UX-107 | P1 | Shell notices: 1.03:1 and 1.59:1 contrast; now at least 4.5:1 (measured on the simulator notice; the others share the rule) | 425299a3 |
| UX-108 | P2 | Trade dialog: no padding, and its top was clipped in a short window with no way to scroll | d9ffd869 |
| UX-109 | P2 | New-dynasty dialog: the same padding defect | d9ffd869 |
| UX-110 | P1 | Scouting report: skill names nearly invisible, 1.61:1 on the header line; now at least 4.5:1 | 26d3902d |
| UX-111 | P2 | Lock wording names the trade deadline or the playoffs | ad74d09b |
| UX-112 | P2 | Phone player card: Back returns to the list, with its scroll and focus | 92f7b5dc |
| UX-113 | P1 | Gamecast: all 24 drive rows spilled into the next; the play counter left its panel | 8e5b706d |
| UX-114 | P3 | Bench slot numbers at 2.95:1; a stray dot in the free-agency turn buttons | 35bce888 |

Tests: `e2e/specs/presentation-fixes.spec.ts` and `gamecast-presentation.spec.ts` (15 tests: 14 fail on the base source, and the
other is the guard that desktop is unchanged), plus cases in `game-planning` and `decision-online-ui`.

## Open

- "The next break" remains in the practice-squad control's reason (`RosterCapManagement.tsx`) and in the server's refusal
  (`online/src/decide.ts`, `refuseDuringBlock`). Both files have work in progress by other leads.
- At 320 px the "Remaining year N" labels under Scheduled cap hits run together.
- Low: the cap line's "used" label is clipped by 5 to 9 px on phones; the skip checkboxes on the free-agency board and the
  deadline are 13 px wide; setup has two `h1`s; a few screens skip from `h1` to `h3`.
- Unconfirmed: summary badges measured 2.34:1 and 3.56:1, possibly while still loading.

## Not checked

200% zoom and text scaling, a full keyboard walk, screen readers, a dedicated reduced-motion or sound review, real phones,
Safari and Firefox, and `audit:visual`. The lock wording was seen through the repo's controlled online transport, not a
real server.
