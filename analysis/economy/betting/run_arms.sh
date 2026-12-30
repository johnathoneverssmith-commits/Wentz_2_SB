#!/usr/bin/env bash
# Preview of the bar's unrun arms on the simulating book (ef290c89: 150 replays, half lines, 10% hold), plus the test-3
# training leagues. Seeds as the bar fixes them: base = 100000 + (0xef290c89 mod 800000), arm k at base+1000k, training
# at base+9000. A later frozen SHA gets its own seeds; these do not carry over. Resumable.
# usage: run_arms.sh <code worktree at ef290c89> <outdir>
set -euo pipefail
CODE="$1"; OUT="$2"; cd "$CODE"
BASE=$((100000 + 16#ef290c89 % 800000))
export DATABASE_URL=postgres://unused@127.0.0.1:1/unused NFL_POOL_PATH="$CODE/ui-source/src/data/pool-2026.json"
for spec in "realistic 1 realistic 1" "extreme 2 extreme 1" "later 3 amplified 2" "train 9 amplified 1"; do
  read -r name k talent window <<<"$spec"; D="$OUT/$name"; mkdir -p "$D"
  for ((i = 0; i < 8; i++)); do echo $((BASE + 1000 * k + i)); done | xargs -P "$(nproc)" -I{} bash -c '
    [ -s "'"$D"'/{}.json" ] && exit 0
    nice npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/truth.mjs --seeds {} --reps 800 --talent '"$talent"' --window '"$window"' --out "'"$D"'/{}.tmp" 2>&1 | grep -v "^engine:" || true
    [ -s "'"$D"'/{}.tmp" ] && mv "'"$D"'/{}.tmp" "'"$D"'/{}.json"
  '
  node -e '
  const fs=require("fs"),zlib=require("zlib"),d=process.argv[1];
  const a=fs.readdirSync(d).filter(f=>/^\d+\.json$/.test(f)).sort().map(f=>{const x=JSON.parse(fs.readFileSync(d+"/"+f));return {seed:x.meta.seed,meta:x.meta,leagueId:x.input.leagueId,humanTeams:x.humanTeams,games:x.games}});
  if(a.length!==8) throw new Error("only "+a.length+" leagues finished");
  fs.writeFileSync(d+"/truth.json.gz",zlib.gzipSync(JSON.stringify(a)));' "$D"
  [ "$name" = train ] || npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/sim-bar.mjs "$D/truth.json.gz" --n 150 --lines half --hold 0.10 --dump "$D/dump" | grep -v "^engine:" > "$D/sim.log"
  echo "ARM-DONE $name"
done
echo ARMS-DONE
