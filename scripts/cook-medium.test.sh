#!/usr/bin/env bash
# Self-test of scripts/cook-medium.sh. No Docker, ~12 s.   bash scripts/cook-medium.test.sh
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# make lint runs this inside a medium slot (cook-local-ci.sh): never inherit that holder or a given-up load guard.
unset COOK_MEDIUM_HELD COOK_MEDIUM_LOAD_GAVE_UP
export COOK_MEDIUM_DIR="$T/m" COOK_MEDIUM_SLOTS=2 COOK_MEDIUM_LOAD_MAX=100000 COOK_MEDIUM_NOTICE_SECS=1
fails=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
# 1. three `sleep 3` with 2 slots: two overlap, the third waits => total between 6 and ~9 s
s=$(date +%s)
for _ in 1 2 3; do "$HERE/cook-medium.sh" sleep 3 & done; wait
t=$(( $(date +%s) - s ))
check "3 jobs on 2 slots took ${t}s (6..9)" '[ "$t" -ge 6 ] && [ "$t" -le 9 ]'
# 2. exit status passes through
"$HERE/cook-medium.sh" sh -c 'exit 7'; rc=$?
check "exit status 7 kept (got $rc)" '[ "$rc" -eq 7 ]'
# 3. nested call runs directly (no deadlock with a single slot)
COOK_MEDIUM_SLOTS=1 "$HERE/cook-medium.sh" "$HERE/cook-medium.sh" true; rc=$?
check "nested call does not deadlock (got $rc)" '[ "$rc" -eq 0 ]'
# 4. load guard gives up after COOK_MEDIUM_LOAD_WAIT and still runs
COOK_MEDIUM_LOAD_MAX=0 COOK_MEDIUM_LOAD_WAIT=2 "$HERE/cook-medium.sh" true 2>"$T/e"; rc=$?
check "load guard runs anyway after the wait (rc $rc)" '[ "$rc" -eq 0 ] && grep -q "running anyway" "$T/e"'
# 5. slot file emptied after release (checked below); 6. a holder's child runs directly
COOK_MEDIUM_HELD=1 COOK_MEDIUM_SLOTS=1 "$HERE/cook-medium.sh" sh -c 'exit 3'; rc=$?
check "held child runs directly, status kept (got $rc)" '[ "$rc" -eq 3 ]'
# 5.
check "slot files empty after release" '[ -z "$(cat "$T"/m/medium.*.lock)" ]'
[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
