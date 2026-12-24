#!/usr/bin/env bash
# Task gate, LIGHT (24/11/2026, same model as workshopman-crm): gen-check, lint, migrate (the catalog gate: RLS ENABLE/FORCE
# and grants per role, the structural tenant guard), the Vitest FILES the task's OWN commits added or changed (not their directories) plus the root
# boundary scans, and web-check, on the current head of origin/$COOK2_BASE, once per task after its last PR merged. No
# test-sql and no isolation/RBAC suites here: the heavy suite (make test: Vitest in full, test-sql, test-migrate-gate),
# build-images and the E2E smoke run once per sprint (sprint-gate.sh). The PR gate runs no local CI and, since 10/12/2026, no Docker check at all: a phase is reviewed and merged (agent-workflow.md
# "Lớp 3").
#   scripts/workflow-stable/task-gate.sh <task>             # run the gate, e.g. S3-07
#   scripts/workflow-stable/task-gate.sh --pre-merge <task> [branch]   # the same light CI on the task branch
#     (default cook2/<task>, one PR per task) BEFORE its PR merges: red = one more commit on that branch, never a second PR.
#     Files = the branch's diff against origin/$COOK2_BASE. Marks nothing (no red mark, no done). A green run records the tested
#     sha and its tree (<main>/.cook/premerge-green/<task>): the run after the merge then skips CI when origin/$COOK2_BASE
#     has exactly that tree (nothing else landed in between), the task has no red mark and every file of the task's commits was in
#     the pre-merge set: then it only marks the task done; anything else runs the CI again.
#     Exit 0 green, 1 red, 2 did not run.
#   scripts/workflow-stable/task-gate.sh --status [<task>…] # list red tasks (all, or only the given ones); exit 1 if any
# Soft freeze: a red gate does NOT stop merges. It marks the task red (<main checkout>/.cook/ci-red/<task>, first line =
# the failing sha), so the task cannot be marked done and no task depending on it may start. The agent opens a FIX PR
# (skill systematic-debugging, at most 2 fix rounds) through the normal PR gate, then runs the gate again. Only the
# sprint gate works the same way since 07/12/2026 (.cook/sprint-red: the sprint stays open, dev is not frozen).
# Green: clears this task's red mark when the green head contains its failing sha, records <task dir>/task-gate.json and marks the
#        task done (mark-done.sh: done mark + auto-merged docs PR for the table row), exit 0.
# Red (CI exit 1, a real failure): marks the task red, exit 1.
# Infra (CI exit other than 0/1, or a red test step whose Vitest never printed its summary, or every failure a timeout):
#        the gate did not run; not marked, exit 2, run it again.
# Exit 3: green, but the red mark stays (its failing sha is unknown here): check by hand.
# Exit 75: a task gate of the same task is already running (this machine, any worktree): nothing was run; wait for that pid
#        and read its output (.cook2/<target>/task-gate.out or the caller's own redirect), never start a second one.
# cook-local-ci.sh comes from origin/$COOK2_BASE, never from this checkout. One run at a time (the CI lock); its test step
# takes no machine-wide heavy lock (owner decision 11/12/2026: only the sprint gate does); it waits in the machine-wide
# medium queue (scripts/cook-medium.sh: two slots shared with workshopman-crm, waits while load1 is high).
set -uo pipefail
# The gate never runs Compose itself (local CI uses its own project spa-localci), so the owner may run it from
# the main checkout too.
export COOK2_ALLOW_MAIN_STACK=1
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
main=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
RED="$main/.cook/ci-red"
if [ "${1:-}" = "--status" ]; then
  shift; n=0
  if [ $# -eq 0 ]; then set -- $(ls "$RED" 2>/dev/null); fi
  for t in "$@"; do
    [ -f "$RED/$t" ] && { echo "RED $t: $(sed -n 2p "$RED/$t")"; n=$((n + 1)); }
  done
  [ $n -eq 0 ] && echo "no red task"
  [ $n -eq 0 ]; exit $?
fi
PRE=0; if [ "${1:-}" = "--pre-merge" ]; then PRE=1; shift; fi
T=${1:?usage: task-gate.sh [--pre-merge] <task> [branch] | --status [<task>…]}
BRANCH=${2:-cook2/$T}
[[ "$T" =~ ^S[0-9]+-[0-9A-Za-z]+$ ]] || { echo "task-gate: task must look like S3-07, got '$T'" >&2; exit 2; }
cook2_trial_forbid "task-gate.sh (it marks the task done on dev; a trial uses trial-gate.sh)" "$T"
if [ -n "$COOK2_SPRINT" ]; then W=$(cook2_dir "$T"); else W=.cook2/${T%%-*}/$T; fi
mkdir -p "$W" "$main/.cook"
# ONE RUN PER TASK GATE AT A TIME, machine-wide (owner rule 11/12/2026; S15-03 ran two task gates on the same sha at once,
# 12:53 and 13:19, both writing one output file): a second call exits 75 at once, before any work; the caller waits for the
# running one (pid printed) and reads its result.
cook2_single "task-gate-$T" "task gate $T, log $(pwd)/$W/task-gate.log" "$main/.cook2/gate-locks"
git fetch -q origin "$COOK2_BASE" || { echo "task-gate: git fetch failed"; exit 2; }
sha=$(git rev-parse "origin/$COOK2_BASE")
GATES=$(mktemp -d); COOK2_EXIT_FILES+=("$GATES"); trap cook2_on_exit EXIT
git show "origin/$COOK2_BASE:scripts/cook-local-ci.sh" > "$GATES/cook-local-ci.sh" || { echo "task-gate: cannot read cook-local-ci.sh"; exit 2; }
if [ "$PRE" = 1 ]; then
  git fetch -q origin "$BRANCH" || { echo "task-gate: cannot fetch $BRANCH (push it first)"; exit 2; }
  sha=$(git rev-parse FETCH_HEAD)
  git merge-base --is-ancestor "origin/$COOK2_BASE" "$sha" || echo "task-gate: note: $BRANCH is behind origin/$COOK2_BASE; the gate after the merge still covers the combination"
fi
record() { printf '{"task":"%s","sha":"%s","ok":%s,%s"at":"%s"}\n' "$1" "$sha" "$2" "${3:+\"skipped\":\"$3\",}" "$(date -u +%FT%TZ)" > "$4"; }

# Files the task changed: its squash commits on the base branch carry the task id in the title, with or without a phase
# letter ("feat(S6-03b): ...", "fix(api): ... (S5-16f)", "S6-03: ..."). S6-03 never matches S6-030 or S6-031.
re="(^|[^0-9A-Za-z-])${T}[a-z]?([^0-9A-Za-z]|$)"
if [ "$PRE" = 1 ]; then
  FILES=$(git diff --name-only --no-renames "origin/$COOK2_BASE...$sha" | sort -u)
  [ -n "$FILES" ] || { echo "task-gate: $BRANCH has no change against origin/$COOK2_BASE"; exit 2; }
else
  FILES=$(for c in $(git log "origin/$COOK2_BASE" --format=%H -E --grep="$re" -n 200); do
    git show --name-only --format= "$c"
  done | sort -u | sed '/^$/d')
fi
# Docs and process only: nothing to test. A task with no commit found (yet) runs on the diff since the last green gate.
PROCESS_ONLY='^(docs/|\.claude/|\.github/|scripts/(cook[^/]*|workflow-stable/.*|merge-pr\.sh|release-digest\.sh)$)|\.md$'
if [ -n "$FILES" ] && ! grep -qvE "$PROCESS_ONLY" <<< "$FILES" && [ ! -f "$RED/$T" ]; then
  [ "$PRE" = 0 ] || { echo "OK pre-merge task gate $T ${sha:0:7} (docs/process only: no CI)"; exit 0; }
  record "$T" true "docs/process only" "$W/task-gate.json"
  bash "$COOK2_HELPERS/mark-done.sh" "$T" "$sha" 2>&1 | tail -3 || echo "task-gate: mark-done failed (done mark kept); mark the row by hand"
  echo "OK task gate $T ${sha:0:7} (the task changed docs/process only: no CI)"; exit 0
fi
last=$(cat "$main/.cook/task-gate-green" 2>/dev/null)
PREM="$main/.cook/premerge-green/$T"
[ "$PRE" = 0 ] || rm -f "$PREM" "$PREM.files"   # a new pre-merge run invalidates an older green until it is green itself
SKIP=0
# Skip only when (1) the task has no red mark (a red task must see its failing tests run again), (2) the tree is exactly the tested
# one, and (3) every file the post-merge run would test (all of the task's commits on the base) was already in the pre-merge set
# (the pre-merge set is only the branch's diff, so an earlier PR of the same task can add test files it never ran).
if [ "$PRE" = 0 ] && [ -s "$PREM" ] && [ -s "$PREM.files" ] && [ ! -f "$RED/$T" ] && [ -n "$FILES" ]; then
  read -r psha ptree < "$PREM"
  if [ -n "${ptree:-}" ] && [ -z "$(comm -13 <(sort -u "$PREM.files") <(sort -u <<< "$FILES"))" ]; then
    if [ "$ptree" = "$(git rev-parse "$sha^{tree}")" ]; then SKIP=1
    elif [ -n "${psha:-}" ] && ! grep -q '^"' <<< "$FILES"; then
      # Owner decision 23/12/2026 (parallel sprints): other PRs landed on the base meanwhile, but the task's own files are
      # byte-identical to the tested head: skip too. What those PRs do to this task is caught by the sprint gate.
      # A file name git printed quoted cannot be used as a pathspec here: then no skip.
      pspec=(); while IFS= read -r f; do [ -n "$f" ] && pspec+=(":(literal)$f"); done <<< "$FILES"
      [ "${#pspec[@]}" -gt 0 ] && git diff --quiet "$psha" "$sha" -- "${pspec[@]}" 2>/dev/null && SKIP=1
    fi
  fi
fi
if [ "$SKIP" = 1 ]; then
  # origin/$COOK2_BASE has exactly the tree the pre-merge gate passed (${psha:0:7}): the same CI would test the same bytes
  echo "task gate $T: pre-merge gate was green on ${psha:0:7} and the task's files on $COOK2_BASE ${sha:0:7} are identical to the tested ones: CI skipped"
  : > "$W/task-gate.log"; rc=0
else
  echo "task gate $T: light local CI on $COOK2_BASE ${sha:0:7} ($(wc -l <<< "${FILES:-}" | tr -d ' ') files of the task's commits)…"
  COOK_HEAVY_LABEL="task-gate-$T" COOK_CI_LOGTAG="$T" COOK_CI_TIER=task COOK_CI_FILES="$FILES" COOK_CI_SINCE="$last" \
    bash "$GATES/cook-local-ci.sh" "$sha" > "$W/task-gate.log" 2>&1; rc=$?
fi
# 1 = a step failed; 2 = fetch/clone/lock; anything else (130, 143: stopped by cook2-stop, a timeout) never ran
# to a verdict: treat as infrastructure.
if [ $rc -ne 0 ] && [ $rc -ne 1 ]; then
  tail -15 "$W/task-gate.log"; echo "task gate $T did not run (infrastructure error, not marked): run it again"; exit 2
fi
if [ $rc -eq 0 ] && [ "$PRE" = 1 ]; then
  mkdir -p "$main/.cook/premerge-green" && printf '%s %s\n' "$sha" "$(git rev-parse "$sha^{tree}")" > "$PREM" \
    && printf '%s\n' "$FILES" > "$PREM.files"
  echo "OK pre-merge task gate $T ${sha:0:7}"; exit 0
fi
if [ $rc -eq 0 ]; then
  rm -f "$PREM" "$PREM.files"
  # Only THIS task's red mark: the light gate tests only this task's files, so a green run says nothing about another task.
  # Cleared only when the green head contains the failing commit (the fix is in); an unknown sha stays red.
  if [ -f "$RED/$T" ] && git merge-base --is-ancestor "$(head -1 "$RED/$T")" "$sha" 2>/dev/null; then rm -f "$RED/$T"; fi
  echo "$sha" > "$main/.cook/task-gate-green"
  if [ -f "$RED/$T" ]; then
    record "$T" false "" "$W/task-gate.json"
    echo "GREEN task gate $T ${sha:0:7}, but the red mark stays: the failing commit is unknown here (check by hand, delete $RED/$T)"; exit 3
  fi
  record "$T" true "" "$W/task-gate.json"
  # A green gate IS done: mark it in the table now (docs PR, auto-merged) and block any new session for the task.
  bash "$COOK2_HELPERS/mark-done.sh" "$T" "$sha" 2>&1 | tail -3 || echo "task-gate: mark-done failed (done mark kept); mark the row by hand"
  echo "OK task gate $T ${sha:0:7}"; exit 0
fi
# Red make test-task whose Vitest never reached its summary line: the suite did not run to the end (Docker, memory,
# timeout), not a regression. grep on the file itself, not a pipe: under pipefail grep -q closing early could SIGPIPE the
# writer and invert the test. The summary line is " Test Files  ..." with colour codes around it but not inside the words.
ci_log="$main/.cook/local-ci/$sha-$T.log"
if grep -qE '^make test-task: [1-9][0-9]*$' "$W/task-gate.log" && ! grep -q 'Test Files ' "$ci_log" 2>/dev/null; then
  tail -15 "$W/task-gate.log"; echo "task gate $T: make test-task stopped before Vitest finished (infra): not marked, run it again"; exit 2
fi
# A red Vitest where EVERY failure is a timeout is machine load (another suite ran beside this one), not a regression.
if [ -f "$ci_log" ] && grep -qE '^make test-task: [1-9][0-9]*$' "$W/task-gate.log"; then
  clean=$(sed 's/\x1b\[[0-9;]*m//g' "$ci_log")
  nfail=$(grep -cE '^ FAIL ' <<< "$clean"); ntime=$(grep -cE '^Error: (Test|Hook) timed out in ' <<< "$clean")
  if [ "$nfail" -gt 0 ] && [ "$nfail" -eq "$ntime" ]; then
    tail -15 "$W/task-gate.log"; echo "task gate $T: $nfail failure(s), all timeouts (machine load): not marked, run it again"; exit 2
  fi
fi
if [ "$PRE" = 1 ]; then
  tail -30 "$W/task-gate.log"
  echo "FAIL pre-merge task gate $T ${sha:0:7}: fix with one more commit on $BRANCH, then run it again (no new PR, nothing marked; log: $ci_log)"; exit 1
fi
mkdir -p "$RED"
printf '%s\ntask %s: CI cấp task (nhẹ) đỏ trên %s %s (log: %s)\n' "$sha" "$T" "$COOK2_BASE" "${sha:0:7}" "$ci_log" > "$RED/$T"
rm -f "$main/.cook2/done/$T"   # a red gate reopens the task (a fix PR is needed)
record "$T" false "" "$W/task-gate.json"
tail -30 "$W/task-gate.log"
echo "FAIL task gate $T: task đỏ (không đóng băng dev). Mở PR sửa lỗi rồi chạy lại cổng; task chưa done, task phụ thuộc chưa được bắt đầu."; exit 1
