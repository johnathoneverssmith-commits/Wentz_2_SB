// Public team ratings for the study leagues (test 3 of BETTING_PASS_BAR.md), rebuilt from each dump's seed exactly as
// betting-fit/week.mjs builds the league. Run from the frozen tree:
//   npx tsx --tsconfig online/tsconfig.json <this file> <tree> <talent> <dump dir> <out.json>
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const [tree, talent, dir, out] = process.argv.slice(2);
const { createLeague, DEFAULT_CONFIG, fillRosterGaps } = await import(`${tree}/ui-source/src/state/seed.ts`);
const OFF = new Set(["QB", "RB", "FB", "WR", "TE", "OT", "OG", "C", "LT", "RT", "LG", "RG", "T", "G", "OL", "HB"]);
const ST = new Set(["K", "P", "LS"]);
const res = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
  const seed = Number(f.match(/(\d+)\.json$/)[1]);
  const s = createLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: 3, talentImpact: talent });
  fillRosterGaps(s);
  const players = Object.values(s.players);
  const teams = {};
  for (const code of Object.keys(s.teams)) {
    const mine = players.filter((p) => p.nfl_team === code);
    const top = (keep) => mine.filter(keep).map((p) => p.overall).sort((a, b) => b - a).slice(0, 11);
    const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    teams[code] = { off: mean(top((p) => OFF.has(p.position))), def: mean(top((p) => !OFF.has(p.position) && !ST.has(p.position))) };
    if (!Number.isFinite(teams[code].off + teams[code].def)) throw new Error(`no rating for ${code} in ${seed}`);
  }
  res[seed] = teams;
}
writeFileSync(out, JSON.stringify(res));
console.log(`${Object.keys(res).length} leagues rated`);
