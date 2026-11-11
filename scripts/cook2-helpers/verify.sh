#!/usr/bin/env bash
# Run a phase's checks in Docker, stop at the first red stage (.claude/skills/cook2/SKILL.md §6.4).
#
#   scripts/cook2-helpers/verify.sh <task> <code>
#   COOK2_TEST_CMD="make test-api" ...   # default make test; "none" skips tests
#
#   COOK2_SMOKE=auto|always|never      # make smoke-zalo; auto: when the phase touches a Zalo seam (below)
#
# Stages: make up, make migrate, make gen, make fmt, make lint, tests (under the machine-wide heavy lock), then make smoke-zalo (S2-21d) when
# the diff from origin/<base> (committed, uncommitted or new files) touches a Zalo seam (the list:
# `scripts/smoke-zalo.sh --seams`): seams each side otherwise tests only with fakes. Full logs stay in <W>; only a short
# excerpt is printed and kept in <W>/verify-<code>.txt, ready to hand to Codex. A catalog gate failure in
# make migrate rebuilds this project's database once before it counts as red.
# Last line: VERIFY: pass | VERIFY: fail <stage>. Exit: 0 pass, 1 red, 2 the stack did not start.
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
# shellcheck source=../cook-heavy.sh
. "$(dirname "$0")/../cook-heavy.sh"
cook2_mark_running
TASK=${1:?usage: verify.sh <task> <code>}
CODE=${2:?code required}
W=$(cook2_dir "$TASK")
OUT="$W/verify-$CODE.txt"
TEST_CMD=${COOK2_TEST_CMD:-make test}
SMOKE=${COOK2_SMOKE:-auto}
ZALO_SEAMS=$(sh scripts/smoke-zalo.sh --seams) # the path list lives in smoke-zalo.sh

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
if ! make migrate >> "$GEN" 2>&1; then
  # A migration edited before its PR merged leaves this stack's database out of step with the catalog
  # contract. That is not a code bug: rebuild the database once (never the owner's stack, see common.sh).
  grep -q 'catalog-gate:' "$GEN" || red migrate "$GEN" 1
  echo "catalog gate red: rebuilding database of $COMPOSE_PROJECT_NAME once"
  docker compose down -v --remove-orphans >> "$GEN" 2>&1
  make up >> "$GEN" 2>&1 || red up "$GEN" 2
  make migrate >> "$GEN" 2>&1 || red migrate "$GEN" 1
fi
make gen >> "$GEN" 2>&1 || red gen "$GEN" 1
make fmt > "$W/fmt-$CODE.log" 2>&1 || red fmt "$W/fmt-$CODE.log" 1
make lint > "$W/lint-$CODE.log" 2>&1 || red lint "$W/lint-$CODE.log" 1
echo "lint: ok"
if [ "$TEST_CMD" != none ]; then
  # Any test command (the whole make test or a subset) waits for the machine-wide heavy lock shared with
  # workshopman-crm (scripts/cook-heavy.sh); the wait notice goes to stderr, not into the test log.
  run_tests() { $TEST_CMD > "$W/test-$CODE.log" 2>&1; }
  cook_heavy "$TASK/$CODE" run_tests || red test "$W/test-$CODE.log" 1
  strip < "$W/test-$CODE.log" | grep -E 'Test Files|^ *Tests ' | tail -4
fi
if [ "$SMOKE" = auto ]; then
  base=$(git merge-base "origin/$COOK2_BASE" HEAD 2>/dev/null) || base=""
  if [ -z "$base" ]; then SMOKE=always # unknown diff: run it rather than skip it
  else
    # Listed first, then matched: grep -q closing the pipe early would SIGPIPE git under pipefail.
    changed=$(git diff --name-only "$base"; git ls-files --others --exclude-standard)
    if printf '%s\n' "$changed" | grep -E "$ZALO_SEAMS" > /dev/null; then SMOKE=always; fi
  fi
fi
if [ "$SMOKE" = always ]; then
  make smoke-zalo > "$W/smoke-$CODE.log" 2>&1 || red smoke-zalo "$W/smoke-$CODE.log" 1
  echo "smoke-zalo: ok"
fi
rm -f "$OUT"
echo "VERIFY: pass"
