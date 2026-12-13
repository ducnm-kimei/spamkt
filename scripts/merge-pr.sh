#!/usr/bin/env bash
# Merge one PR into dev through the deterministic gate, outside cook2 (docs/plan/reports/harness-upgrade-plan.md P1).
# The guard hook (.claude/hooks/guard.py) refuses a raw `gh pr merge`; this script and
# scripts/workflow-stable/finish.sh are the gated ways to merge.
#
#   scripts/merge-pr.sh <PR> --auto R0|R1|R2 [--reviewed <sha>]
#   scripts/merge-pr.sh <PR> --auto R3 --reviewed <sha>   # P5: needs the [security-review <sha7>] comment
#   scripts/merge-pr.sh <PR> --owner [--reviewed <sha>]   # the owner's own merge, never from a cook2 worktree
#
# Steps, each must pass: (only with COOK_CI_PER_PR=1: local CI on the PR head; by default the full suite runs once
# per task at scripts/workflow-stable/task-gate.sh),
# cook-merge-check.sh with the same arguments prints "OK #<PR> …", then squash merge of exactly that head
# (--match-head-commit: a push during CI is never merged unchecked). Both gate scripts are taken from
# origin/dev, never from this checkout, so a PR that edits them does not judge itself.
set -uo pipefail
PR=${1:?usage: merge-pr.sh <PR> --auto R0|R1|R2|R3 | --owner [--reviewed <sha>]}; shift
[[ "$PR" =~ ^[0-9]+$ ]] || { echo "merge-pr: PR must be a number" >&2; exit 2; }
case "${1:-}" in --auto|--owner) ;; *) echo "merge-pr: --auto <level> or --owner required" >&2; exit 2 ;; esac
cd "$(git rev-parse --show-toplevel)" || exit 2
# An --owner merge is the owner's own act, run outside cook2 (agent-workflow.md §6); the guard hook refuses it too.
if [ "$1" = --owner ] && { [[ "$(basename "$PWD")" == *-cook2-* ]] || [ "${COOK2_SESSION:-}" = 1 ]; }; then
  echo "merge-pr: --owner is not run from a cook2 worktree: the owner runs it from the main checkout" >&2; exit 2
fi

git fetch -q origin dev || { echo "merge-pr: git fetch failed" >&2; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
for f in cook-local-ci.sh cook-merge-check.sh; do
  git show "origin/dev:scripts/$f" > "$tmp/$f" || { echo "merge-pr: cannot read $f from origin/dev" >&2; exit 1; }
done
# Trial flags belong to finish.sh after its owner-grant check (cook2_trial_init); a caller here could otherwise
# judge a PR against a feature base and retarget it to dev before the merge (security review of #1847).
for a in "$@"; do
  case "$a" in --base|--base=*|--tooling|--tooling=*|--base-tip|--base-tip=*)
    echo "merge-pr: $a is reserved for finish.sh (owner-granted trial); not accepted here" >&2; exit 2 ;;
  esac
done
head=$(gh pr view "$PR" --json headRefOid --jq .headRefOid) || { echo "merge-pr: cannot read PR #$PR" >&2; exit 1; }
base0=$(gh pr view "$PR" --json baseRefName --jq .baseRefName) || { echo "merge-pr: cannot read PR #$PR" >&2; exit 1; }
# No local CI per PR (owner decision 10/11/2026): the full suite runs once per task on dev
# (scripts/workflow-stable/task-gate.sh). COOK_CI_PER_PR=1 restores it.
if [ -n "${COOK_CI_PER_PR:-}" ]; then
  ci_full=""
  [ "$1 ${2:-}" = "--auto R3" ] && ci_full=1
  COOK_CI_FULL=$ci_full bash "$tmp/cook-local-ci.sh" "$PR" || { echo "merge-pr: local CI failed, not merging" >&2; exit 1; }
fi
check=$(bash "$tmp/cook-merge-check.sh" "$PR" "$@" 2>&1)
rc=$?
printf '%s\n' "$check" | tail -12
if [ "$rc" -ne 0 ] || ! printf '%s\n' "$check" | grep -qE "^OK #$PR "; then
  echo "merge-pr: merge check did not print OK, not merging" >&2; exit 1
fi
# The base the gate judged must still be the base being merged into (a retarget during the check is refused).
[ "$(gh pr view "$PR" --json baseRefName --jq .baseRefName 2>/dev/null)" = "$base0" ] \
  || { echo "merge-pr: PR #$PR base changed during the check, not merging" >&2; exit 1; }
# gh also tries to switch the local checkout off the deleted branch, which fails when this worktree is on the
# PR branch and dev is checked out elsewhere: the PR state on GitHub is what counts.
gh pr merge "$PR" --squash --delete-branch --match-head-commit "$head" \
  || [ "$(gh pr view "$PR" --json state --jq .state 2>/dev/null)" = MERGED ] \
  || { echo "merge-pr: gh pr merge failed" >&2; exit 1; }
gh pr view "$PR" --json state,mergeCommit --jq '"PR #'"$PR"' \(.state) \(.mergeCommit.oid[0:7])"'
# Full auto (owner decision 10/11/2026): a PR that used to wait for the owner gets owner-spot-check.
if printf '%s\n' "$check" | grep -q "^NOTE #$PR owner_only=yes" \
  || gh pr view "$PR" --json labels --jq '[.labels[].name]|index("needs-owner")' 2>/dev/null | grep -q '[0-9]'; then
  gh pr edit "$PR" --add-label owner-spot-check >/dev/null 2>&1 || echo "merge-pr: warning: could not add owner-spot-check to #$PR" >&2
fi
