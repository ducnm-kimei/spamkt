#!/usr/bin/env bash
# Run a phase's checks in Docker, stop at the first red stage (.claude/skills/cook2/SKILL.md §6.4).
#
#   scripts/cook2-helpers/verify.sh <task> <code>
#   COOK2_TEST_CMD="make test-api" ...   # default make test; "none" skips tests
#
# Stages: make up, make migrate, make gen, make fmt, make lint, tests. Full logs stay in <W>; only a short
# excerpt is printed and kept in <W>/verify-<code>.txt, ready to hand to Codex.
# Last line: VERIFY: pass | VERIFY: fail <stage>. Exit: 0 pass, 1 red, 2 the stack did not start.
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
cook2_mark_running
TASK=${1:?usage: verify.sh <task> <code>}
CODE=${2:?code required}
W=$(cook2_dir "$TASK")
OUT="$W/verify-$CODE.txt"
TEST_CMD=${COOK2_TEST_CMD:-make test}

strip() { perl -pe 's/\e\[[0-9;?]*[a-zA-Z]//g'; }
red() { # $1 stage, $2 log, $3 exit code
  { echo "stage: $1 (full log $2)"
    strip < "$2" | grep -E -A6 'FAIL|ERROR|error TS|  error  |✖|not ok|Error:|\*\*\*' | cut -c1-300 | head -c 6000
  } > "$OUT"
  [ "$(wc -l < "$OUT")" -gt 1 ] || { strip < "$2" | tail -40 | cut -c1-300 >> "$OUT"; }
  head -30 "$OUT"
  echo "VERIFY: fail $1"
  exit "$3"
}

GEN="$W/gen-$CODE.log"
: > "$GEN"
make up >> "$GEN" 2>&1 || red up "$GEN" 2
make migrate >> "$GEN" 2>&1 || red migrate "$GEN" 1
make gen >> "$GEN" 2>&1 || red gen "$GEN" 1
make fmt > "$W/fmt-$CODE.log" 2>&1 || red fmt "$W/fmt-$CODE.log" 1
make lint > "$W/lint-$CODE.log" 2>&1 || red lint "$W/lint-$CODE.log" 1
echo "lint: ok"
if [ "$TEST_CMD" != none ]; then
  $TEST_CMD > "$W/test-$CODE.log" 2>&1 || red test "$W/test-$CODE.log" 1
  strip < "$W/test-$CODE.log" | grep -E 'Test Files|^ *Tests ' | tail -4
fi
rm -f "$OUT"
echo "VERIFY: pass"
