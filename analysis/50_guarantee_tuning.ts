/**
 * 50_guarantee_tuning.ts -- bounded multi-season CPU cap comparison of two contract-guarantee rule sets.
 *
 * WHAT IT COMPARES. The same seeded all-CPU leagues are played for N seasons through the real store actions
 * (the same stage loop as ui-source/scripts/franchise_stress_test.ts), once against each of two checkouts of
 * ui-source:
 *   A  the base terms: rookie guarantee = the whole scale, seeded veterans' guarantee as before (x1), and a
 *      release that ignores the guarantee (priced from cap hits and bonus only)
 *   B  the approved terms: rookies guaranteed through year one, seeded guarantee halved, release keeps the
 *      unpaid guarantee (team.cap.deadLater)
 * There is no production toggle: A is a scratch worktree of the same commit with the guarantee commit reverted
 * (`git revert --no-commit 0b70ba2 4d21d83`), B is the branch head. Everything else is identical.
 *
 * USAGE (run from the ui-source directory of the checkout being measured; tsx needs its tsconfig for "@/"):
 *   cd <checkout>/ui-source
 *   npx tsx --tsconfig tsconfig.app.json ../analysis/50_guarantee_tuning.ts run --label B --seeds 101,102,103,104 --seasons 5 --out /tmp/B.json
 *   npx tsx --tsconfig tsconfig.app.json ../analysis/50_guarantee_tuning.ts compare /tmp/A.json /tmp/B.json
 *
 * METRICS (per league seed and season, then pooled):
 *   roster completion  teams at the preseason gate not at ROSTER_SIZE or violating positional minimums;
 *                      players signed off the market outside the free-agency/draft stages (roster-fill signings)
 *   dead cap           cap.dead + sum(cap.deadLater) per team at the end of each season: mean / p95 / max
 *   over the cap       teams with cap.used > cap.total at the preseason gate
 *   releases           CPU cuts (on a team, then a non-retired free agent without an expiry) by stage
 *   free agency        signings and first-year spend in the free-agency stages
 *   rookie retention   share of each draft class still on the drafting team one and two seasons later
 *   cap health         mean cap space at the preseason gate
 * Added with the cap-legality pass: demotions (a player moving onto his club's practice squad, per season), gateOverCap
 * (teams over the cap counting contracts + practice squad + dead money, `capUsedOf`, at the free-agency / trade /
 * mid-season summaries and the preseason gate; `overCap` is the older preseason-only `cap.used` count).
 * KNOWN, SEPARATE, PRE-EXISTING ISSUE (not in scope here and not fixed by this harness): the store's headless playoff
 * step stalls on master too; this script works around it for measurement only.
 * HARNESS NOTE: the store's headless playoff step never completes on master either (`npm run franchise:stress` stops at
 * "Season flow did not complete ... stopped at playoffs", with ~4,450 cap_ledger_mismatch alerts because that check ignores
 * dead money), so the bracket is played with MockSimulationService.simulatePlayoffRound, identically in A and B.
 * It is a measurement, not a gate: it exits 0 and prints tables.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (n: string, d?: string): string | undefined => {
  const i = argv.indexOf(`--${n}`);
  return i < 0 ? d : argv[i + 1];
};

const STAT_KEYS = ["badSize", "minViol", "fillSignings", "faSignings", "faSpend", "cuts", "overCap", "gateOverCap", "demotions", "demotionOwed", "capSpace", "deadMean", "deadP95", "deadMax", "deadLaterMean"] as const;
type StatKey = (typeof STAT_KEYS)[number];
type Row = Record<StatKey, number>;
const newRow = (): Row => Object.fromEntries(STAT_KEYS.map((k) => [k, 0])) as Row;
/** Rookie-retention counters: the class drafted, and how many are still on the drafting club one (n1/kept1) and two (n2/kept2) seasons on. */
interface Rookie { drafted: number; kept1: number; n1: number; kept2: number; n2: number; cutYr1: number; anyTeam1: number; }
interface Result { label: string; seeds: number[]; seasons: number; perSeed: Record<string, Record<string, Row>>; cuts: Record<string, number>; rookie: Rookie; teamSeasons: number; }
const bump = (m: Record<string, number>, k: string): void => { m[k] = (m[k] ?? 0) + 1; };

