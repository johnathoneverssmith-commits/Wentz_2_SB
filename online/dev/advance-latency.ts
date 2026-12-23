/**
 * How long each season advance takes, through the production start path, under a chosen CPU and memory limit.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:5440/rel_bench \
 *     npx tsx --tsconfig online/tsconfig.json online/dev/advance-latency.ts --mode off|hit|edit|cold [--runs 5] [--cpu 0.5] [--mem 512] [--only reg1,po1]
 *
 * It starts the real server (`tsx --tsconfig online/tsconfig.json online/src/index.ts`, what `npm run online:start` runs)
 * as its own process, puts a recorded checkpoint document back in the database, and presses "advance" over HTTP the way
 * the commissioner's screen does. The documents come from a real league: `bench_snapshots`, filled by a trigger while
 * `e2e-http.ts` plays a season (`--install-trigger` creates it). While a press is in flight it keeps asking the same
 * server for unrelated things and records how long those took.
 *
 *   off   preparation disabled, worker already warm      cold  the same, but the first press after the server starts
 *   hit   a prepared block is waiting (asserted from the server's own `block-prep hit` line, never from the time)
 *   edit  a prepared block existed and a game plan was saved just before the press, so the press must simulate
 *
 * Loopback databases only: it overwrites league documents. The limits use cgroup v1 (Linux, root) and are optional.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";

import pg from "pg";

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : fallback;
};
const url = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/([^@/]*@)?(localhost|127\.0\.0\.1)([:/]|$)/.test(url)) {
  console.error("refused: DATABASE_URL must be a database on this machine");
  process.exit(2);
}
const db = new pg.Client({ connectionString: url });
await db.connect();

if (process.argv.includes("--install-trigger")) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS bench_snapshots (id bigserial PRIMARY KEY, league_id text, version bigint, stage text, state jsonb);
    CREATE OR REPLACE FUNCTION bench_snap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF OLD.stage IN ('offseasonDepthChart','preseason','leagueDevelopments','regularSeason','midseasonDepthChart','playoffs')
      THEN INSERT INTO bench_snapshots (league_id, version, stage, state) VALUES (OLD.league_id, OLD.version, OLD.stage, OLD.state); END IF;
      RETURN NEW; END $$;
    DROP TRIGGER IF EXISTS bench_snap ON league_state;
    CREATE TRIGGER bench_snap BEFORE UPDATE ON league_state FOR EACH ROW EXECUTE FUNCTION bench_snap();`);
  console.log("trigger installed");
  process.exit(0);
}

const mode = arg("mode", "off") as "off" | "hit" | "edit" | "cold";
const runs = Number(arg("runs", "5"));
const only = arg("only", "").split(",").filter(Boolean);
const cpu = Number(arg("cpu", "0"));
const mem = Number(arg("mem", "0"));
const port = Number(arg("port", "8795"));
const password = process.env.E2E_PASSWORD ?? "password123";
const base = `http://127.0.0.1:${port}`;

/* ---- the server, as production starts it ------------------------------ */
let out = "";
let proc: ChildProcess;
let cgroups: string[] = [];
function limit(): string {
  const parts: string[] = [];
  cgroups = [];
  const make = (kind: string, files: [string, string][]) => {
    const dir = `/sys/fs/cgroup/${kind}/advance-latency-${port}`;
    if (!existsSync(dir)) mkdirSync(dir);
    for (const [f, v] of files) writeFileSync(`${dir}/${f}`, v);
    cgroups.push(dir);
    parts.push(`echo $$ > ${dir}/cgroup.procs`);
  };
  if (cpu) make("cpu", [["cpu.cfs_period_us", "100000"], ["cpu.cfs_quota_us", String(Math.round(cpu * 100_000))]]);
  if (mem) make("memory", [["memory.limit_in_bytes", String(mem * 1048576)], ["memory.max_usage_in_bytes", "0"]]);
  return parts.length ? parts.join(" && ") + " && " : "";
}
async function startServer(): Promise<number> {
  out = "";
  const t = Date.now();
  proc = spawn("bash", ["-c", `${limit()}exec node_modules/.bin/tsx --tsconfig online/tsconfig.json online/src/index.ts`], {
    // NODE_OPTIONS from the shell would come along: a cloud container's --max-old-space-size=8192 lets every heap grow past a
    // 512 MB limit, where a real host's Node sizes its heap to that limit. BENCH_NODE_OPTIONS sets one on purpose.
    env: { ...process.env, NODE_OPTIONS: process.env.BENCH_NODE_OPTIONS ?? "", PORT: String(port), SESSION_SECRET: "bench-only", PREPARE_BLOCKS: mode === "off" || mode === "cold" ? "off" : "on", PREPARE_DEBOUNCE_MS: process.env.PREPARE_DEBOUNCE_MS ?? "200" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d) => (out += d));
  proc.stderr!.on("data", (d) => (out += d));
  await until(() => out.includes("schema ready"), 300_000, "the server to start");
  return Date.now() - t;
}
async function stopServer(): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const gone = new Promise((r) => proc.once("exit", r));
  proc.kill("SIGTERM");
  await gone;
}
const lines = (tag: string): Record<string, any>[] =>
  out.split("\n").filter((l) => l.startsWith(`${tag} {`)).map((l) => JSON.parse(l.slice(tag.length + 1)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`the server died (${proc.exitCode ?? proc.signalCode}) while waiting for ${what}\n${out.slice(-1500)}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${out.slice(-1500)}`);
    await sleep(20);
  }
}
/** Resident memory of the server's own process: tsx starts a child, and the child is the server. */
function memory(): { rssMb: number; peakMb: number } {
  let best = { rssMb: 0, peakMb: 0 };
  const walk = (pid: number): void => {
    try {
      const s = readFileSync(`/proc/${pid}/status`, "utf8");
      const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(s)?.[1] ?? 0);
      if (kb("VmRSS") / 1024 > best.rssMb) best = { rssMb: Math.round(kb("VmRSS") / 1024), peakMb: Math.round(kb("VmHWM") / 1024) };
      for (const c of readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").filter(Boolean)) walk(Number(c));
    } catch {
      // it went away
    }
  };
  walk(proc.pid!);
  return best;
}

