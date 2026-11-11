#!/usr/bin/env bash
# Host-only test of scripts/cook-heavy.sh (no Docker): two heavy `sleep 3` run one after the other, the waiter
# prints the holder's line, the lock file holds `spamkt <label> <pid> <ISO time>`, a nested call does not wait for
# its own parent, and the command's exit code comes back.   bash scripts/cook-heavy.test.sh   (exit 0 = pass)
set -uo pipefail
command -v flock >/dev/null 2>&1 || { echo "SKIP: flock not installed"; exit 0; }
HEAVY="$(cd "$(dirname "$0")" && pwd)/cook-heavy.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export COOK_HEAVY_DIR="$T/lock"
unset COOK_HEAVY_HELD COOK_HEAVY_OFF
fail() { echo "FAIL: $*"; exit 1; }
job() { # $1 name: record start/end (epoch ms) around a 3 s heavy sleep
  bash "$HEAVY" "task-$1" bash -c "date +%s%3N > '$T/$1.start'; sleep 3; date +%s%3N > '$T/$1.end'" 2> "$T/$1.err"
}

job A & a=$!
sleep 0.5 # A takes the lock first
job B & b=$!
sleep 1
line=$(cat "$COOK_HEAVY_DIR/heavy.lock")
[[ "$line" =~ ^spamkt\ task-A\ [0-9]+\ [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}[+-][0-9:]{5}$ ]] || fail "lock line while A holds: '$line'"
wait "$a" || fail "A exited non-zero"; wait "$b" || fail "B exited non-zero"
as=$(cat "$T/A.start"); ae=$(cat "$T/A.end"); bs=$(cat "$T/B.start"); be=$(cat "$T/B.end")
[ "$bs" -ge "$ae" ] || fail "B started at $bs before A ended at $ae (ran in parallel)"
echo "A ran $as..$ae, B ran $bs..$be: sequential"
grep -q "^đang chờ bộ test nặng của spamkt task-A " "$T/B.err" || fail "no wait notice from B: $(cat "$T/B.err")"
echo "B stderr: $(head -n1 "$T/B.err")"
[ ! -s "$T/A.err" ] || fail "A (no wait) printed: $(cat "$T/A.err")"
[ ! -s "$COOK_HEAVY_DIR/heavy.lock" ] || fail "holder line left behind after release: $(cat "$COOK_HEAVY_DIR/heavy.lock")"

# Nested heavy command (local CI step -> make test): runs at once, no self-deadlock.
timeout 10 bash "$HEAVY" outer bash "$HEAVY" inner true || fail "nested call blocked or failed"
# Exit code of the command comes back.
bash "$HEAVY" code bash -c 'exit 7'; [ $? -eq 7 ] || fail "exit code not passed through"
# The lock is free again once the command ends.
timeout 5 flock -n "$COOK_HEAVY_DIR/heavy.lock" true || fail "lock still held after the commands ended"
echo "PASS cook-heavy"
