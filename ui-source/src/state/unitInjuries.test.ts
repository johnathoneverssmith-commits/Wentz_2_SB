import { describe, expect, it } from "vitest";

import { createLeague, DEFAULT_CONFIG } from "./seed.ts";
import { projectedStrengths, sideRatings, unitReport } from "./unitReport.ts";

/** A unit grade is of who plays: an injured star is shown, and his backup graded in his place. */
describe("unit grades and injuries", () => {
  const league = () => {
    const s = createLeague(3, { ...DEFAULT_CONFIG, fantasyDraft: false });
    const qbs = Object.values(s.players).filter((p) => p.nfl_team === "KC" && p.position === "QB" && !p.retired);
    const [star, backup] = [qbs[0]!, qbs[1]!];
    for (const p of qbs) p.overall = 40;
    star.overall = 99;
    backup.overall = 51;
    return { s, star, backup };
  };
  const qb = (s: ReturnType<typeof createLeague>) => unitReport(s, "KC").units.find((u) => u.key === "quarterback")!;

  it("grades the backup when the starter is out, and shows the starter as injured with the duration", () => {
    const { s, star, backup } = league();
    expect(qb(s)).toMatchObject({ grade: "A", injured: [] });
    const rank = sideRatings(s).KC!.offense;
    const projection = projectedStrengths(s).KC!.offense;

    star.injury_status = { status: "out", weeks_out_est: [6, 8], description: "knee" };
    const hurt = qb(s);
    expect(hurt.starters[0]!.id).toBe(backup.id);
    expect(hurt.grade).toBe("F");
    expect(hurt.injured).toEqual([{ id: star.id, name: star.name, position: "QB", overall: 99, note: "Out, 6–8 weeks", playing: false }]);
    expect(sideRatings(s).KC!.offense).toBeLessThan(rank);
    // the projection of the roster is not about who is hurt this week
    expect(projectedStrengths(s).KC!.offense).toBe(projection);
  });

  it("keeps a questionable or doubtful starter on the field, as the engine does, and says so", () => {
    const { s, star } = league();
    star.injury_status = { status: "doubtful", weeks_out_est: [1, 2], description: "ankle" };
    const u = qb(s);
    expect(u.starters[0]!.id).toBe(star.id);
    expect(u.injured[0]).toMatchObject({ playing: true, note: "Doubtful, 1–2 weeks" });
  });
});
