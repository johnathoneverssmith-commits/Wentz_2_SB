import { describe, expect, it } from "vitest";

import { jobSecurity } from "./hotSeat";
import { createLeague } from "./seed";
import { useStore } from "./store";

/** A verdict left by an earlier dynasty: every new league plays its first season in the same year. */
const staleHotSeat = () => ({
  season: 2027,
  entries: [{
    gmId: "gm_you", teamCode: "KC", score: 80, level: "secure" as const, tenure: 1, drought: 1, droughtPenalty: 0, reputation: 0, options: [],
    seasons: [{ season: 2027, wins: 11, losses: 6, ties: 0, playoffs: true, roundsWon: 0, champion: false, delta: 20 }],
  }],
});

describe("a league never shows another league's season", () => {
  it("joining or restoring a league that has no review yet clears the previous one's", () => {
    useStore.setState({ hotSeat: staleHotSeat(), awards: [] });
    const incoming = createLeague(7);
    expect("hotSeat" in incoming).toBe(false);
    useStore.setState(incoming as never);
    expect(useStore.getState().hotSeat).toBeUndefined();
    expect(useStore.getState().awards).toBeUndefined();
    expect(jobSecurity(useStore.getState(), "gm_you")).toBeNull();
  });

  it("a new solo league clears it too", async () => {
    useStore.setState({ hotSeat: staleHotSeat() });
    await useStore.getState().newLeague(11);
    expect(useStore.getState().hotSeat).toBeUndefined();
  });

  it("a partial update leaves the rest of the league alone", () => {
    useStore.setState({ hotSeat: staleHotSeat() });
    useStore.setState({ week: 3 });
    expect(useStore.getState().hotSeat?.season).toBe(2027);
  });
});