const mean = (a: number[]): number => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const pct = (a: number[], q: number): number => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]!; };
const r2 = (n: number): number => Math.round(n * 100) / 100;

async function run(): Promise<void> {
  const label = opt("label", "run")!;
  const seeds = (opt("seeds", "101,102,103,104")!).split(",").map(Number);
  const seasons = Number(opt("seasons", "5"));
  const out = opt("out", `/tmp/guarantee_${label}.json`)!;
  const ui = resolve(process.cwd()); // the checkout's ui-source
  const imp = (p: string): Promise<any> => import(pathToFileURL(resolve(ui, "src", p)).href);

  const saved = new Map<string, string>();
  Object.assign(globalThis, { fetch: () => Promise.reject(new TypeError("headless mock mode")) });
  const { MockSimulationService } = await imp("sim/MockSimulationService.ts");
  const orig = MockSimulationService.prototype.generateInitialPool;
  MockSimulationService.prototype.generateInitialPool = function (seed: number, mode: string) { return structuredClone(orig.call(this, seed, mode)); };
  const { useStore } = await imp("state/store.ts");
  Object.assign(globalThis, { window: { localStorage: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem: (k: string) => { saved.delete(k); } } } });
  const { DEFAULT_CONFIG } = await imp("state/seed.ts");
  const { ROSTER_SIZE } = await imp("sim/roster-template.ts");
  const { rosterMinimumViolations } = await imp("state/rosterRepair.ts");
  const { capUsedOf } = await imp("state/seed.ts");
  // what the old deal of a demoted player still owed: B charges it (`demotionCharge`); the prior terms had no such rule,
  // so there it is the release price of the same deal (`releaseCharge`) that was left uncharged, and 0 where neither exists
  const rc = await imp("state/releaseCost.ts");
  const owedOnDemotion = (contract: unknown): number => {
    const f = rc.demotionCharge ?? rc.releaseCharge;
    if (!f || !contract) return 0;
    const ch = f({ contract }) as { now: number; later: number[] };
    return ch.now + ch.later.reduce((a: number, b: number) => a + b, 0);
  };
  const state = (): any => useStore.getState();
  const setViewer = (team: string): void => { const gm = state().gms.find((g: any) => g.teamCode === team); if (gm) useStore.setState({ viewerGmId: gm.id }); };
  const ready = (): void => { for (const gm of state().gms) if (gm.isHuman) state().setReady(gm.id, true); };

  async function act(stage: string): Promise<void> {
    let s = state();
    switch (stage) {
      case "setup": for (const gm of s.gms) if (!gm.teamCode) s.pickTeam(gm.id, Object.keys(s.teams).find((c) => !s.gms.some((g: any) => g.teamCode === c))!); break;
      case "fantasyDraft": case "offseasonDraft": s.startDraft(stage === "fantasyDraft" ? "fantasy" : "rookie"); s.autopickRemaining(); break;
      case "coachingDraft": {
        let guard = 500;
        while (state().coachingDraft && state().coachingDraft.currentPickIndex < state().coachingDraft.pickOrder.length && guard-- > 0) {
          s = state(); const board = s.coachingDraft; const team = board.pickOrder[board.currentPickIndex]; setViewer(team);
          const taken = new Set(Object.values(s.coaches).filter((c: any) => c.team === team).map((c: any) => c.role));
          const coach: any = Object.values(s.coaches).filter((c: any) => c.team === null && !taken.has(c.role)).sort((a: any, b: any) => (b.overall ?? 0) - (a.overall ?? 0) || a.id.localeCompare(b.id))[0];
          if (!coach || !state().draftCoach(coach.id).ok) throw new Error(`coaching draft stalled at ${team}`);
        }
        break;
      }
      case "freeAgency": case "midseasonFreeAgency": {
        let guard = 600;
        while (state().freeAgencyEvent && !state().freeAgencyEvent.complete && guard-- > 0) {
          s = state(); const e = s.freeAgencyEvent; const team = e.order[e.turnIndex]; if (!team) break; setViewer(team);
          const r = state().freeAgencyTurn({ pass: true }); if (!r.ok) throw new Error(`FA stalled: ${r.reason}`);
        }
        break;
      }
      case "tradeDeadline": {
        let guard = 130;
        while (state().tradeDeadline && !state().tradeDeadline.done && guard-- > 0) {
          s = state(); const d = s.tradeDeadline; const team = d.active ? (d.active.awaiting === "recipient" ? d.active.toTeam : d.active.fromTeam) : d.order[d.index]; if (!team) break; setViewer(team);
          const r = state().deadlineTurn(d.active ? { kind: "deny" } : { kind: "skip" }); if (!r.ok) throw new Error(`deadline stalled: ${r.reason}`);
        }
        break;
      }
      case "coachingHiring": case "offseasonFreeAgency": { const subject = stage === "coachingHiring" ? "coaches" : "players"; s.startBidding(subject); for (let i = 0; i < 6; i++) state().advanceBiddingDay(subject); break; }
      case "offseasonSignings": for (const pick of s.draft?.results ?? []) if (pick.selectedId && s.gms.some((g: any) => g.teamCode === pick.teamCode)) state().signRookie(pick.selectedId, pick.teamCode); break;
      case "preseason": case "regularSeason": await s.simulateGameDay(); break;
      case "playoffs": {
        // the store's playoff step does not complete headless on master either (franchise:stress: "did not complete ... stopped at
        // playoffs"), so the bracket is played with the mock service's own round sim, identically for both variants
        const mock = new MockSimulationService();
        let g = 12;
        while (!state().bracket?.champion && g-- > 0) useStore.setState({ bracket: mock.simulatePlayoffRound(state(), state().bracket.currentRound) });
        break;
      }
      default: break;
    }
  }

  const cuts: Record<string, number> = {};
  const rookie: Rookie = { drafted: 0, kept1: 0, n1: 0, kept2: 0, n2: 0, cutYr1: 0, anyTeam1: 0 };
  const perSeed: Result["perSeed"] = {};
  let teamSeasons = 0;
  const FA_STAGES = new Set(["freeAgency", "midseasonFreeAgency", "offseasonFreeAgency", "fantasyDraft", "offseasonDraft", "offseasonSignings", "coachingHiring"]);

  for (const seed of seeds) {
    await state().newLeague(seed, { ...DEFAULT_CONFIG, humanGmCount: 1, difficulty: "standard" });
    const gm = state().gms[0]; state().pickTeam(gm.id, Object.keys(state().teams)[0]);
    useStore.setState((s: any) => ({ gms: s.gms.map((g: any) => ({ ...g, isHuman: false })), teams: Object.fromEntries(Object.entries(s.teams).map(([k, t]: any) => [k, { ...t, controlledBy: { kind: "ai" } }])) }));
    const bySeason: Record<string, Row> = (perSeed[seed] = {});
    const row = (season: number): Row => (bySeason[season] ??= newRow());
    let prev = new Map<string, any>();
    const snap = (): Map<string, any> => new Map(Object.values(state().players).map((p: any) => [p.id, { t: p.nfl_team, fa: !!p.free_agent, ret: !!p.retired, exs: p.expired_season, exf: p.expired_from, c: p.contract ? structuredClone(p.contract) : null }]));
    const classes: { season: number; ids: Map<string, string> }[] = [];
    let finished = 0, lastSeason = state().season, guard = seasons * 600 + 100, seenDraft = new Set<string>();
    prev = snap();
    while (guard-- > 0) {
      const s = state(); const stage = s.stage; const season = s.season;
      if (process.env.TRACE && stage === "playoffs") process.stderr.write(`${season} ${stage} round=${s.bracket?.currentRound} m=${s.bracket?.matchups?.length} done=${s.bracket?.matchups?.filter((m: any) => m.winner).length} champ=${s.bracket?.champion}\n`);
      // diffs since the previous stage start
      const cur = snap();
      for (const [id, now] of cur) {
        const was = prev.get(id); if (!was) continue;
        const p = s.players[id];
        if (!was.fa && !was.ret && !now.fa && !now.ret && was.t !== now.t) { if (now.t === `PS:${was.t}`) { row(season).demotions++; row(season).demotionOwed += owedOnDemotion(was.c); } continue; } // a demotion to the practice squad, or a trade
        if (!was.fa && !was.ret && now.fa && !now.ret && !(now.exf === was.t && now.exs !== was.exs)) { bump(cuts, `cut:${stage}`); row(season).cuts++; }
        if (was.fa && !now.fa && !now.ret) {
          const hit = p?.contract?.cap_hit_by_year?.[0] ?? 0;
          if (/reeAgency|Signings|Hiring/.test(stage) || FA_STAGES.has(stage)) { row(season).faSignings++; row(season).faSpend += hit; }
          else if (stage !== "fantasyDraftSummary" && stage !== "setup") { row(season).fillSignings++; bump(cuts, `fill:${stage}`); }
        }
      }
      prev = cur;
      // the reconciliation / preseason gates: teams over the cap counting everything the books hold (contracts + dead money)
      if (["freeAgencySummary", "tradeDeadlineSummary", "midseasonFreeAgencySummary", "preseason"].includes(stage)) {
        for (const code of Object.keys(s.teams)) if (capUsedOf(s, code) > s.teams[code].cap.total + 0.05) row(season).gateOverCap++;
      }
      if (stage === "preseason") {
        const r = row(season);
        const spaces: number[] = [];
        for (const [code, t] of Object.entries<any>(s.teams)) {
          const n = Object.values<any>(s.players).filter((p) => p.nfl_team === code && !p.retired && !p.free_agent).length;
          if (n !== ROSTER_SIZE) { r.badSize++; if (process.env.TRACE_SIZE) process.stderr.write(`BADSIZE seed=${seed} season=${season} team=${code} n=${n} used=${t.cap.used} total=${t.cap.total} booked=${capUsedOf(s, code)} dead=${t.cap.dead} deadLater=${JSON.stringify(t.cap.deadLater ?? [])}\n`); }
          if (rosterMinimumViolations(s, code).length) r.minViol++;
          if (t.cap.used > t.cap.total + 0.05) r.overCap++;
          spaces.push(t.cap.total - t.cap.used);
        }
        r.capSpace = r2(mean(spaces)); teamSeasons += Object.keys(s.teams).length;
      }
      if (stage === "endOfSeasonAnnounce") {
        const r = row(season);
        const dead = Object.values<any>(s.teams).map((t) => (t.cap.dead ?? 0));
        const later = Object.values<any>(s.teams).map((t) => (t.cap.deadLater ?? []).reduce((a: number, b: number) => a + b, 0));
        const tot = dead.map((d, i) => d + (later[i] ?? 0));
        r.deadMean = r2(mean(tot)); r.deadP95 = r2(pct(tot, 0.95)); r.deadMax = r2(Math.max(...tot)); r.deadLaterMean = r2(mean(later));
      }
      // rookie retention: how many of each draft class are still on the drafting team at later draft stages
      if (stage === "offseasonDraft") {
        for (const c of classes) {
          const yrs = season - c.season;
          if (yrs === 1 || yrs === 2) for (const [id, team] of c.ids) {
            const p = s.players[id]; const on = !!p && !p.retired && !p.free_agent && (p.nfl_team === team || p.nfl_team === `PS:${team}`);
            if (yrs === 1) { rookie.n1++; if (on) rookie.kept1++; } else { rookie.n2++; if (on) rookie.kept2++; }
            if (yrs === 1) { if (p && !p.retired && !p.free_agent) rookie.anyTeam1++; else if (p && !p.retired && p.free_agent && p.expired_from !== team) rookie.cutYr1++; }
          }
        }
      }
      await act(stage);
      ready();
      if (["preseason", "regularSeason"].includes(stage)) await state().finishGameDay();
      else { const m = await state().tryAdvance(); if (!m.moved) throw new Error(`Stage ${stage} refused to advance`); }
      const after = state();
      if (stage === "offseasonDraft" && after.draft && !seenDraft.has(`${season}`)) {
        seenDraft.add(`${season}`);
        const ids = new Map<string, string>();
        for (const pk of after.draft.results) if (pk.selectedId) ids.set(`p_rookie_${pk.selectedId}`, pk.teamCode);
        classes.push({ season, ids }); rookie.drafted += ids.size;
      }
      if (stage === "playoffs" && after.stage === "endOfSeasonAnnounce" && after.bracket?.champion) { if (++finished >= seasons) break; }
      if (after.season !== lastSeason) lastSeason = after.season;
    }
    if (finished < seasons) throw new Error(`seed ${seed}: only ${finished}/${seasons} seasons completed (step guard)`);
    process.stderr.write(`seed ${seed} done (${label}) seasons=${Object.keys(bySeason).length}\n`);
  }
  const res: Result = { label, seeds, seasons, perSeed, cuts, rookie, teamSeasons };
  writeFileSync(out, JSON.stringify(res, null, 1));
  process.stdout.write(`wrote ${out}\n`);
}

