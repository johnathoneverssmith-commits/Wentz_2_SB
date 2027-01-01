/**
 * Fourth down: the engine against the real NFL, call and conversion apart.
 *
 *   npx tsx analysis/48_fourth_down_audit.ts --pbp <dir with pbp_2023..2025.parquet> [--games 4000] [--out file.json]
 *
 * The raw nflverse files are not in the repo (git-ignored); fetch
 * https://github.com/nflverse/nflverse-data/releases/download/pbp/play_by_play_YYYY.parquet
 * (2023-2025, regular season, the engine's training window).
 *
 * Two questions, kept separate:
 *   CALL        P(go | decision)    by distance x field position, and by game state
 *   CONVERSION  P(first down | go)  by distance and by field position
 * Intervals are Wilson 95%. Sim games are team-clustered only by being many;
 * the intervals treat plays as independent, which slightly understates the width.
 */
import { writeFileSync } from "node:fs";
import { asyncBufferFromFile, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

import { readFileSync } from "node:fs";
import { setReferencePool, teamList } from "../src/engine/roster.js";
import { simulateGame } from "../src/engine/sim.js";

const arg = (n: string, f: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1]! : f; };
const GAMES = Number(arg("games", "4000"));
const PBP = arg("pbp", "");
const OUT = arg("out", "");

interface Dec { ydstogo: number; yl: number; qtr: number; gsr: number; diff: number; act: "GO" | "PUNT" | "FG"; conv: boolean | null }

async function real(): Promise<{ decs: Dec[]; games: number }> {
  const decs: Dec[] = [];
  const gameIds = new Set<string>();
  for (const y of [2023, 2024, 2025]) {
    const file = await asyncBufferFromFile(`${PBP}/pbp_${y}.parquet`);
    const rows = await parquetReadObjects({ file, compressors, columns: ["game_id", "season_type", "down", "play_type", "qb_kneel", "qb_spike", "ydstogo", "yardline_100", "qtr", "game_seconds_remaining", "score_differential", "fourth_down_converted", "fourth_down_failed"] });
    for (const r of rows as Record<string, unknown>[]) {
      if (r.season_type !== "REG" || Number(r.down) !== 4 || Number(r.qb_kneel) === 1 || Number(r.qb_spike) === 1) continue;
      const pt = r.play_type as string;
      if (pt !== "pass" && pt !== "run" && pt !== "punt" && pt !== "field_goal") continue;
      const act = pt === "punt" ? "PUNT" : pt === "field_goal" ? "FG" : "GO";
      gameIds.add(String(r.game_id));
      decs.push({ ydstogo: Number(r.ydstogo), yl: Number(r.yardline_100), qtr: Number(r.qtr), gsr: Number(r.game_seconds_remaining), diff: Number(r.score_differential), act,
        conv: act === "GO" ? Number(r.fourth_down_converted) === 1 : null });
    }
  }
  return { decs, games: gameIds.size };
}

function sim(): Dec[] {
  const teams = teamList();
  const decs: Dec[] = [];
  for (let i = 0; i < GAMES; i++) {
    const n = teams.length, h = teams[i % n]!, a = teams[(i * 7 + 1 + Math.floor(i / n)) % n]!;
    if (h === a) continue;
    const g = simulateGame(880000 + i, h, a, { trace: true, overtime: "nfl" });
    for (const p of g.playTrace ?? []) {
      if (p.down !== 4) continue;
      const act = p.call === "punt" ? "PUNT" : p.call === "field_goal" ? "FG" : "GO";
      const q = p.quarter, parts = p.clock.split(":").map(Number);
      const clockSec = (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
      const gsr = q <= 4 ? (4 - q) * 900 + clockSec : 0; // overtime reads as the game's last seconds
      const own = p.team === 0 ? 0 : 1;
      decs.push({ ydstogo: p.ydstogo, yl: p.ballOn, qtr: Math.min(q, 5), gsr, diff: p.scoreBefore[own]! - p.scoreBefore[1 - own]!, act, conv: act === "GO" ? p.firstDown || p.touchdown : null });
    }
  }
  return decs;
}

function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [NaN, NaN];
  const z = 1.96, p = k / n, d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n), h = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - h) / d, (c + h) / d];
}
const distBin = (d: number) => (d <= 1 ? "1" : d <= 2 ? "2" : d <= 3 ? "3" : d <= 5 ? "4-5" : d <= 9 ? "6-9" : "10+");
const DIST = ["1", "2", "3", "4-5", "6-9", "10+"];
const fpBin = (yl: number) => (yl > 60 ? "own 1-39" : yl > 50 ? "own 40-49" : yl > 35 ? "opp 36-50" : yl > 20 ? "opp 21-35" : yl > 10 ? "opp 11-20" : "opp 1-10");
const FP = ["own 1-39", "own 40-49", "opp 36-50", "opp 21-35", "opp 11-20", "opp 1-10"];
const stateBin = (d: Dec) => {
  const late = d.qtr >= 4 && d.gsr <= 600;
  return late ? (d.diff < -8 ? "late trail 9+" : d.diff < 0 ? "late trail 1-8" : d.diff === 0 ? "late tied" : "late lead") : d.qtr <= 2 ? "first half" : "other 2H";
};
const STATE = ["first half", "other 2H", "late lead", "late tied", "late trail 1-8", "late trail 9+"];

