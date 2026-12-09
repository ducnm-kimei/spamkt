#!/usr/bin/env bash
# Self-test of scripts/cook-medium.sh. No Docker, ~12 s.   bash scripts/cook-medium.test.sh
set -uo pipefail
# make lint runs this inside a medium slot (cook-local-ci.sh): never inherit that holder or a given-up load guard.
unset COOK_MEDIUM_HELD COOK_MEDIUM_LOAD_GAVE_UP
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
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
# 5. slot file emptied after release
check "slot files empty after release" '[ -z "$(cat "$T"/m/medium.*.lock)" ]'
# 6. cook_medium_all waits for a running single-slot job, then holds every slot: a single job started meanwhile waits for it
. "$HERE/cook-medium.sh"
: > "$T/order"
( cook_medium sh -c "sleep 3; echo single1 >> $T/order" ) &
sleep 0.5
( cook_medium_all sh -c "echo all-start >> $T/order; sleep 3; echo all-end >> $T/order" ) &
sleep 1
( cook_medium sh -c "echo single2 >> $T/order" ) 2>/dev/null &
wait
check "all-holder drains, then runs alone ($(tr '\n' ' ' < "$T/order"))" '[ "$(tr "\n" " " < "$T/order")" = "single1 all-start all-end single2 " ]'
# 7. exit status and nesting under cook_medium_all
cook_medium_all sh -c 'exit 5'; rc=$?
check "all-holder keeps exit status 5 (got $rc)" '[ "$rc" -eq 5 ]'
COOK_MEDIUM_SLOTS=2 cook_medium_all "$HERE/cook-medium.sh" true; rc=$?
check "single call nested in all-holder runs directly (got $rc)" '[ "$rc" -eq 0 ]'
# 8. an extra slot file (an older default of 3) is held by the all-holder too
: > "$COOK_MEDIUM_DIR/medium.3.lock"; : > "$T/order3"
( cook_medium_all sh -c "echo all-start >> $T/order3; sleep 4; echo all-end >> $T/order3" ) &
for _ in $(seq 50); do grep -q all-start "$T/order3" && break; sleep 0.1; done   # the all-holder runs (it holds every slot)
( COOK_MEDIUM_SLOTS=3 COOK_MEDIUM_HELD= bash -c '
    exec 9<>"$COOK_MEDIUM_DIR/medium.3.lock"; flock -n 9 && echo old-slot3 >> "$0" || echo old-slot3-blocked >> "$0"' "$T/order3" ) &
wait
check "slot 3 of an older caller is held during the all-holder ($(tr '\n' ' ' < "$T/order3"))" 'grep -q old-slot3-blocked "$T/order3"'
# 9. a failing slot open releases all.lock and the slots taken so far
mkdir -p "$T/ro/medium.2.lock"   # a directory where slot 2's file should be: its open fails after all.lock and slot 1 are taken
COOK_MEDIUM_DIR="$T/ro" cook_medium_all true 2>/dev/null; rc=$?
COOK_MEDIUM_DIR="$T/ro" COOK_MEDIUM_SLOTS=1 timeout 5 "$HERE/cook-medium.sh" true; rc2=$?
check "failed all-holder returns 2 and frees its locks (rc $rc, next single rc $rc2)" '[ "$rc" -eq 2 ] && [ "$rc2" -eq 0 ]'
[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
