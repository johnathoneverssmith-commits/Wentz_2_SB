/**
 * What the largest purchasable rating lift (E3, +3 on one starter) does in the engine.
 *
 * Paired games (same seed with and without the lift), every team as buyer, the shift applied the way
 * `applyRatingDeltas` applies event ratings (overall and every attribute, clamped 1-99).
 * Talent scale 1.5 is the new-league default. Home/away alternates. Franchise extras (staffs, weather,
 * injuries carried across weeks) are omitted, so read the result as an order of magnitude.
 *
 *   npx tsx analysis/economy/event_effect.ts --shard 0 --shards 4 --seeds 160 > out.json
 */
import { readFileSync } from "node:fs";

import type { Player } from "../../src/schema/player.js";
import { Roster, loadPool, setReferencePool, teamList } from "../../src/engine/roster.js";
import { simulateGame } from "../../src/engine/sim.js";

const arg = (name: string, d: number): number => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? d : Number(process.argv[i + 1]);
};
const shard = arg("shard", 0);
const shards = arg("shards", 1);
const seeds = arg("seeds", 160);
const delta = arg("delta", 3);

const raw = JSON.parse(readFileSync(new URL("../../ui-source/src/data/pool-2026.json", import.meta.url), "utf8"));
setReferencePool((Array.isArray(raw) ? raw : raw.players) as Player[]);

const clamp = (v: number) => Math.max(1, Math.min(99, v + delta));
function lifted(team: string, id: string): Roster {
  return new Roster(
    team,
    loadPool()
      .get(team)!
      .map((p) => {
        if (p.id !== id) return p;
        const attributes: Record<string, number> = {};
        for (const [k, v] of Object.entries(p.attributes)) attributes[k] = typeof v === "number" ? clamp(v) : (v as never);
        return { ...p, overall: clamp(p.overall), attributes } as Player;
      }),
  );
}

const teams = teamList();
const out: { team: string; slot: string; n: number; dMargin: number[]; dWin: number[] }[] = [];
for (let t = shard; t < teams.length; t += shards) {
  const team = teams[t]!;
  const base = new Roster(team, loadPool().get(team)!);
  for (const slot of ["QB", "WR"]) {
    const star = base.depth.get(slot)?.[0];
    if (!star) continue;
    const up = lifted(team, star.id);
    const row = { team, slot, n: seeds, dMargin: [] as number[], dWin: [] as number[] };
    for (let s = 0; s < seeds; s++) {
      const opp = teams[(t + 1 + (s % (teams.length - 1))) % teams.length]!;
      const other = new Roster(opp, loadPool().get(opp)!);
      const atHome = s % 2 === 0;
      const run = (mine: Roster) => {
        const home = atHome ? mine : other;
        const away = atHome ? other : mine;
        const g = simulateGame(1_000_003 * (t + 1) + s, home.team, away.team, { homeRoster: home, awayRoster: away, talentScale: 1.5 });
        const [hs, as] = g.score;
        const margin = atHome ? hs - as : as - hs;
        return { margin, win: margin > 0 ? 1 : margin === 0 ? 0.5 : 0 };
      };
      const a = run(base);
      const b = run(up);
      row.dMargin.push(b.margin - a.margin);
      row.dWin.push(b.win - a.win);
    }
    out.push(row);
  }
}
process.stdout.write(JSON.stringify(out));
