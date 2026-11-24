#!/usr/bin/env bash
# Auto-open lanes for free slots (no leader session needed).
#   scripts/cook2-helpers/auto-fill.sh <S6> [auto|owner]        # one pass: spawn candidates into free slots
#   scripts/cook2-helpers/auto-fill.sh <S6> [auto|owner] --loop # repeat every 60s until no todo task is left
# Candidates come from leader-tick.sh (todo, dependencies done, no claim). Code-overlap between lanes is NOT checked
# here, so by default it opens at most COOK2_FILL_MAX (default 1) lane per pass; COOK2_FILL_MAX=3 fills all free slots.
# Spawning goes only through cook2-lanes.sh spawn (atomic claim).
set -uo pipefail
S=${1:?usage: auto-fill.sh <S6> [auto|owner] [--loop]}; MODE=${2:-auto}; LOOP=${3:-}
[ "$MODE" = "--loop" ] && { LOOP=--loop; MODE=auto; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
LANES="$HERE/../cook2-lanes.sh"
MAXN=${COOK2_FILL_MAX:-1}
pass() {
  "$HERE/leader-tick.sh" "$S" --record >/dev/null 2>&1
  local line free cands opened=0
  line=$("$HERE/leader-tick.sh" "$S" --show | grep '^SLOT ' | head -1)
  [ -z "$line" ] && return 1
  free=$(sed -E 's/.*free=([0-9]+).*/\1/' <<<"$line")
  cands=$(sed -E 's/.*candidates=([^ ]+).*/\1/' <<<"$line" | tr ',' ' ')
  for t in $cands; do
    [ "$opened" -ge "$free" ] || [ "$opened" -ge "$MAXN" ] && break
    if "$LANES" spawn "$t" "$S" "$MODE"; then opened=$((opened+1)); echo "auto-fill: opened $t"; fi
  done
  "$HERE/leader-tick.sh" "$S" --ack
  return 0
}
if [ "$LOOP" = "--loop" ]; then
  while :; do
    pass; sleep 60
    "$HERE/leader-tick.sh" "$S" --show | grep -q '^GATE' && { echo "auto-fill: all tasks done"; break; }
  done
else pass; fi
