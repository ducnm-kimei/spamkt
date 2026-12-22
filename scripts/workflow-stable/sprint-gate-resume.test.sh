#!/usr/bin/env bash
# Tests of the sprint gate resume ledger and shards (COOK_CI_PLAN dry run + the carry helpers of cook-local-ci.sh); no Docker.
#   bash scripts/workflow-stable/sprint-gate-resume.test.sh   (exit 0 = pass)
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd); CI="$SRC/scripts/cook-local-ci.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/sgr.XXXXXX"); trap 'rm -rf "$T"' EXIT
fail=0; check() { if "$1"; then echo "ok      $1"; else echo "FAIL    $1"; fail=1; fi; }
SHA=$(git -C "$SRC" rev-parse HEAD)
plan() { (cd "$SRC" && env "$@" COOK_CI_PLAN=1 COOK_CI_TIER=sprint bash "$CI" "$SHA" 2>&1 | tail -1); }
t_default_three_shards() { plan | grep -q 'migrate  test-shard-1 test-shard-2 test-shard-3 test-tail web-check build-images smoke-zalo e2e-zalo e2e-khach'; }
t_shards_four() { plan COOK_CI_SHARDS=4 | grep -q 'test-shard-4 test-tail'; }
t_shards_off() { plan COOK_CI_SHARDS=0 | grep -q 'migrate test web-check'; }
t_two_lane_keeps_test() { plan COOK_CI_PARALLEL=1 | grep -q 'migrate test web-check'; }
# the carry helpers, extracted from the script
eval "$(sed -n '/^CARRYABLE=/p;/^carried_sha()/p' "$CI")"
eval "$(sed -n '/^units_record()/,/^}/p' "$CI")"
S1=1111111111111111111111111111111111111111; S2=2222222222222222222222222222222222222222
t_carried_sha() { CARRY=" test-shard-1=$S1 build-images=$S2"; [ "$(carried_sha build-images)" = "$S2" ] && ! carried_sha test-shard-2; }
t_units_record() {
  COOK_CI_UNITS_OUT="$T/out"; : > "$COOK_CI_UNITS_OUT"
  units_record test-shard-1 "$S1"; units_record lint "$S1"; units_record test-shard-1 "$S2"; units_record e2e-zalo "$S1"
  [ "$(sort "$COOK_CI_UNITS_OUT" | tr '\n' ',')" = "e2e-zalo $S1,test-shard-1 $S2," ]   # lint never recorded, shard-1 replaced
}
# cook-local-ci.sh cd's into its own checkout, so the ledger paths the gate hands it must be absolute.
t_gate_ledger_paths_absolute() (
  main=$T W=.cook2/S1 T=S1
  eval "$(grep '^units=' "$SRC/scripts/workflow-stable/sprint-gate.sh")"
  [[ "$units_out" = /* && "$units_carry" = /* ]]
)
# An older sprint-gate.sh (a leader worktree behind dev) still passes relative paths to the CI script from origin/dev.
t_ci_absolutizes_ledger_paths() (
  cd "$T" && export COOK_CI_UNITS_FILE=a/in COOK_CI_UNITS_OUT=a/out
  eval "$(grep '^for v in COOK_CI_UNITS' "$CI")"
  [[ "$COOK_CI_UNITS_FILE" = "$T/a/in" && "$COOK_CI_UNITS_OUT" = "$T/a/out" ]]
)
for f in t_default_three_shards t_shards_four t_shards_off t_two_lane_keeps_test t_carried_sha t_units_record t_gate_ledger_paths_absolute t_ci_absolutizes_ledger_paths; do check $f; done
exit $fail
