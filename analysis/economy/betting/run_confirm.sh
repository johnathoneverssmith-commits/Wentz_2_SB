#!/usr/bin/env bash
# Fresh-seed confirmation of the simulating-book claim (ef290c89): 150 replays, half-point lines, 10% hold, fixed before running.
# Seeds: 100000 + (0xef290c89 mod 800000) + 0..7. usage: run_confirm.sh <code worktree at ef290c89> <outdir>
set -euo pipefail
CODE="$1"; OUT="$2"; mkdir -p "$OUT"; cd "$CODE"
BASE=$((100000 + 16#ef290c89 % 800000))
export DATABASE_URL=postgres://unused@127.0.0.1:1/unused NFL_POOL_PATH="$CODE/ui-source/src/data/pool-2026.json"
for ((i = 0; i < 8; i++)); do echo $((BASE + i)); done | xargs -P "$(nproc)" -I{} bash -c '
  [ -s "'"$OUT"'/{}.json" ] && exit 0
  npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/truth.mjs --seeds {} --reps 800 --talent amplified --window 1 --out "'"$OUT"'/{}.tmp" 2>&1 | grep -v "^engine:" || true
  [ -s "'"$OUT"'/{}.tmp" ] && mv "'"$OUT"'/{}.tmp" "'"$OUT"'/{}.json"
'
node -e '
const fs=require("fs"),zlib=require("zlib"),d=process.argv[1];
const a=fs.readdirSync(d).filter(f=>/^\d+\.json$/.test(f)).sort().map(f=>{const x=JSON.parse(fs.readFileSync(d+"/"+f));return {seed:x.meta.seed,meta:x.meta,leagueId:x.input.leagueId,humanTeams:x.humanTeams,games:x.games}});
if(a.length!==8) throw new Error("only "+a.length+" leagues finished");
fs.writeFileSync(d+"/truth.json.gz",zlib.gzipSync(JSON.stringify(a)));' "$OUT"
npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/sim-bar.mjs "$OUT/truth.json.gz" --n 150 --lines half --hold 0.10 --dump "$OUT/dump" | grep -v "^engine:" > "$OUT/sim.log"
echo CONFIRM-DONE