/* ---- HTTP -------------------------------------------------------------- */
async function call(cookie: string, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: any; ms: number; cookie: string }> {
  const t = performance.now();
  const res = await fetch(base + path, {
    method,
    redirect: "error",
    headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, ms: performance.now() - t, cookie: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

/* ---- the recorded checkpoints ------------------------------------------ */
const league = (await db.query<{ league_id: string }>(`SELECT league_id FROM bench_snapshots GROUP BY 1 ORDER BY max(id) DESC LIMIT 1`)).rows[0]!.league_id;
interface Point { name: string; id: string; stage: string }
const points: Point[] = [];
{
  // The last document before each advance: the next snapshot names a different checkpoint. Where every GM checks in, the
  // first one instead: the later ones already hold somebody's check-in.
  const rows = (
    await db.query<{ id: string; stage: string; key: string }>(
      `SELECT id, stage, concat_ws(':', stage, state->'seasonSegments'->>'index', state->'bracket'->>'currentRound', state->'bracket'->>'champion') AS key
         FROM bench_snapshots WHERE league_id = $1 ORDER BY id`,
      [league],
    )
  ).rows;
  const names: Record<string, string> = {
    offseasonDepthChart: "pre", "preseason": "reg1", "regularSeason:0": "reg2", midseasonDepthChart: "reg3", "regularSeason:2": "reg4",
    "playoffs:3:WC": "po1", "playoffs:3:DIV": "po2", "playoffs:3:CONF": "po3", "playoffs:3:CC": "po3", "playoffs:3:SB": "po4",
  };
  rows.forEach((r, i) => {
    const everyone = r.stage === "offseasonDepthChart" || r.stage === "midseasonDepthChart";
    if (!everyone && rows[i + 1]?.key === r.key) return;
    const name = names[r.key] ?? names[r.key.split(":")[0]!];
    if (name && !points.some((p) => p.name === name)) points.push({ name, id: r.id, stage: r.stage });
  });
}
const people = (await db.query<{ name: string; team_code: string; commissioner: boolean }>(
  `SELECT u.name, f.team_code, l.commissioner = u.id AS commissioner FROM franchises f JOIN users u ON u.id = f.user_id JOIN leagues l ON l.id = f.league_id
    WHERE f.league_id = $1 ORDER BY 3 DESC`, [league])).rows;

async function restore(p: Point): Promise<void> {
  await db.query(
    `UPDATE league_state l SET state = s.state, stage = s.stage, week = (s.state->>'week')::int, season = (s.state->>'season')::int, version = l.version + 1,
            phase_ends_at = now() + interval '1 day' FROM bench_snapshots s WHERE s.id = $1 AND l.league_id = s.league_id`, [p.id]);
}

/* ---- measuring --------------------------------------------------------- */
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
const pct = (xs: number[], q: number): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))] ?? NaN;

let cookies: string[] = [];
async function signIn(): Promise<void> {
  cookies = [];
  for (const p of people) {
    const r = await call("", "POST", "/auth/login", { name: p.name, password });
    if (r.status !== 200) throw new Error(`sign-in failed: ${JSON.stringify(r.body)}`);
    cookies.push(r.cookie);
  }
}
let tick = 0;
const edit = async (): Promise<void> => {
  const r = await call(cookies[1]!, "POST", `/leagues/${league}/actions/gameplan`, { plan: { ...plan, blitz: 5 + (tick++ % 60) } });
  if (r.status !== 200) throw new Error(`the edit was refused: ${JSON.stringify(r.body)}`);
};
const { DEFAULT_PLAN: plan } = await import("@/state/gamePlan.ts");

