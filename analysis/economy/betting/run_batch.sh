#!/usr/bin/env bash
# Runs one batch of study arms, one process per league seed, $(nproc) at a time.
#   analysis/economy/betting/run_batch.sh <outdir> <batch: a|b|c>
set -euo pipefail
cd "$(dirname "$0")/../../.."
OUT="$1"
mkdir -p "$OUT"
export DATABASE_URL=postgres://unused@127.0.0.1:1/unused
FULL="$PWD/ui-source/src/data/pool-2026.json"
jobs() { # arm pool reps talent window extra seeds...
  local arm=$1 pool=$2 reps=$3 talent=$4 window=$5 extra=$6
  shift 6
  for s in "$@"; do echo "$arm $pool $reps $talent $window $extra $s"; done
}
case "$2" in
  a) { jobs main full 400 amplified 1 - $(seq 7101 7112); jobs sample sample 300 amplified 1 - $(seq 7401 7404); } ;;
  b) { jobs realistic full 400 realistic 1 - $(seq 7201 7208); jobs window2 full 400 amplified 2 - $(seq 7301 7308); } ;;
  c) jobs futures full 200 amplified 1 --futures $(seq 7501 7503) ;;
esac | xargs -P "$(nproc)" -n 7 bash -c '
  arm=$0 pool=$1 reps=$2 talent=$3 window=$4 extra=$5 seed=$6
  [ "$extra" = - ] && extra=
  [ -s '"$OUT"'/"$arm-$seed.json" ] && exit 0   # one seed per file, written when it is complete: rerunning resumes
  if [ "$pool" = full ]; then export NFL_POOL_PATH='"$FULL"'; else unset NFL_POOL_PATH; fi
  npx tsx --tsconfig online/tsconfig.json analysis/economy/betting/calibrate.mjs \
    --seeds "$seed" --reps "$reps" --talent "$talent" --window "$window" $extra --out '"$OUT"'/"$arm-$seed.json" 2>&1 | grep -v "^engine:" || true
'
