#!/usr/bin/env bash
# Ground-truth batches, one process per league seed, nproc at a time. Resumable: a finished seed is skipped.
#   analysis/economy/betting-fit/run.sh <outdir> <train|holdout|futures>
# Reference pools: full = ui-source/src/data/pool-2026.json; sample = unset (the 8-player sample, what an unconfigured
# server uses); weak = the full pool with every rating 6 lower (never used to fit anything, like talent extreme).
# Seeds: train 8xxx, held out 9xxx. fit.mjs refuses to read a 9xxx file.
set -euo pipefail
cd "$(dirname "$0")/../../.."
OUT="$1"
mkdir -p "$OUT/truth"
export DATABASE_URL=postgres://unused@127.0.0.1:1/unused
export FULL="$PWD/ui-source/src/data/pool-2026.json"
export WEAK="$OUT/pool-weak.json"
[ -s "$WEAK" ] || node -e '
const fs=require("fs");const low=(v)=>Math.max(1,v-6);
const pool=JSON.parse(fs.readFileSync(process.env.FULL,"utf8"));
for(const p of pool){p.overall=low(p.overall);for(const k of Object.keys(p.attributes??{}))if(typeof p.attributes[k]==="number")p.attributes[k]=low(p.attributes[k]);}
fs.writeFileSync(process.env.WEAK,JSON.stringify(pool));'
jobs() { # arm pool reps talent window extra seeds...
  local arm=$1 pool=$2 reps=$3 talent=$4 window=$5 extra=$6
  shift 6
  for s in "$@"; do echo "$arm $pool $reps $talent $window $extra $s"; done
}
case "$2" in
  train) { jobs full-amp full 200 amplified 1 - $(seq 8101 8108); jobs full-real full 200 realistic 1 - $(seq 8201 8204); jobs sample sample 200 amplified 1 - $(seq 8401 8404); } ;;
  holdout) { jobs full-amp full 200 amplified 1 - $(seq 9101 9108); jobs full-real full 200 realistic 1 - $(seq 9201 9204);
             jobs sample sample 200 amplified 1 - $(seq 9401 9404); jobs window2 full 200 amplified 2 - $(seq 9301 9303);
             jobs weak weak 200 amplified 1 - $(seq 9601 9604); jobs extreme full 200 extreme 1 - $(seq 9701 9703); } ;;
  futures) jobs futures full 100 amplified 1 --futures $(seq 9501 9502) ;;
esac | OUT="$OUT" xargs -P "$(nproc)" -n 7 bash -c '
  arm=$0 pool=$1 reps=$2 talent=$3 window=$4 extra=$5 seed=$6
  [ "$extra" = - ] && extra=
  f="$OUT/truth/$arm-$seed.json"
  [ -s "$f" ] && exit 0
  case "$pool" in full) export NFL_POOL_PATH="$FULL";; weak) export NFL_POOL_PATH="$WEAK";; *) unset NFL_POOL_PATH;; esac
  npx tsx --tsconfig online/tsconfig.json analysis/economy/betting-fit/truth.mjs \
    --seeds "$seed" --reps "$reps" --talent "$talent" --window "$window" $extra --out "$f" 2>&1 | grep -v "^engine:" || true
'
