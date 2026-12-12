#!/usr/bin/env bash
# Tests of scripts/wfcoc/phase-wfcoc.sh --plan (the model it will give the code implementer), no Docker, no real model:
#   bash scripts/wfcoc/test_phase_wfcoc.sh   (exit 0 = pass)
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
WRAP="$SRC/scripts/wfcoc/phase-wfcoc.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/wfcoc-phase.XXXXXX")
trap 'rm -rf "$T"' EXIT
fail=0
check() { if "$1"; then printf 'ok      %s\n' "$1"; else printf 'FAIL    %s\n' "$1"; fail=1; fi; }

cd "$T" || exit 1
mkdir -p .cook2/S9/S9-01
printf '{"complexity": "medium"}\n' > .cook2/S9/state.json
printf 'edit apps/web/src/chat/Messages.tsx\n' > .cook2/S9/S9-01/prompt-S9-01a.md
printf 'edit apps/api/src/tenant/repository.ts\n' > .cook2/S9/S9-01/prompt-S9-01b.md
plan() { COOK2_SPRINT=S9 bash "$WRAP" "$@" --plan 2>&1; }

t_ui_medium_deepseek() {
  plan S9-01 S9-01a b | grep -qx 'opencode-go opencode deepseek-v4.1-flash' || return 1
  plan S9-01 S9-01a b | grep -qx 'claude claude sonnet' || return 1
}
t_logic_high_sonnet() {
  printf '{"complexity": "high"}\n' > .cook2/S9/state.json
  local a b
  a=$(plan S9-01 S9-01b b); local rc=$?
  printf '{"complexity": "medium"}\n' > .cook2/S9/state.json
  [ $rc -eq 0 ] || return 1
  printf '%s\n' "$a" | grep -qx 'claude claude sonnet' || return 1
  printf '%s\n' "$a" | grep -qx 'opencode-go opencode glm-5.3'
}
t_second_fix_round_opus() {
  echo 2 > .cook2/S9/S9-01/fix-rounds-S9-01a
  local a; a=$(plan S9-01 S9-01a b)
  rm -f .cook2/S9/S9-01/fix-rounds-S9-01a
  [ "$a" = "claude claude opus" ]
}
t_override_complexity() {
  WFC_COMPLEXITY=high plan S9-01 S9-01a b | grep -qx 'claude claude sonnet'
}
t_r3_alone_keeps_policy() {
  WFC_RISK=R3 plan S9-01 S9-01a b | grep -qx 'opencode-go opencode deepseek-v4.1-flash'
}
base() { COOK2_SPRINT=S9 bash "$WRAP" "$@" --print-base 2>&1; }
t_base_dev_normalized() { [ "$(base S9-01 S9-01a b dev)" = "origin/dev" ]; }
t_base_main_normalized() { [ "$(base S9-01 S9-01a b main)" = "origin/main" ]; }
t_base_empty_is_origin_dev() { [ "$(base S9-01 S9-01a b)" = "origin/dev" ]; }
t_base_pr_branch_kept() { [ "$(base S9-01 S9-01a b origin/cook2/S15-15e-contact-sweep)" = "origin/cook2/S15-15e-contact-sweep" ]; }

check t_ui_medium_deepseek
check t_logic_high_sonnet
check t_second_fix_round_opus
check t_override_complexity
check t_r3_alone_keeps_policy
check t_base_dev_normalized
check t_base_main_normalized
check t_base_empty_is_origin_dev
check t_base_pr_branch_kept

[ "$fail" = 0 ] && echo "PASS" || { echo "FAIL"; exit 1; }
