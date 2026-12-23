#!/usr/bin/env bash
# Tests of cook_result in scripts/cook2-runner.sh (the session's last COOK_RESULT line), no Docker, no network.
#   bash scripts/cook2-result.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
eval "$(sed -n '/^cook_result() {/,/^}/p' "$HERE/cook2-runner.sh")"
declare -F cook_result >/dev/null || { echo "cook2-result.test: cook_result not found in cook2-runner.sh"; exit 1; }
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
expect "bold marker with a note"            stopped '**COOK_RESULT: stopped** — S8-17 đang chạy'
expect "list item explaining is rejected"   ""      '- `COOK_RESULT: done` - hết task'
expect "backticked marker + note rejected"  ""      '`COOK_RESULT: done` — hết task'
expect "list dash before marker rejected"   ""      '- COOK_RESULT: done - in this when finished'
expect "note with a backtick is rejected"   ""      'COOK_RESULT: done — xem `make test`'
expect "dash with nothing after rejected"   ""      'COOK_RESULT: done —'
expect "star list item is rejected"         ""      '* COOK_RESULT: done - in this when finished'
expect "⏺ prefix with a note"               stopped '⏺ COOK_RESULT: stopped — S8-17 đang chạy'
expect "note in parentheses (leader S15)"   stopped 'x\nCOOK_RESULT: stopped (luồng đang chạy: S15-13, S15-01)'
expect "bold marker, note in parentheses"   stopped '**COOK_RESULT: stopped** (không có luồng phụ đang chạy)'
expect "parenthesised note then a dot"      done    'COOK_RESULT: done (S15 xong).'
expect "parentheses with a backtick rejected" ""    'COOK_RESULT: done (xem `make test`)'
expect "stopped with a backticked note in parentheses (leader S21)" stopped 'COOK_RESULT: stopped (đang chạy: S21-01 — lane `cook2-S21-01`)'
expect "stopped, backticked note, bold marker"  stopped '**COOK_RESULT: stopped** (lane `cook2-S21-01`)'
expect "done keeps rejecting a backticked note"  ""      'COOK_RESULT: done (lane `cook2-S21-01`)'
expect "line that explains the rule is still rejected" "" '`COOK_RESULT: stopped` (xem `make test`)'
expect "unclosed parenthesis rejected"      ""      'COOK_RESULT: done (hết task'
expect "glued parenthesis rejected"         ""      'COOK_RESULT: done(x)'
expect "list item with parentheses rejected" ""     '- COOK_RESULT: done (khi xong)'
expect "stopped, backticked note after a dash (leader S32)" stopped 'COOK_RESULT: stopped — `S32-04` đang chờ cổng task; không có lane task đang chạy.'
expect "stopped, backticked note after a dash, bold marker" stopped '**COOK_RESULT: stopped** - lane `S32-02` (blocked)'
expect "done keeps rejecting a backticked note after a dash" "" 'COOK_RESULT: done — lane `S32-02`'
expect "last marker wins"                 done    'COOK_RESULT: stopped\nmore\nCOOK_RESULT: done — xong'
[ "$fails" -eq 0 ] && echo "cook2-result.test: all passed" || { echo "cook2-result.test: $fails failed"; exit 1; }