async function press(p: Point): Promise<Record<string, any>> {
  await restore(p);
  const preparable = !p.name.startsWith("po");
  if ((mode === "hit" || mode === "edit") && preparable) {
    const before = lines("block-prep").filter((e) => e.event === "prepared").length;
    await edit();
    await until(() => lines("block-prep").filter((e) => e.event === "prepared").length > before, 600_000, `${p.name} to be prepared`);
  }
  const view = await call(cookies[0]!, "GET", `/leagues/${league}`);
  const body = { ready: true, stage: view.body.state.stage, ...(view.body.checkpoint ? { checkpoint: view.body.checkpoint } : {}) };
  if (p.name === "pre" || p.name === "reg3") for (const c of cookies.slice(1)) await call(c, "POST", `/leagues/${league}/actions/ready`, body);
  if (mode === "edit" && preparable) await edit();
  const seenTx = lines("league-tx").length;
  const seenSim = lines("block-sim").length;
  // unrelated work the same server has to keep answering
  let busy = true;
  const light: number[] = [];
  const full: number[] = [];
  const probe = (async () => { while (busy) { light.push((await call(cookies[1]!, "GET", "/auth/me")).ms); await sleep(25); } })();
  const reader = (async () => { while (busy) { full.push((await call(cookies[2]!, "GET", `/leagues/${league}`)).ms); await sleep(500); } })();
  const r = await call(cookies[0]!, "POST", `/leagues/${league}/actions/ready`, body);
  busy = false;
  await Promise.all([probe, reader]);
  if (r.status !== 200) return { failed: `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`, ms: r.ms };
  await until(() => lines("league-tx").slice(seenTx).some((e) => e.jobs && e.outcome === "committed"), 10_000, "the transaction's log line").catch(() => undefined);
  const tx = lines("league-tx").slice(seenTx).find((e) => e.jobs);
  if (!tx) return { failed: "the press played no block", ms: r.ms };
  const prepared = tx.sim === "prepared";
  if (mode === "hit" && preparable && !prepared) return { failed: `not a hit: ${JSON.stringify(lines("block-prep").at(-1))}`, ms: r.ms };
  // (after an edit, a press may wait for the fresh preparation already running: a hit, and what its `ms` should show)
  if (mode !== "hit" && mode !== "edit" && prepared) return { failed: "an unexpected hit", ms: r.ms };
  const sim = lines("block-sim").slice(seenSim).find((e) => e.ms !== undefined);
  return { ms: r.ms, lock: tx.lockedMs, sim: tx.blockMs, queue: sim?.queueMs ?? 0, light: pct(light, 0.95), lightMax: Math.max(...light), full: Math.max(...full), jobs: tx.jobs.join("+"), rss: memory().rssMb };
}

const chosen = points.filter((p) => only.length === 0 || only.includes(p.name));
console.log(`mode=${mode} runs=${runs} cpu=${cpu || `all ${cpus().length}`} mem=${mem || "unlimited"} MB  ${cpus()[0]!.model}  node ${process.version}  checkpoints: ${chosen.map((p) => p.name).join(" ")}`);
console.log("checkpoint | games            | press ms: median  max | lock ms med/max | sim ms med/max | queue | light read p95/max | full read max | rss MB");
let failed = 0;
try {
  if (mode !== "cold") {
    console.log(`server ready in ${await startServer()} ms, rss ${memory().rssMb} MB`);
    await signIn();
    // one unmeasured press, so the worker thread and its compiled code are warm for every measured one
    await press(chosen[0]!);
  }
  for (const p of chosen) {
    const got: Record<string, any>[] = [];
    for (let i = 0; i < runs; i++) {
      if (mode === "cold") { await startServer(); await signIn(); }
      got.push(await press(p));
      if (mode === "cold") await stopServer();
    }
    const ok = got.filter((g) => !g.failed);
    const col = (k: string) => ok.map((g) => Math.round(g[k] as number));
    const bad = got.filter((g) => g.failed);
    failed += bad.length;
    if (ok.length) {
      console.log(`${p.name.padEnd(10)} | ${String(ok[0]!.jobs).padEnd(16)} | ${median(col("ms"))}  ${Math.max(...col("ms"))}  [${col("ms").join(" ")}] | ${median(col("lock"))}/${Math.max(...col("lock"))} | ${median(col("sim"))}/${Math.max(...col("sim"))} | ${Math.max(...col("queue"))} | ${Math.max(...col("light"))}/${Math.max(...col("lightMax"))} | ${Math.max(...col("full"))} | ${Math.max(...col("rss"))}`);
    }
    for (const b of bad) console.log(`${p.name.padEnd(10)} | FAILED ${b.failed} after ${Math.round(b.ms)} ms`);
  }
  const m = mode === "cold" ? null : memory();
  if (m) console.log(`peak rss ${m.peakMb} MB`);
} finally {
  await stopServer().catch(() => undefined);
  await db.end();
}
process.exit(failed ? 1 : 0);
