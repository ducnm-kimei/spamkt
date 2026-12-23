#!/usr/bin/env bash
# task-gate.sh --pre-merge with a FAKE cook-local-ci.sh in a throwaway repo (no Docker, no network): it tests the task branch
# head with that branch's files and marks nothing, green or red.
#   bash scripts/workflow-stable/task-gate-premerge.test.sh   (exit 0 = pass)
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/tgp.XXXXXX"); trap 'rm -rf "$R"' EXIT
R=$(cd "$R" && pwd -P); fail=0
check() { if "$1"; then echo "ok      $1"; else echo "FAIL    $1"; cat "$R/out.txt"; fail=1; fi; }
git init -q -b dev --bare "$R/origin.git"
git clone -q "$R/origin.git" "$R/w" 2>/dev/null; cd "$R/w" || exit 1
git config user.email t@t; git config user.name t; git switch -q -c work
mkdir -p scripts/workflow-stable .cook
cp "$SRC"/scripts/cook2-lib.sh "$SRC"/scripts/cook-medium.sh scripts/ 2>/dev/null
cp "$SRC"/scripts/workflow-stable/* scripts/workflow-stable/ 2>/dev/null
cat > scripts/cook-local-ci.sh <<'F'
#!/usr/bin/env bash
printf 'sha=%s tier=%s files=%s\n' "$1" "$COOK_CI_TIER" "$(echo $COOK_CI_FILES)" >> "$FAKE_LOG"
echo " Test Files  1 passed"; exit "${FAKE_RC:-0}"
F
push() { git -C "$R/origin.git" fetch -q "$R/w" "+HEAD:refs/heads/$1"; }
echo base > f; echo '.cook/
.cook2/' > .gitignore; git add -A; git commit -qm base; push dev
git switch -q -c cook2/S9-01; echo code > code.ts; git add -A; git commit -qm 'feat(S9-01a): code'; push cook2/S9-01
head=$(git rev-parse HEAD); git switch -q work
export FAKE_LOG="$R/fake.log" COOK2_BASE=dev; unset COOK2_SPRINT
gate() { : > "$FAKE_LOG"; bash scripts/workflow-stable/task-gate.sh --pre-merge S9-01 > "$R/out.txt" 2>&1; echo $?; }
unmarked() { [ ! -e .cook/ci-red/S9-01 ] && [ ! -e .cook2/done/S9-01 ] && [ ! -e .cook/task-gate-green ]; }

t_green_tests_the_branch_head_and_marks_nothing() { [ "$(FAKE_RC=0 gate)" = 0 ] && grep -q "sha=$head tier=task files=code.ts" "$FAKE_LOG" && unmarked; }
t_red_exits_1_and_marks_nothing() { [ "$(FAKE_RC=1 gate)" = 1 ] && unmarked; }
t_broken_ci_exits_2() { [ "$(FAKE_RC=2 gate)" = 2 ] && unmarked; }
t_unpushed_branch_exits_2() { : > "$FAKE_LOG"; bash scripts/workflow-stable/task-gate.sh --pre-merge S9-02 > "$R/out.txt" 2>&1; [ $? = 2 ] && [ ! -s "$FAKE_LOG" ]; }
post() { : > "$FAKE_LOG"; bash scripts/workflow-stable/task-gate.sh S9-01 > "$R/out.txt" 2>&1; echo $?; }
# squash-merge the branch onto dev, as finish.sh does (task id in the title)
merge_task() { git switch -q -c m dev 2>/dev/null || git switch -q m; git -C "$R/w" fetch -q origin; git merge -q --squash origin/cook2/S9-01 2>/dev/null; git commit -qm 'feat(S9-01): code (#1)'; push dev; git switch -q work; }
t_post_merge_skips_when_pre_merge_green_on_same_files() {
  FAKE_RC=0 gate >/dev/null; git switch -q -c other dev; echo x > other.ts; git add -A; git commit -qm 'feat(S10-01): other (#2)'; push dev; git switch -q work
  merge_task; [ "$(FAKE_RC=1 post)" = 0 ] && [ ! -s "$FAKE_LOG" ] && grep -q "not rerun" "$R/out.txt"; }
t_post_merge_runs_without_pre_merge_record() { rm -f .cook/task-gate-pre/S9-01; [ "$(FAKE_RC=0 post)" = 0 ] && grep -q "tier=task" "$FAKE_LOG"; }
t_red_pre_merge_drops_old_green_record() { FAKE_RC=0 gate >/dev/null; [ -s .cook/task-gate-pre/S9-01 ]; FAKE_RC=1 gate >/dev/null; [ ! -e .cook/task-gate-pre/S9-01 ]; }
t_post_merge_runs_when_content_differs() { FAKE_RC=0 gate >/dev/null; printf 'g\n%s\n' code.ts | sed '1s/.*/'"$(git rev-parse HEAD~1)"'/' > .cook/task-gate-pre/S9-01
  [ "$(FAKE_RC=0 post)" = 0 ] && grep -q "tier=task" "$FAKE_LOG"; }
for t in t_green_tests_the_branch_head_and_marks_nothing t_red_exits_1_and_marks_nothing t_broken_ci_exits_2 t_unpushed_branch_exits_2 t_post_merge_skips_when_pre_merge_green_on_same_files t_post_merge_runs_without_pre_merge_record t_red_pre_merge_drops_old_green_record t_post_merge_runs_when_content_differs; do check "$t"; done
exit $fail
