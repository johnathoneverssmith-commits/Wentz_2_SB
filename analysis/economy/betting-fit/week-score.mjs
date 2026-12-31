// Turns week.mjs files into Agent C's calibration format, pricing with the SERVER's own book code (bookPrice.ts,
// offerings.ts), so their scorer judges exactly what the server would quote:
//
//   npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/week-score.mjs <dir> <out dir> [--replays 300] [--hold 0.1]
//   node analyze.mjs <out dir> --bar        # claude/funny-pascal-7pz3rz: analysis/economy/betting/analyze.mjs
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

import { bookCandidates, bookOddsX100 } from "../../../online/src/betting/bookPrice.ts";
import { BETTING_CONFIG, bookReplays } from "../../../online/src/betting/config.ts";
import { buildOfferings } from "../../../online/src/betting/offerings.ts";
import { assertLegAllowed, combinedOddsX100, settleGameLeg } from "../../../online/src/betting/rules.ts";
import { TEAMS_BY_CODE } from "../../../ui-source/src/data/teams.ts";

const [dir, outDir] = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const asked = Number(arg("replays", "0")); // 0: what the server plays at the file's talent setting
const hold = Number(arg("hold", String(BETTING_CONFIG.book.hold)));
const gms = Number(arg("gms", "3"));
const teams = Object.fromEntries(Object.entries(TEAMS_BY_CODE).map(([c, t]) => [c, { conference: t.conference, division: t.division }]));
mkdirSync(outDir, { recursive: true });

for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const d = JSON.parse(readFileSync(`${dir}/${file}`, "utf8"));
  const replays = asked || bookReplays(d.talent === "extreme" ? 2 : 1);
  const have = Object.values(d.book)[0].length;
  if (have < replays) throw new Error(`${file}: ${have} book replays, ${replays} needed (week.mjs --book ${replays})`);
  const scores = Object.fromEntries(Object.entries(d.book).map(([game, list]) => [game, list.slice(0, replays).flat()]));
  const truth = d.truth;
  const reps = Object.values(truth)[0].length;
  const half = Math.floor(reps / 2);
  const evaluate = (legs, from, to) => {
    let ret = 0;
    let win = 0;
    let push = 0;
    for (let i = from; i < to; i++) {
      const results = legs.map((l) => {
        const [h, a] = truth[`${l.game.week}:${l.game.home}:${l.game.away}`][i];
        return settleGameLeg(l, { homeScore: h, awayScore: a });
      });
      const live = legs.filter((_, k) => results[k] === "won");
      if (results.includes("lost")) continue;
      if (!live.length) {
        ret += 1;
        push++;
      } else {
        ret += combinedOddsX100(live) / 100;
        win++;
      }
    }
    return { ev: ret / (to - from) - 1, win: win / (to - from), push: push / (to - from), n: to - from };
  };
  const record = (legs) => ({ a: evaluate(legs, 0, half), b: evaluate(legs, half, reps) });
  const priced = (c) => ({ ...c.leg, oddsX100: bookOddsX100(c.p, hold) });
  const all = bookCandidates(scores, new Set(["moneyline", "spread", "total"]));
  const singles = all.map((c) => ({ kind: c.req.kind, key: c.key, q: c.p, odds: bookOddsX100(c.p, hold), game: c.game, ...record([priced(c)]) }));
  const takeableByAll = (c) => d.humanTeams.every((t) => { try { assertLegAllowed(c.leg, { ownTeam: t, excluded: new Map(), teams }); return true; } catch { return false; } });
  const boards = {};
  const sets = { moneyline: ["moneyline"], spread: ["spread"], total: ["total"], singles: ["moneyline", "spread", "total"], parlay: ["moneyline", "spread", "total", "parlay"] };
  for (const [name, gates] of Object.entries(sets)) {
    const set = new Set(gates);
    const cands = bookCandidates(scores, set);
    const board = buildOfferings(cands, gms, `${d.leagueId}|w${d.week}`, { parlays: set.has("parlay"), futures: false, takeableByAll, maxGap: BETTING_CONFIG.book.maxTierGap, tolerance: BETTING_CONFIG.book.tierTolerance });
    // a board that cannot be filled does not open
    boards[name] = board.length !== gms * 3 ? [] : board.map((o) => {
      const legs = o.reqs.map((r) => priced(cands.find((c) => c.req === r)));
      return { tier: o.tier, type: o.type, kinds: o.reqs.map((r) => r.kind), q: o.p, odds: combinedOddsX100(legs), ...record(legs) };
    });
  }
  const meta = { talent: d.talent, window: d.window, referencePlayers: "full", replays, hold };
  writeFileSync(`${outDir}/${file}`, JSON.stringify({ meta, leagues: [{ seed: d.seed, singles, boards }] }));
  console.log(`${file}: boards ${Object.entries(boards).map(([k, v]) => `${k} ${v.length}`).join(", ")}`);
}
