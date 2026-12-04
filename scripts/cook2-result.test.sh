#!/usr/bin/env bash
# Tests of cook_result in scripts/cook2-runner.sh (the session's last COOK_RESULT line), no Docker, no network.
#   bash scripts/cook2-result.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
eval "$(sed -n '/^cook_result() {/,/^}/p' "$HERE/cook2-runner.sh")"
fails=0
expect() { # $1 name, $2 expected result (empty: none), $3 output text
  printf '%b\n' "$3" > "$T/out"
  local got; got=$(cook_result "$T/out")
  if [ "$got" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1 (got '$got', want '$2')"; fails=$((fails + 1)); fi
}
expect "plain stopped"                      stopped 'work\nCOOK_RESULT: stopped'
expect "plain done with markup"             done    '⏺ **COOK_RESULT: done**'
expect "trailing dot and backtick"          stopped '`COOK_RESULT: stopped`.'
expect "note after an em dash (OpenCode)"   stopped 'x\nCOOK_RESULT: stopped — luồng đang chạy: S8-17 (working/alive); 1/3 lane.'
expect "note after an en dash"              done    'COOK_RESULT: done – S8 xong'
expect "note after a hyphen"                stopped 'COOK_RESULT: stopped - đang chạy S8-16'
expect "skill text with colon is rejected"  ""      '`COOK_RESULT: done`: hết task thì kết thúc'
expect "word glued after is rejected"       ""      'COOK_RESULT: stoppedx'
expect "hyphen without spaces is rejected"  ""      'COOK_RESULT: done-ish'
expect "unknown value is rejected"          ""      'COOK_RESULT: failed — x'
expect "last marker wins"                   done    'COOK_RESULT: stopped\nmore\nCOOK_RESULT: done — xong'
[ "$fails" -eq 0 ] && echo "cook2-result.test: all passed" || { echo "cook2-result.test: $fails failed"; exit 1; }