function compare(): void {
  const [fa, fb] = [argv[1], argv[2]];
  if (!fa || !fb) throw new Error("usage: compare a.json b.json");
  const A: Result = JSON.parse(readFileSync(fa, "utf8")), B: Result = JSON.parse(readFileSync(fb, "utf8"));
  const keys = STAT_KEYS;
  const sum = (R: Result, k: StatKey, seed?: number): number => Object.entries(R.perSeed).filter(([s]) => seed === undefined || Number(s) === seed).reduce((n, [, ss]) => n + Object.values(ss).reduce((m, r) => m + r[k], 0), 0);
  const cnt = (R: Result, seed?: number): number => Object.entries(R.perSeed).filter(([s]) => seed === undefined || Number(s) === seed).reduce((n, [, ss]) => n + Object.keys(ss).length, 0);
  console.log(`# A=${A.label} (${fa}) vs B=${B.label} (${fb})  seeds=${A.seeds.join(",")} seasons=${A.seasons}`);
  console.log("metric | " + ["pooled", ...A.seeds.map(String)].map((x) => `A:${x} B:${x}`).join(" | "));
  for (const k of keys) {
    const additive = ["badSize", "minViol", "fillSignings", "faSignings", "faSpend", "cuts", "overCap", "gateOverCap", "demotions", "demotionOwed"].includes(k);
    const f = (R: Result, seed?: number): string => { const t = sum(R, k, seed); return String(r2(additive ? t : t / Math.max(1, cnt(R, seed)))); };
    const cells = [undefined, ...A.seeds].map((s) => `${f(A, s)} / ${f(B, s)}`);
    console.log(`${k}${additive ? " (sum)" : k.includes("dead") && k !== "deadMax" ? " (mean over seasons)" : ""} | ${cells.join(" | ")}`);
  }
  const rr = (R: Result): string => `drafted=${R.rookie.drafted} kept1=${r2((100 * R.rookie.kept1) / Math.max(1, R.rookie.n1))}% kept2=${r2((100 * R.rookie.kept2) / Math.max(1, R.rookie.n2))}% cutOrReleasedYr1=${R.rookie.cutYr1} (of ${R.rookie.n1})`;
  console.log(`rookies A: ${rr(A)}\nrookies B: ${rr(B)}`);
  const stages = new Set([...Object.keys(A.cuts), ...Object.keys(B.cuts)]);
  console.log("cuts / roster-fill by stage (A / B):");
  for (const s of [...stages].sort()) console.log(`  ${s}: ${A.cuts[s] ?? 0} / ${B.cuts[s] ?? 0}`);
}

if (cmd === "run") await run();
else if (cmd === "compare") compare();
else console.log("usage: 50_guarantee_tuning.ts run --label X --seeds 101,102 --seasons 5 --out f.json | compare a.json b.json");