type Cell = { k: number; n: number };
function tab(decs: Dec[], key: (d: Dec) => string, what: "call" | "conv"): Map<string, Cell> {
  const m = new Map<string, Cell>();
  for (const d of decs) {
    if (what === "conv" && d.act !== "GO") continue;
    const c = m.get(key(d)) ?? { k: 0, n: 0 };
    c.n++; if (what === "call" ? d.act === "GO" : d.conv) c.k++;
    m.set(key(d), c);
  }
  return m;
}
const pc = (x: number) => (100 * x).toFixed(1);
function show(title: string, keys: string[], r: Map<string, Cell>, s: Map<string, Cell>): unknown[] {
  console.log(`\n${title}\n${"cell".padEnd(18)} ${"real %".padStart(7)} ${"[95% CI]".padEnd(15)} ${"n".padStart(6)} | ${"sim %".padStart(7)} ${"[95% CI]".padEnd(15)} ${"n".padStart(6)} | diff(pp)  sig`);
  const out: unknown[] = [];
  for (const k of keys) {
    const a = r.get(k) ?? { k: 0, n: 0 }, b = s.get(k) ?? { k: 0, n: 0 };
    if (a.n < 20 && b.n < 20) continue;
    const [al, ah] = wilson(a.k, a.n), [bl, bh] = wilson(b.k, b.n);
    const sig = bl > ah || bh < al ? "***" : "";
    console.log(`${k.padEnd(18)} ${pc(a.k / a.n).padStart(7)} ${`[${pc(al)},${pc(ah)}]`.padEnd(15)} ${String(a.n).padStart(6)} | ${pc(b.k / b.n).padStart(7)} ${`[${pc(bl)},${pc(bh)}]`.padEnd(15)} ${String(b.n).padStart(6)} | ${(100 * (b.k / b.n - a.k / a.n)).toFixed(1).padStart(7)}  ${sig}`);
    out.push({ cell: k, real: { ...a, lo: al, hi: ah }, sim: { ...b, lo: bl, hi: bh } });
  }
  return out;
}

// the engine's default pool is the 8-player sample; play the shipped 2026 league
setReferencePool(JSON.parse(readFileSync(new URL("../ui-source/src/data/pool-2026.json", import.meta.url), "utf8")));
const { decs: R, games: RG } = await real();
const S = sim();
console.log(`real: ${R.length} 4th-down decisions in ${RG} games (2023-25 REG); sim: ${S.length} decisions in ${GAMES} games`);
const res: Record<string, unknown> = { realDecisions: R.length, realGames: RG, simDecisions: S.length, simGames: GAMES };
const all = (ds: Dec[]) => { const go = ds.filter((d) => d.act === "GO"); return { goPerGame: go.length / (ds === R ? RG : GAMES), goShare: go.length / ds.length, conv: go.filter((d) => d.conv).length / go.length }; };
console.log("overall real", all(R), "sim", all(S));
res.overall = { real: all(R), sim: all(S) };
res.callByDist = show("CALL: go rate by distance (all field positions)", DIST, tab(R, (d) => distBin(d.ydstogo), "call"), tab(S, (d) => distBin(d.ydstogo), "call"));
res.callByFp = show("CALL: go rate by field position", FP, tab(R, (d) => fpBin(d.yl), "call"), tab(S, (d) => fpBin(d.yl), "call"));
const dxf = (d: Dec) => `${distBin(d.ydstogo)} @ ${fpBin(d.yl)}`;
res.callGrid = show("CALL: go rate, distance x field position (1-3 yd only)", DIST.slice(0, 3).flatMap((x) => FP.map((f) => `${x} @ ${f}`)), tab(R, dxf, "call"), tab(S, dxf, "call"));
res.callByState = show("CALL: go rate by game state", STATE, tab(R, stateBin, "call"), tab(S, stateBin, "call"));
res.convByDist = show("CONVERSION | go: by distance", DIST, tab(R, (d) => distBin(d.ydstogo), "conv"), tab(S, (d) => distBin(d.ydstogo), "conv"));
res.convByFp = show("CONVERSION | go: by field position", FP, tab(R, (d) => fpBin(d.yl), "conv"), tab(S, (d) => fpBin(d.yl), "conv"));
const dxf2 = (d: Dec) => `${distBin(d.ydstogo)} @ ${d.yl <= 35 ? "opp <=35" : d.yl <= 60 ? "midfield" : "own"}`;
res.convGrid = show("CONVERSION | go: distance x coarse field position", DIST.flatMap((x) => ["own", "midfield", "opp <=35"].map((f) => `${x} @ ${f}`)), tab(R, dxf2, "conv"), tab(S, dxf2, "conv"));
if (OUT) writeFileSync(OUT, JSON.stringify(res));
