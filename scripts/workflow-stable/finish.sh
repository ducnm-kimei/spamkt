#!/usr/bin/env bash
# Close one cook2 phase: post the review, file follow-ups, gate, merge (.claude/skills/workflow-stable/SKILL.md §6.6).
#
#   COOK2_GATE="--auto R1" scripts/workflow-stable/finish.sh <task> <code> <PR> "<review md>" ["<issue title>" "<issue body>"]
#   COOK2_NO_MERGE=1 COOK2_GATE=--owner ...   # prepare a PR for the owner: steps 1–5, never merges
#
# COOK2_GATE is required (no default): it is passed to cook-merge-check.sh as is, so the caller states
# why this merge is allowed. COOK2_NO_MERGE=1 runs steps 1–5 and stops before merging (needs-owner PRs).
# This script never merges with --owner: an --owner merge is the owner's own act, run by the owner with
# scripts/merge-pr.sh <PR> --owner outside cook2 (agent-workflow.md §6, option A of 09/11/2026).
# The gate scripts (cook-local-ci.sh, cook-merge-check.sh) are taken from origin/<base>, never from this
# worktree, which sits on the PR branch: a PR that edits them does not judge itself.
# Steps, each one must pass before the next:
#   1. write <W>/review-<code>.md and post it as a PR comment
#   2. with an issue title: open one `follow-up` issue (the "nhỏ, để sau" findings)
#   3. only with COOK2_PR_WEBTEST=1: web tests (vt.sh): refuse unless a "Test Files" line exists and neither files nor
#      tests failed (a FILE can fail while the "Tests" line stays green). Off by default since 10/12/2026 (owner
#      decision: a PR is reviewed and merged with no Docker check; the task gate runs web-check and the task's tests)
#   4. resolve.sh <PR>
#   5. (only with COOK_CI_PER_PR=1: local CI on the PR head; by default none, the task gate runs it), then
#      cook-merge-check.sh <PR> $COOK2_GATE --reviewed $COOK2_REVIEWED; anything but "OK #<PR> …" → refuse.
#      COOK2_REVIEWED (required) is the head SHA the review ran on: after it, only syncing dev is allowed.
#   6. gh pr merge --squash --delete-branch
#   7. cook2-progress.sh pr … merged, one metrics.md line, git fetch, worktree back to origin/<base> (detached)
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
cook2_mark_running
TASK=${1:?usage: finish.sh <task> <code> <PR> <review md> [issue title] [issue body]}
CODE=${2:?} PR=${3:?} REVIEW=${4:?}
ISSUE_TITLE=${5:-} ISSUE_BODY=${6:-}
# workflow-stable: a sprint in PREP mode is only brainstormed and planned (marker .cook2/prep/<sprint>, set by cook2-lanes.sh prep):
# nothing of it may merge until the previous sprint is finished and the marker is gone (script-level, not only a prompt hint)
_pm=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || { echo "NOT MERGING: cannot locate the main checkout (PREP check)" >&2; exit 3; }
_pm=$(dirname "$_pm")
if [[ "$TASK" =~ ^(S[0-9]+)(-|$) ]] && [ -e "$_pm/.cook2/prep/${BASH_REMATCH[1]}" ]; then
  echo "NOT MERGING: sprint ${BASH_REMATCH[1]} is in PREP mode (planning only) until the previous sprint's gate is green" >&2; exit 3
fi
# Candidate-branch trial (S11-01/S11-02): validated context set by the Jev executor. The merge goes into the feature branch ONLY,
# through the same gate; the gate scripts come from the pinned tooling commit (never the PR, never an unpinned ref).
cook2_trial_init "$TASK"
GATE=${COOK2_GATE:-}
[ -n "$GATE" ] || cook2_die "COOK2_GATE required: \"--auto R1\", \"--auto R2\" or --owner"
REVIEWED=${COOK2_REVIEWED:-}
[[ "$REVIEWED" =~ ^[0-9a-f]{7,40}$ ]] || cook2_die "COOK2_REVIEWED required: the PR head SHA the review ran on"
case "$GATE" in "--auto R0"|"--auto R1"|"--auto R2"|"--auto R3"|--owner) ;; *) cook2_die "bad COOK2_GATE '$GATE'" ;; esac
[ -z "$COOK2_TRIAL" ] || [ "$GATE" = "--auto R3" ] || cook2_die "a trial merges only through the full gate (--auto R3), got '$GATE'"
if [ "$GATE" = --owner ] && [ -z "${COOK2_NO_MERGE:-}" ]; then
  cook2_die "COOK2_GATE=--owner only with COOK2_NO_MERGE=1: the owner merges with scripts/merge-pr.sh $PR --owner outside cook2"
