#!/usr/bin/env bash
# The pass bar's held-out arms. usage: run_bar.sh <code worktree> <outdir> <arm number 0-4> ; resumable (one file per league)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CODE="$1"; OUT="$2"; K="$3"
BASE=$((100000 + 16#9a894fa1 % 800000))
case "$K" in
  0) arm=main n=12 reps=400 talent=amplified window=1 extra= ;;
  1) arm=realistic n=8 reps=400 talent=realistic window=1 extra= ;;
  2) arm=extreme n=8 reps=400 talent=extreme window=1 extra= ;;
  3) arm=window2 n=8 reps=400 talent=amplified window=2 extra= ;;
  4) arm=futures n=8 reps=200 talent=amplified window=1 extra=--futures ;;
esac
mkdir -p "$OUT"; cp "$HERE/calibrate.mjs" "$CODE/analysis/economy/betting/calibrate.mjs"; cd "$CODE"
export DATABASE_URL=postgres://unused@127.0.0.1:1/unused NFL_POOL_PATH="$CODE/ui-source/src/data/pool-2026.json"
for ((i = 0; i < n; i++)); do echo $((BASE + 1000 * K + i)); done | xargs -P "$(nproc)" -I{} bash -c '
  [ -s "'"$OUT/$arm"'-{}.json" ] && exit 0
  npx tsx --tsconfig online/tsconfig.json analysis/economy/betting/calibrate.mjs --seeds {} --reps '"$reps"' --talent '"$talent"' --window '"$window $extra"' --out "'"$OUT/$arm"'-{}.tmp" 2>&1 | grep -v "^engine:" || true
  [ -s "'"$OUT/$arm"'-{}.tmp" ] && mv "'"$OUT/$arm"'-{}.tmp" "'"$OUT/$arm"'-{}.json"
'
