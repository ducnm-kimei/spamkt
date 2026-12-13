#!/usr/bin/env bash
# Commit, push and open (or update) the PR of one cook2 phase (.claude/skills/workflow-stable/SKILL.md §6.3).
#
#   scripts/workflow-stable/ship.sh <task> <code> "<title>" "<summary>" "<review points>" "<codex tokens | cook3: claude tokens/cost>" "<fix rounds>" [labels]
#
# - Stages only source/doc paths (never `git add -A` of the root), commits with "<title>" + COOK2_TRAILER.
# - Pushes the current branch (-u), never force.
# - Grades the diff with .github/scripts/pr_risk.py taken from origin/dev (in a trial: the pinned tooling commit) (the PR's own copy is never
#   trusted) and adds risk:R<n>; R3 also gets needs-owner (owner decision 02/11/2026: sensitive areas
#   are merged by the owner).
# - Writes <W>/pr-<code>.md from the project PR template sections and opens the PR against the base
#   branch (COOK2_PR_BASE, default dev; a stacked phase passes its parent's branch) with label cook2-trial
#   plus COOK2_LABELS / [labels] (comma separated). If a PR already exists for the branch, updates
#   its body and labels instead of opening a second one.
# Env: COOK2_REFS (story/ADR refs), COOK2_PLANNER (planner model), COOK2_PARENT_PR (stacked: parent PR number),
#      COOK2_VERIFIED (lines for "Đã kiểm chứng"), COOK2_RISKS (lines for "Rủi ro và cách hoàn tác").
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
TASK=${1:?usage: ship.sh <task> <code> <title> <summary> <review points> <codex tokens> <fix rounds> [labels]}
CODE=${2:?} TITLE=${3:?} SUMMARY=${4:?} REVIEW=${5:?} TOKENS=${6:-n/a} ROUNDS=${7:-0}
EXTRA=${8:-${COOK2_LABELS:-}}
W=$(cook2_dir "$TASK")
BRANCH=$(git branch --show-current)
[ -n "$BRANCH" ] || cook2_die "detached HEAD: switch to the phase branch first"
case "$BRANCH" in dev|main) cook2_die "refusing to ship from $BRANCH" ;; esac
PR_BASE=${COOK2_PR_BASE:-$COOK2_BASE}
# Candidate-branch trial (validated context from the Jev executor): the PR targets, and every grade/size is measured against, the
# feature branch; the classifier comes from the pinned tooling commit. Without a trial context CMP_BASE=dev and GATE_SRC=origin/dev.
cook2_trial_init "$TASK"
if [ -n "$COOK2_TRIAL" ]; then
  [ "$PR_BASE" = "$COOK2_CMP_BASE" ] || cook2_die "trial PR base must be the trial feature branch $COOK2_CMP_BASE, not $PR_BASE"
fi
TRAILER=${COOK2_TRAILER:-Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>}

paths=()
for p in apps packages test docs scripts deploy .claude/skills .github Makefile compose.yaml compose.push.yaml \
  package.json package-lock.json eslint.config.mjs tsconfig.json tsconfig.base.json vitest.config.ts README.md CLAUDE.md AGENTS.md; do
  [ -e "$p" ] && paths+=("$p")
done
git add -- "${paths[@]}"
if ! git diff --cached --quiet; then
  git commit -q -m "$TITLE" -m "$TRAILER" || cook2_die "commit failed"
fi
git push -q -u origin "$BRANCH" || cook2_die "push failed (never forced)"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git show "$COOK2_GATE_SRC:.github/scripts/pr_risk.py" > "$tmp/pr_risk.py" 2>/dev/null
level=$(python3 "$tmp/pr_risk.py" "origin/$COOK2_CMP_BASE" 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin)["level"])' 2>/dev/null)
level=${level:-?}
labels="cook2-trial"
[ "$level" != "?" ] && labels="$labels,risk:$level"
[ "$level" = "R3" ] && labels="$labels,needs-owner"
[ -n "${COOK2_PARENT_PR:-}" ] && labels="$labels,stacked"
[ -n "$EXTRA" ] && labels="$labels,$EXTRA"

stat=$(git diff --shortstat "origin/$COOK2_CMP_BASE...HEAD")
files=$(git diff --name-only "origin/$COOK2_CMP_BASE...HEAD" | wc -l | tr -d ' ')
BODY="$W/pr-$CODE.md"
mkdir -p "$W"
{
  echo "## Tóm tắt"; echo
  echo "$SUMMARY"; echo
  [ -n "${COOK2_PARENT_PR:-}" ] && { echo "Xếp chồng trên #$COOK2_PARENT_PR (merge PR cha trước)."; echo; }
  echo "Task: $TASK, phase $CODE (\`docs/plan/tasks/${COOK2_SPRINT%%-*}.md\`) · Tham chiếu: ${COOK2_REFS:-không có}"
  echo "Quy mô: $files file, $stat · Mức rủi ro (pr_risk.py của dev): $level"; echo
  echo "## Cách review"; echo
  echo "$REVIEW"; echo
  echo "## Đã kiểm chứng"; echo
  echo "${COOK2_VERIFIED:-- (điền sau bước kiểm chứng)}"; echo
  echo "## Rủi ro và cách hoàn tác"; echo
  echo "${COOK2_RISKS:-Hoàn tác bằng revert PR.}"; echo
  echo "## Cần chủ dự án quyết"; echo
  echo "${COOK2_ASKS:-Không có.}"; echo
  echo "## Quy trình"; echo
  if [ "$(cat ".cook2/$COOK2_SPRINT/flow" 2>/dev/null)" = 3 ]; then
    echo "cook3 · lập kế hoạch: ${COOK2_PLANNER:-n/a} · Claude viết code, token/chi phí: $TOKENS · vòng sửa: $ROUNDS"
  else
    echo "cook2 · lập kế hoạch: ${COOK2_PLANNER:-n/a} · Codex viết code, token: $TOKENS · vòng sửa: $ROUNDS"
  fi
} > "$BODY"

existing=$(gh pr list --head "$BRANCH" --state open --json number --jq '.[0].number' 2>/dev/null)
if [ -n "$existing" ]; then
  gh pr edit "$existing" --body-file "$BODY" --add-label "$labels" >/dev/null || cook2_die "gh pr edit failed"
  echo "PR #$existing updated (labels $labels)"
else
  url=$(gh pr create --base "$PR_BASE" --head "$BRANCH" --title "$TITLE" --body-file "$BODY" --label "$labels") \
    || cook2_die "gh pr create failed"
  echo "PR opened: $url (labels $labels)"
fi
