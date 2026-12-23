#!/usr/bin/env bash
# End-to-end test of sprint-gate.sh's resume ledger with a FAKE cook-local-ci.sh in a throwaway repo (no Docker, no network).
# common.sh pins the integration branch to dev, so the throwaway origin gets a `dev` branch (filled by a fetch from the work
# repo, never a push).
#   bash scripts/workflow-stable/sprint-gate-ledger.test.sh   (exit 0 = pass)
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/sgl.XXXXXX"); trap 'rm -rf "$R"' EXIT
R=$(cd "$R" && pwd -P); fail=0
check() { if "$1"; then echo "ok      $1"; else echo "FAIL    $1"; fail=1; fi; }
git init -q -b dev --bare "$R/origin.git"
git clone -q "$R/origin.git" "$R/w" 2>/dev/null; cd "$R/w" || exit 1
git config user.email t@t; git config user.name t; git switch -q -c work
mkdir -p scripts/workflow-stable .cook
cp "$SRC"/scripts/cook2-lib.sh scripts/; cp "$SRC"/scripts/workflow-stable/* scripts/workflow-stable/ 2>/dev/null
# FAKE CI: a step is red when listed in $FAKE_RED; records greens in UNITS_OUT and carries UNITS_FILE like the real one
cat > scripts/cook-local-ci.sh <<'F'
#!/usr/bin/env bash
SHA=$1; echo "ran-on $SHA" >> "$FAKE_LOG"; mkdir -p .cook/local-ci; exec > >(tee ".cook/local-ci/$SHA${COOK_CI_LOGTAG:+-$COOK_CI_LOGTAG}.log")
carry=" "; [ -r "${COOK_CI_UNITS_FILE:-}" ] && carry=" $(awk '{print $1}' "$COOK_CI_UNITS_FILE" | tr '\n' ' ') "
cd "$FAKE_LOG.d" || exit 2   # like the real one: it leaves the caller's directory before touching the ledger
for v in COOK_CI_UNITS_FILE COOK_CI_UNITS_OUT; do [[ ${!v} = /* ]] || { echo "relative $v"; exit 1; }; done
: > "$COOK_CI_UNITS_OUT"
for s in test-shard-1 test-shard-2 test-shard-3 test-tail build-images; do
  if [[ "$carry" == *" $s "* ]]; then grep "^$s " "$COOK_CI_UNITS_FILE" >> "$COOK_CI_UNITS_OUT"; echo "make $s: 0"; continue; fi
  echo "RAN $s" >> "$FAKE_LOG"
  if [[ " $FAKE_RED " == *" $s "* ]]; then echo " Test Files  1 failed"; echo "make $s: 1"; exit 1; fi
  echo "$s $SHA" >> "$COOK_CI_UNITS_OUT"; echo "make $s: 0"
done
exit 0
F
publish() { git -C "$R/origin.git" fetch -q "$R/w" "+HEAD:refs/heads/dev"; }
echo base > f; git add -A; git commit -qm base; publish
mkdir -p "$R/fake.log.d"; export FAKE_LOG="$R/fake.log" COOK2_BASE=dev COOK2_SPRINT=S9
gate() { : > "$FAKE_LOG"; bash scripts/workflow-stable/sprint-gate.sh S9 > "$R/out.txt" 2>&1; echo $?; }
ran() { grep '^RAN' "$FAKE_LOG" | awk '{print $2}' | tr '\n' ' '; }
commit() { echo "$1" > "${2:-f}"; git add -A; git commit -qm "$1"; publish; }
ALL="test-shard-1 test-shard-2 test-shard-3 test-tail build-images "

t_red_at_shard2() { export FAKE_RED="test-shard-2"; [ "$(gate)" = 1 ] && [ "$(ran)" = "test-shard-1 test-shard-2 " ] && [ -s .cook/sprint-gate-units-S9 ]; }
t_resume_from_shard2() { commit fix1; export FAKE_RED=""; [ "$(gate)" = 0 ] && [ "$(ran)" = "test-shard-2 test-shard-3 test-tail build-images " ] \
  && grep -q '"test-shard-1"' .cook2/S9/sprint-gate.json && [ ! -e .cook/sprint-gate-units-S9 ]; }
t_red_then_other_red() { commit f2; export FAKE_RED="build-images"; gate >/dev/null; commit fix2; export FAKE_RED=""
  [ "$(gate)" = 0 ] && [ "$(ran)" = "build-images " ]; }
t_shared_change_reruns_all() { commit f3; export FAKE_RED="test-tail"; gate >/dev/null; echo '{}' > package.json; commit pkg package.json; export FAKE_RED=""
  [ "$(gate)" = 0 ] && [ "$(ran)" = "$ALL" ]; }
t_fresh_flag() { commit f4; export FAKE_RED="build-images"; gate >/dev/null; commit fix4; export FAKE_RED=""
  [ "$(COOK2_GATE_FRESH=1 gate)" = 0 ] && [ "$(ran)" = "$ALL" ]; }
t_new_test_file_reruns_shards() { commit f5; export FAKE_RED="test-shard-3"; gate >/dev/null; commit added new.test.ts; export FAKE_RED=""
  [ "$(gate)" = 0 ] && [ "$(ran)" = "$ALL" ]; }
t_nested_vitest_config_is_shared() { commit f6; export FAKE_RED="test-tail"; gate >/dev/null; mkdir -p apps/web; commit cfg apps/web/vitest.config.ts; export FAKE_RED=""
  [ "$(gate)" = 0 ] && [ "$(ran)" = "$ALL" ]; }
t_killed_gate_keeps_greens() { commit f7; echo "test-shard-1 $(git rev-parse HEAD)" > .cook2/S9/sprint-gate-units.out; rm -f .cook/sprint-gate-units-S9
  commit fix7; export FAKE_RED=""; [ "$(gate)" = 0 ] && [ "$(ran)" = "test-shard-2 test-shard-3 test-tail build-images " ] && [ ! -e .cook2/S9/sprint-gate-units.out ]; }
t_fresh_red_drops_old_ledger() { commit f8; export FAKE_RED="build-images"; gate >/dev/null; export FAKE_RED="test-shard-1"; COOK2_GATE_FRESH=1 gate >/dev/null
  commit fix8; export FAKE_RED=""; [ "$(gate)" = 0 ] && [ "$(ran)" = "$ALL" ]; }
t_copied_greens_are_consumed() { commit f9; export FAKE_RED="test-shard-2"; gate >/dev/null; [ ! -e .cook2/S9/sprint-gate-units.out ]; local rc=$?; export FAKE_RED=""; gate >/dev/null; return $rc; }
t_new_sql_test_reruns_tail() { commit f10; export FAKE_RED="build-images"; gate >/dev/null; commit sql new.test.sql; export FAKE_RED=""
  [ "$(gate)" = 0 ] && [ "$(ran)" = "test-tail build-images " ]; }
t_red_of_another_sprint_does_not_block() { commit f11; export FAKE_RED="test-shard-2"; gate >/dev/null; export FAKE_RED=""
  : > "$FAKE_LOG"; COOK2_SPRINT=S10 bash scripts/workflow-stable/sprint-gate.sh S10 > "$R/out.txt" 2>&1; local rc=$?
  [ $rc = 0 ] && [ -f .cook/sprint-red-S9 ] && [ ! -e .cook/sprint-red-S10 ] && [ -f .cook/sprint-gate-green-S10 ]; }
for f in t_red_of_another_sprint_does_not_block t_fresh_red_drops_old_ledger t_copied_greens_are_consumed t_new_sql_test_reruns_tail t_new_test_file_reruns_shards t_nested_vitest_config_is_shared t_killed_gate_keeps_greens t_red_at_shard2 t_resume_from_shard2 t_red_then_other_red t_shared_change_reruns_all t_fresh_flag; do check $f; done
[ $fail = 0 ] || { echo "--- last gate output"; tail -15 "$R/out.txt"; }
exit $fail
