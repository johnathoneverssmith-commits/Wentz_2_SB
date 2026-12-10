import { describe, expect, it } from "vitest";

import type { Coach, LeagueState, Stage } from "@/domain";

import { availableCoaches, vacantRoles } from "./coachingDraft.ts";
import { COACH_CANDIDATE_SOURCES } from "./coachingMarket.ts";
import { onTheClock as faOnTheClock } from "./freeAgencyEvent.ts";
import { pendingFor } from "./tradeDeadline.ts";
import { DEFAULT_CONFIG } from "./seed.ts";
import { useStore } from "./store.ts";

/**
 * Opt-in (RETIREE_STRESS=1): the single-player half of the first-entry timing check. A controlled group of elite
 * players retires in season S through the real store; the first retired-player coach must enter at the market of
 * season S+3 (the first satisfying the three-year gap), never earlier. The online half is in
 * online/test/retiree-coaches-stress.test.ts. Takes several minutes (it plays four seasons).
 */
const ON = !!process.env.RETIREE_STRESS;
const TIMEOUT = 3_600_000;

const s = () => useStore.getState();
const IN_SEASON: Stage[] = ["preseason", "regularSeason", "playoffs"];
let signedRookies = 0;

/** Play a stage's own turns. Some of these finish the stage by themselves. */
async function actOn(stage: Stage): Promise<void> {
  const me = s().gms.find((g) => g.id === s().viewerGmId)?.teamCode ?? "";
  switch (stage) {
    case "setup":
      useStore.getState().pickTeam(s().viewerGmId, "GB");
      break;

    case "fantasyDraft":
    case "offseasonDraft":
      useStore.getState().startDraft(stage === "fantasyDraft" ? "fantasy" : "rookie");
      useStore.getState().autopickRemaining();
      break;

    case "coachingDraft":
      for (let i = 0; i < 40 && s().stage === "coachingDraft"; i++) {
        const open = vacantRoles(s(), me);
        const pick = availableCoaches(s()).find((c) => open.includes(c.role));
        if (!pick) break;
        useStore.getState().draftCoach(pick.id);
      }
      break;

    case "freeAgency":
    case "midseasonFreeAgency":
      // pass every round: signing nothing keeps the roster legal, and the
      // point here is that the turns resolve and the market closes itself
      for (let i = 0; i < 60 && s().stage === stage; i++) {
        if (faOnTheClock(s()) !== me) break;
        useStore.getState().freeAgencyTurn({ pass: true });
      }
      break;

    case "tradeDeadline":
      for (let i = 0; i < 60 && s().stage === "tradeDeadline"; i++) {
        const duty = pendingFor(s(), me);
        if (!duty) break;
        if (duty === "propose") useStore.getState().deadlineTurn({ kind: "skip" });
        else useStore.getState().deadlineTurn({ kind: "deny" });
      }
      break;

    // Change 13: the summary and rookie signings are one stage and two
    // per-GM steps — `offseasonSignings` is never a stage the league lands
    // on, so signing the class means taking the step inside this one.
    case "offseasonDraftSummary": {
      useStore.getState().stepForward("rookieSignings");
      for (const r of s().draft?.results ?? []) {
        if (r.teamCode === me && r.selectedId) {
          useStore.getState().signRookie(r.selectedId, me);
          signedRookies++;
        }
      }
      break;
    }

    case "offseasonFreeAgency":
      useStore.getState().startBidding("players");
      for (let i = 0; i < 6; i++) useStore.getState().advanceBiddingDay("players");
      break;

    case "preseason":
    case "regularSeason":
    case "playoffs":
      await useStore.getState().simulateGameDay();
      break;

    default:
      break;
  }
}

/** One stage's worth of play; returns where the league ended up. */
async function step(): Promise<Stage> {
  const stage = s().stage;
  await actOn(stage);
  // several stages finish themselves once their turns run out — the draft
  // boards, both markets and the deadline all move the stage from inside
  // their own action rather than through a gate
  if (s().stage !== stage) return s().stage;

  const st = useStore.getState();
  st.autoReadyNonViewers();
  st.setReady(st.viewerGmId, true);

  if (IN_SEASON.includes(stage)) {
    await useStore.getState().finishGameDay();
  } else {
    const moved = await useStore.getState().tryAdvance();
    expect(moved.moved, `stage ${stage} refused to advance`).toBe(true);
  }
  return s().stage;
}


describe.skipIf(!ON)("retired-player coaches, single-player timing", () => {
  it("a group retiring in season S first enters at the S+3 market", async () => {
    await useStore.getState().newLeague(21, DEFAULT_CONFIG);
    const marketSeasons: number[] = [];
    const spy = (_s: Readonly<LeagueState>, ctx: { season: number }): Coach[] => {
      marketSeasons.push(ctx.season);
      return [];
    };
    COACH_CANDIDATE_SOURCES.unshift(spy);
    let S = 0;
    let ids = new Set<string>();
    const firstEntry: Record<number, string[]> = {};
    try {
      let guard = 3000;
      while (guard-- > 0) {
        const before = s().stage;
        const seasonBefore = s().season;
        const after = await step();
        if (!S && before !== "preseason" && after === "preseason") {
          S = s().season;
          const heroes = Object.values(s().players)
            .filter((p) => !p.retired && s().teams[p.nfl_team] && ["QB", "RB", "WR", "OT", "EDGE", "ILB", "CB", "S"].includes(p.position))
            .sort((a, b) => a.id.localeCompare(b.id))
            .slice(0, 60);
          ids = new Set(heroes.map((p) => p.id));
          useStore.setState((d: LeagueState) => {
            for (const [i, h] of heroes.entries()) {
              const p = d.players[h.id]!;
              d.allPro = [...(d.allPro ?? []), ...[1, 2, 3].map((n) => ({ season: S - n, playerId: p.id, name: p.name, position: p.position, team: p.nfl_team }))] as never;
              p.retired = true;
              p.retirement_status = "retiring";
              p.retired_season = S;
              p.contract = null;
              p.career = { ...(p.career ?? {}), seasons: 14, peak: 95 } as never;
              if (i % 5 === 0) d.hallOfFame = [...(d.hallOfFame ?? []), { season: S, playerId: p.id, name: p.name, position: p.position } as never];
            }
            return d;
          });
        }
        if (S && s().season !== seasonBefore) {
          const got = Object.values(s().coaches).filter((c) => ids.has(c.sourcePlayerId ?? "") && c.enteredSeason === seasonBefore);
          if (got.length) firstEntry[seasonBefore] = got.map((c) => `${c.sourcePlayerId}:${seasonBefore - c.sourceRetiredSeason!}`);
        }
        if (S && s().season >= S + 5) break;
      }
    } finally {
      COACH_CANDIDATE_SOURCES.shift();
    }
    const seasons = Object.keys(firstEntry).map(Number).sort();
    expect(seasons.length, "the group produced entrants").toBeGreaterThan(0);
    expect(seasons[0], "first entry is the first market three seasons on").toBe(S + 3);
    expect(marketSeasons).toContain(S + 3);
    // eslint-disable-next-line no-console
    console.log("solo controlled entries", JSON.stringify({ S, firstEntry }));
  }, TIMEOUT);
});
