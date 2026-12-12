import { COACH_ROLES, type LeagueState, type Player } from "@/domain";
import { openCoachingMarket } from "@/state/coachingMarket.ts";
import { recordRetireeEvidence } from "@/state/retireeCoaches.ts";
import { fillRosterGaps } from "@/state/seed.ts";

/**
 * A deterministic offseason for the retired-player coach tests: real player records that retired three, four and five
 * seasons before the market (Hall of Famers, the way the game inducts them), turned into evidence by the game's own
 * `recordRetireeEvidence`, with the coaching market opened by the game's own `openCoachingMarket`.
 *
 * Nothing here chooses who becomes a coach. Whether a retiree enters is the unchanged generation rule
 * (`retiredPlayerSource`: a roll keyed by the league seed, his id and the season), so the only free parameter is the
 * league seed. `RETIREE_FIXTURE_SEED` is one for which the market of the fixture season brings in at least two
 * unhired retirees, and a later market (season + 1) would bring one of them in AGAIN if the permanent ledger
 * did not stop it (`online/test/two-account-http.test.ts` checks both facts before relying on them).
 *
 * How 6 was found: seeds 1-14 were each run through the whole two-account test; 6 is the only one whose later market re-enters
 * a ledgered player in the control (so the dedupe check is not vacuous). The seed only picks which of the unchanged random
 * draws fall; it changes no probability and no rule.
 */
export const RETIREE_FIXTURE_SEED = 6;

const POSITIONS = ["QB", "RB", "WR", "TE", "OT", "OG", "C", "EDGE", "DT", "ILB", "CB", "S", "K", "P"] as const;
/** how many seasons before the fixture season each group retired, and how many per group */
const GAPS = [3, 4, 5] as const;

export function stageRetireeMarket(s: LeagueState, seed: number = RETIREE_FIXTURE_SEED): string[] {
  s.seed = seed;
  // every team staffed in every role, so the market starts from a settled league
  for (const t of Object.keys(s.teams)) {
    for (const r of COACH_ROLES) {
      if (Object.values(s.coaches).some((c) => c.team === t && c.role === r)) continue;
      const c = Object.values(s.coaches)
        .filter((x) => x.team === null && x.role === r)
        .sort((a, b) => a.id.localeCompare(b.id))[0]!;
      c.team = t;
      c.contract = { yearsRemaining: 2, annualValue: 3 };
    }
  }
  const players = Object.values(s.players)
    .filter((p) => !p.retired)
    .sort((a, b) => a.overall - b.overall || a.id.localeCompare(b.id));
  const chosen: Player[] = [];
  for (const pos of POSITIONS) {
    // the lowest-rated players at the position: depth, so no starting lineup loses a man to the fixture
    const at = players.filter((p) => p.position === pos).slice(0, GAPS.length * 2);
    chosen.push(...at);
  }
  s.hallOfFame = s.hallOfFame ?? [];
  chosen.forEach((p, i) => {
    const gap = GAPS[i % GAPS.length]!;
    p.retired = true;
    p.retirement_status = "retiring";
    p.retired_season = s.season - gap;
    p.career = { ...(p.career ?? {}), seasons: 13, peak: 96 } as never;
    s.hallOfFame!.push({
      playerId: p.id,
      name: p.name,
      position: p.position,
      inducted: s.season - gap + 5,
      seasons: 13,
      why: "fixture: Hall of Fame career",
    });
  });
  recordRetireeEvidence(s);
  fillRosterGaps(s);
  openCoachingMarket(s);
  s.stage = "freeAgencySummary";
  return (s.retireeEvidence ?? []).map((r) => r.playerId).sort();
}