fi
W=$(cook2_dir "$TASK")
mkdir -p "$W"
# A trial must bind the actual GitHub target independently of its candidate gate.
# Check before publication side effects and again immediately before the merge.
cook2_trial_pr_base() {
  [ -n "$COOK2_TRIAL" ] || return 0
  local actual
  actual=$(gh pr view "$PR" --json baseRefName --jq .baseRefName) \
    || cook2_die "cannot read trial PR base"
  [ "$actual" = "$COOK2_CMP_BASE" ] && [[ "$actual" != dev && "$actual" != main ]] \
    || cook2_die "trial PR base '$actual' differs from the authorized feature base '$COOK2_CMP_BASE': refusing to merge"
}
cook2_trial_pr_base
gh pr view "$PR" --json labels --jq '.labels[].name' | grep -qx cook2-trial || cook2_die "PR #$PR has no cook2-trial label"

# 1. review comment (idempotent: post once per content). The argument is the review TEXT. A one-line argument
# naming an existing file (relative to the worktree root $COOK2_ROOT) is read instead: up to #607, 17 PRs got
# only ".cook2/…/review-….md" as their review comment. A word that looks like a path but is no file: refuse.
if [[ "$REVIEW" != *$'\n'* ]] && [ -f "$REVIEW" ]; then
  REVIEW=$(cat "$REVIEW")
