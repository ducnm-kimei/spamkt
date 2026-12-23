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
base=$(git rev-parse HEAD)
git switch -q -c cook2/S9-01; echo code > code.ts; git add -A; git commit -qm 'feat(S9-01a): code'; push cook2/S9-01
head=$(git rev-parse HEAD); git switch -q work
export FAKE_LOG="$R/fake.log" COOK2_BASE=dev; unset COOK2_SPRINT
gate() { : > "$FAKE_LOG"; bash scripts/workflow-stable/task-gate.sh --pre-merge S9-01 > "$R/out.txt" 2>&1; echo $?; }
unmarked() { [ ! -e .cook/ci-red/S9-01 ] && [ ! -e .cook2/done/S9-01 ] && [ ! -e .cook/task-gate-green ]; }

t_green_tests_the_branch_head_and_marks_nothing() { [ "$(FAKE_RC=0 gate)" = 0 ] && grep -q "sha=$head tier=task files=code.ts" "$FAKE_LOG" && unmarked; }
t_red_exits_1_and_marks_nothing() { [ "$(FAKE_RC=1 gate)" = 1 ] && unmarked; }
t_broken_ci_exits_2() { [ "$(FAKE_RC=2 gate)" = 2 ] && unmarked; }
t_unpushed_branch_exits_2() { : > "$FAKE_LOG"; bash scripts/workflow-stable/task-gate.sh --pre-merge S9-02 > "$R/out.txt" 2>&1; [ $? = 2 ] && [ ! -s "$FAKE_LOG" ]; }
# after the merge (owner decision 23/12/2026): the gate marks the task done WITHOUT re-running CI when origin/dev has exactly the tree
# the pre-merge gate passed; any other tree runs the CI again. mark-done.sh is stubbed (the real one opens a docs PR).
cat > scripts/workflow-stable/mark-done.sh <<'F'
#!/usr/bin/env bash
mkdir -p .cook2/done; echo "$2" > ".cook2/done/$1"; echo "marked $1" >> "$FAKE_LOG"
F
resetdev() { git -C "$R/origin.git" update-ref refs/heads/dev "$base"; }
post() { : > "$FAKE_LOG"; bash scripts/workflow-stable/task-gate.sh S9-01 > "$R/out.txt" 2>&1; echo $?; }
t_green_records_sha_and_tree() { FAKE_RC=0 gate >/dev/null; [ "$(cat .cook/premerge-green/S9-01)" = "$head $(git rev-parse "$head^{tree}")" ]; }
t_red_or_infra_clears_the_record() { FAKE_RC=0 gate >/dev/null; FAKE_RC=1 gate >/dev/null; [ ! -e .cook/premerge-green/S9-01 ] \
  && FAKE_RC=0 gate >/dev/null && FAKE_RC=2 gate >/dev/null; [ ! -e .cook/premerge-green/S9-01 ]; }
t_post_merge_same_tree_skips_ci_and_marks_done() { rm -rf .cook2/done .cook/task-gate-green .cook/ci-red; resetdev; FAKE_RC=0 gate >/dev/null; [ -s .cook/premerge-green/S9-01 ] || return 1
  git -C "$R/origin.git" update-ref refs/heads/dev "$head"   # a squash merge of exactly the tested tree
  [ "$(FAKE_RC=1 post)" = 0 ] && ! grep -q '^sha=' "$FAKE_LOG" && grep -q '^marked S9-01' "$FAKE_LOG" && [ -e .cook2/done/S9-01 ] \
    && [ ! -e .cook/premerge-green/S9-01 ]; }
t_post_merge_unrelated_pr_landed_still_skips() { rm -rf .cook2/done .cook/task-gate-green; resetdev; FAKE_RC=0 gate >/dev/null; [ -s .cook/premerge-green/S9-01 ] || return 1
  git switch -q -c later cook2/S9-01; echo more > more.ts; git add more.ts; git commit -qm 'feat(S10-01): unrelated PR'; git switch -q work
  git -C "$R/origin.git" fetch -q "$R/w" "+refs/heads/later:refs/heads/dev"
  [ "$(FAKE_RC=1 post)" = 0 ] && ! grep -q '^sha=' "$FAKE_LOG" && grep -q '^marked S9-01' "$FAKE_LOG"; }
t_post_merge_task_file_changed_runs_ci() { rm -rf .cook2/done .cook/task-gate-green; resetdev; FAKE_RC=0 gate >/dev/null; [ -s .cook/premerge-green/S9-01 ] || return 1
  git switch -q -c later2 cook2/S9-01; echo changed > code.ts; git add code.ts; git commit -qm 'feat(S10-02): touches the same file'; git switch -q work
  git -C "$R/origin.git" fetch -q "$R/w" "+refs/heads/later2:refs/heads/dev"
  [ "$(FAKE_RC=0 post)" = 0 ] && grep -q '^sha=' "$FAKE_LOG" && grep -q '^marked S9-01' "$FAKE_LOG"; }
t_post_merge_without_record_runs_ci() { rm -rf .cook2/done .cook/task-gate-green .cook/premerge-green; [ "$(FAKE_RC=0 post)" = 0 ] && grep -q '^sha=' "$FAKE_LOG"; }
t_post_merge_with_red_mark_runs_ci() { rm -rf .cook2/done .cook/task-gate-green .cook/ci-red; resetdev; FAKE_RC=0 gate >/dev/null; [ -s .cook/premerge-green/S9-01 ] || return 1
  git -C "$R/origin.git" update-ref refs/heads/dev "$head"; mkdir -p .cook/ci-red; printf '%s\nred\n' "$head" > .cook/ci-red/S9-01
  [ "$(FAKE_RC=0 post)" = 0 ] && grep -q '^sha=' "$FAKE_LOG"; }
t_post_merge_wider_file_set_runs_ci() { rm -rf .cook2/done .cook/task-gate-green .cook/ci-red
  git switch -q -c e1 cook2/S9-01; echo e > earlier.ts; git add earlier.ts; git commit -qm 'feat(S9-01z): earlier'
  git -C "$R/origin.git" fetch -q "$R/w" "+refs/heads/e1:refs/heads/dev"
  git switch -q -c e2 e1; echo c2 > code2.ts; git add code2.ts; git commit -qm 'feat(S9-01y): second'
  git -C "$R/origin.git" fetch -q "$R/w" "+refs/heads/e2:refs/heads/cook2/S9-01"; git switch -q work
  FAKE_RC=0 gate >/dev/null; [ -s .cook/premerge-green/S9-01 ] || return 1; git -C "$R/origin.git" update-ref refs/heads/dev "$(git rev-parse e2)"
  [ "$(FAKE_RC=0 post)" = 0 ] && grep -q '^sha=' "$FAKE_LOG" && grep -q 'earlier.ts' "$FAKE_LOG"; }
for t in t_green_tests_the_branch_head_and_marks_nothing t_red_exits_1_and_marks_nothing t_broken_ci_exits_2 t_unpushed_branch_exits_2 \
  t_green_records_sha_and_tree t_red_or_infra_clears_the_record t_post_merge_same_tree_skips_ci_and_marks_done \
  t_post_merge_unrelated_pr_landed_still_skips t_post_merge_task_file_changed_runs_ci t_post_merge_without_record_runs_ci \
  t_post_merge_with_red_mark_runs_ci t_post_merge_wider_file_set_runs_ci; do check "$t"; done
exit $fail
