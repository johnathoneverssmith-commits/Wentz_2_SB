// Adds the other two human teams to week.mjs dumps before rescoring: TEAMS=<tree>/ui-source/src/data/teams.ts tsx three_gms.mjs <in> <out>
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
const { TEAMS_BY_CODE } = await import(process.env.TEAMS);
const codes = Object.keys(TEAMS_BY_CODE).sort();
const [from, to] = process.argv.slice(2);
for (const f of readdirSync(from).filter((x) => x.endsWith(".json"))) {
  const d = JSON.parse(readFileSync(`${from}/${f}`, "utf8"));
  const before = d.humanTeams;
  d.humanTeams = [0, 1, 2].map((i) => codes[(d.seed * 7 + i * 11) % codes.length]);
  if (!d.humanTeams.includes(before[0])) throw new Error(`team formula mismatch ${before} ${d.humanTeams}`);
  writeFileSync(`${to}/${f}`, JSON.stringify(d));
}