elif [[ "$REVIEW" =~ ^[^[:space:]]+$ ]] && [[ "$REVIEW" == */* || "$REVIEW" =~ \.(md|txt|markdown)$ ]]; then
  cook2_die "review argument '$REVIEW' looks like a file path but no such file under $COOK2_ROOT: pass the review text"
fi
[[ "$REVIEW" =~ [^[:space:]] ]] || cook2_die "empty review text"
printf '%s\n' "$REVIEW" > "$W/review-$CODE.md"
sum=$(cksum < "$W/review-$CODE.md" | awk '{print $1}')
if [ "$(cat "$W/review-$CODE.posted" 2>/dev/null)" != "$sum" ]; then
  gh pr comment "$PR" --body-file "$W/review-$CODE.md" >/dev/null || cook2_die "could not post the review"
  printf '%s\n' "$sum" > "$W/review-$CODE.posted"
fi

# 2. follow-up issue (once)
if [ -n "$ISSUE_TITLE" ] && [ ! -f "$W/followup-$CODE.url" ]; then
  url=$(gh issue create --title "$ISSUE_TITLE" --body "${ISSUE_BODY:-Từ review PR #$PR.}" --label follow-up) \
    || cook2_die "could not open the follow-up issue"
  printf '%s\n' "$url" > "$W/followup-$CODE.url"
  echo "follow-up: $url"
fi

# 3. web tests: opt-in only (COOK2_PR_WEBTEST=1); by default the task gate runs them.
if [ "${COOK2_PR_WEBTEST:-0}" = 1 ]; then
  summary=$("$COOK2_HELPERS/vt.sh" 60)
  vt_rc=$?
  printf '%s\n' "$summary" | grep -E 'Test Files|Tests ' | head -4
  printf '%s\n' "$summary" | grep -q 'Test Files' || cook2_die "web tests: no 'Test Files' line (did not run?), refusing to merge"
  if [ "$vt_rc" -ne 0 ] || printf '%s\n' "$summary" | grep -E 'Test Files|Tests ' | grep -qE '[0-9]+ failed' \
    || printf '%s\n' "$summary" | grep -qE '^\s*FAIL\b'; then
    cook2_die "web tests failed (file or test level), refusing to merge"
  fi
else
  echo "web tests: skipped (PR = review + merge; the task gate runs them)"
fi

# 4. review threads
"$COOK2_HELPERS/resolve.sh" "$PR" || cook2_die "resolve failed"

# 5. local CI + gate. Never chained with ';': each result is checked. Gate scripts come from origin/<base>.
git fetch -q origin "$COOK2_CMP_BASE" || cook2_die "git fetch origin $COOK2_CMP_BASE failed"
GATE_DIR=$(mktemp -d) || cook2_die "mktemp failed"
trap 'rm -rf "$GATE_DIR"; rm -f "${COOK2_RUNNING_FILE:-}"' EXIT # keeps cook2_mark_running's cleanup
for f in cook-local-ci.sh cook-merge-check.sh; do
  git show "$COOK2_GATE_SRC:scripts/$f" > "$GATE_DIR/$f" || cook2_die "cannot read scripts/$f from $COOK2_GATE_SRC"
done
head=$(gh pr view "$PR" --json headRefOid --jq .headRefOid) || cook2_die "cannot read PR head"
# No local CI per PR (owner decision 10/11/2026; since 10/12/2026 no Docker check at all per PR): the light task gate
# (task-gate.sh) runs once per task, the full suite, images and E2E once per sprint (sprint-gate.sh). COOK_CI_PER_PR=1 restores it (the gate then checks the result too).
if [ -n "${COOK_CI_PER_PR:-}" ]; then
  ci_full=""
  [ "$GATE" = "--auto R3" ] && ci_full=1
  echo "local CI on ${head:0:7} (COOK_CI_PER_PR)…"
  COOK_CI_FULL=$ci_full bash "$GATE_DIR/cook-local-ci.sh" "$PR" > "$W/local-ci-$CODE.log" 2>&1 \
    || { tail -15 "$W/local-ci-$CODE.log"; cook2_die "local CI failed, refusing to merge"; }
  tail -2 "$W/local-ci-$CODE.log"
fi
# shellcheck disable=SC2086  # GATE is "--auto R1" or "--owner": two words on purpose
TRIAL_ARGS=()
if [ -n "$COOK2_TRIAL" ]; then   # the gate sees exactly the accepted tip validated against the grant/ledger above, never a moved branch
  TRIAL_TIP=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["tip"])' "$COOK2_TRIAL_CONTEXT") || cook2_die "cannot read the validated trial tip"
  TRIAL_ARGS=(--base "$COOK2_CMP_BASE" --tooling "$COOK2_GATE_SRC" --base-tip "$TRIAL_TIP")
fi
check=$(bash "$GATE_DIR/cook-merge-check.sh" "$PR" $GATE --reviewed "$REVIEWED" ${TRIAL_ARGS[@]+"${TRIAL_ARGS[@]}"} 2>&1)
check_rc=$?
printf '%s\n' "$check" | tail -12
if [ "$check_rc" -ne 0 ] || ! printf '%s\n' "$check" | grep -qE "^OK #$PR "; then
  cook2_die "merge check did not print OK, refusing to merge"
fi
[ -n "${COOK2_NO_MERGE:-}" ] && { echo "COOK2_NO_MERGE: gate passed, not merging"; exit 0; }
if [ -n "$COOK2_TRIAL" ]; then   # last look before the irreversible step: grant, ledger and accepted tip must still be the validated ones
  now=$(python3 "$COOK2_ROOT/scripts/wfcoc/jev-trial.py" context --root "$COOK2_ROOT" --target "$COOK2_SPRINT" --grant "$COOK2_TRIAL_GRANT" \
    --base "$COOK2_TRIAL_BASE" --tooling "$COOK2_TRIAL_TOOLING") && [ "$now" = "$COOK2_TRIAL_CONTEXT" ] \
    || cook2_die "trial context changed between the gate and the merge (feature base moved?): not merging"
fi

# 6. merge
cook2_trial_pr_base
gh pr merge "$PR" --squash --delete-branch --match-head-commit "$head" \
  || [ "$(gh pr view "$PR" --json state --jq .state 2>/dev/null)" = MERGED ] \
  || cook2_die "gh pr merge failed"
gh pr view "$PR" --json state,mergeCommit --jq '"PR #\(.number // "'"$PR"'") \(.state) \(.mergeCommit.oid[0:7])"'

# Full auto (owner decision 10/11/2026): a PR that used to wait for the owner (needs-owner, owner_only) merged
# through --auto R3; the owner reads it afterwards.
if printf '%s\n' "$check" | grep -q "^NOTE #$PR owner_only=yes" \
  || gh pr view "$PR" --json labels --jq '[.labels[].name]|index("needs-owner")' 2>/dev/null | grep -q '[0-9]'; then
  gh pr edit "$PR" --add-label owner-spot-check >/dev/null 2>&1 || echo "warning: could not add owner-spot-check to #$PR"
fi

# 7. bookkeeping
scripts/cook2-progress.sh pr "$COOK2_SPRINT" "$PR" merged
cook2_metric "$TASK" "- $CODE PR #$PR merged $(cook2_now) (gate: $GATE)"
git fetch -q origin
git switch -q --detach "origin/$COOK2_CMP_BASE" || echo "warning: could not switch back to origin/$COOK2_CMP_BASE"
