import { describe, expect, it } from "vitest";

import type { Stage } from "@/domain";

import { availableCoaches, vacantRoles } from "./coachingDraft.ts";
import { onTheClock as faOnTheClock } from "./freeAgencyEvent.ts";
import { applyTrade } from "./rules.ts";
import { pendingFor } from "./tradeDeadline.ts";
import { DEFAULT_CONFIG } from "./seed.ts";
import { useStore } from "./store.ts";

/**
 * A traded pick has to still be yours when the draft comes. The season rollover used to delete the new year's picks and
 * hand them back to their original teams, and a league's first draft had no picks to trade at all.
 */
const TIMEOUT = 600_000;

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
    // the contract window and re-signing: the staff takes both
    case "offseasonContracts":
    case "offseasonResign":
      useStore.getState().contractTurn({ kind: "delegate" });
      break;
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

describe("a traded draft pick", () => {
  it(
    "is used by the team that traded for it, in this season's draft",
    async () => {
      await useStore.getState().newLeague(21, DEFAULT_CONFIG);
      let traded = false;
      for (let guard = 0; guard < 400 && s().stage !== "offseasonDraft"; guard++) {
        const me = s().gms.find((g) => g.id === s().viewerGmId)?.teamCode;
        if (s().stage === "preseason" && !traded && me) {
          traded = true;
          useStore.setState((d) => {
            const other = Object.keys(d.teams).find((c) => c !== me)!;
            const pick = Object.values(d.draftPicks).find((p) => p.year === d.season && p.round === 1 && p.ownedBy === other);
            expect(pick, "this season's first-round picks can be traded").toBeTruthy();
            applyTrade(d, { fromTeam: me, toTeam: other, fromAssets: [], toAssets: [{ kind: "pick", pick: pick! }] } as never);
          });
        }
        await step();
      }
      expect(traded).toBe(true);
      const me = s().gms.find((g) => g.id === s().viewerGmId)!.teamCode;
      useStore.getState().startDraft("rookie");
      const first = s().draft!.pickOrder.slice(0, Object.keys(s().teams).length);
      expect(first.filter((code) => code === me)).toHaveLength(2);
    },
    TIMEOUT,
  );
});
