#!/usr/bin/env bash
# The pass bar's confirmation run on the server's simulating book (BETTING_PASS_BAR.md, 48/24/24/24 leagues, 400 replays).
# Seeds: base = 100000 + (0x6d3c29b8 mod 800000), the frozen pricing SHA; arm k at base+1000k; test-3 training at base+9000.
# Code: a worktree at the built version c918fd3b. Uses the author's week.mjs (truth and book replays) and, for scoring,
# week-score.mjs and analyze.mjs. Division and champion are not priced by the book and are not run. Resumable.
# usage: run_frozen.sh <code worktree> <outdir>
set -euo pipefail
CODE="$1"; OUT="$2"; cd "$CODE"
BASE=$((100000 + 16#6d3c29b8 % 800000))
export DATABASE_URL=postgres://unused@127.0.0.1:1/unused NFL_POOL_PATH="$CODE/ui-source/src/data/pool-2026.json"
git rev-parse HEAD; nproc; echo "base $BASE"
for spec in "main 0 48 amplified 1" "realistic 1 24 realistic 1" "extreme 2 24 extreme 1" "later 3 24 amplified 2" "train 9 8 amplified 1"; do
  read -r name k n talent window <<<"$spec"; D="$OUT/$name"; mkdir -p "$D"
  for ((i = 0; i < n; i++)); do echo $((BASE + 1000 * k + i)); done | xargs -P "$(nproc)" -I{} bash -c '
    [ -s "'"$D"'/{}.json" ] && exit 0
    nice npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/week.mjs --seed {} --truth 400 --book 400 --talent '"$talent"' --window '"$window"' --out "'"$D"'/{}.tmp" 2>&1 | grep -v "^engine:" || true
    [ -s "'"$D"'/{}.tmp" ] && mv "'"$D"'/{}.tmp" "'"$D"'/{}.json"
  '
  have=$(ls "$D"/*.json | wc -l)
  [ "$have" -eq "$n" ] || { echo "arm $name: only $have of $n leagues"; exit 1; }
  npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/week-score.mjs "$D" "$D/dump" > "$D/score.log"
  echo "ARM-DONE $name $(date -u +%FT%TZ)"
done
echo ARMS-DONE
