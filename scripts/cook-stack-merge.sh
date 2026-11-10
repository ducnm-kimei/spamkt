#!/usr/bin/env bash
# Merge a whole stack of PRs into dev with ONE squash and ONE CI run (agent-workflow.md §2b, "gộp chuỗi").
#
#   scripts/cook-stack-merge.sh (--owner | --auto R1|R2|R3) [--yes] -r <PR>=<reviewed sha|none> ... <PR> <PR> ... <PR>
#
# The PRs are given bottom to top (parent first, tip last): the bottom one has base dev, every other one has
# as base the head branch of the PR before it. Without --yes it only checks and prints the plan (dry run).
#
# Why: a stack merged one PR at a time with squash conflicts at every step (the children still carry the
# parent's original commits), so each step meant a sync, a new head and a new CI run. Here the children are
# merged INTO their parents from the top (merge commits, no squash), so the bottom PR ends up with the whole
# stack and its tree equals the tip's tree, which the tip's CI run already covered (cook-merge-check.sh accepts
# a green run of the identical tree). The bottom PR is then squashed into dev once.
#
# Steps:
#   1. every PR is open and linked into one chain; the tip's local CI is green (scripts/cook-local-ci.sh <tip>);
#   2. pre-flight per PR, as itself: reviewed content (`-r PR=sha`, or `none` for a PR that needs no review),
#      level, threads, labels (cook-merge-check.sh --no-ci [--into-parent]);
#   3. top to bottom: merge each PR into its parent's branch (gh pr merge --merge, branch kept);
#   4. the bottom PR, now holding the stack: cook-merge-check.sh --collapsed, then gh pr merge --squash.
# Nothing is merged if a pre-flight fails. --owner is only for the owner, outside cook2 (the guard hook refuses
# it in a cook2 session). Every merge pins the head the pre-flight checked (--match-head-commit), and the gate
# script comes from origin/dev, never from this checkout.
set -uo pipefail
# Written for bash 3.2 (macOS /bin/bash): no associative arrays, no bare empty-array expansion under set -u.
MODE_ARGS=()
YES=""
PRS=()
REVS=() # "<PR>=<sha|none>"
while [ $# -gt 0 ]; do
  case "$1" in
    --owner) MODE_ARGS=(--owner); shift ;;
    --auto) MODE_ARGS=(--auto "${2:?}"); shift 2 ;;
    --yes) YES=1; shift ;;
    -r) REVS+=("${2:?}"); shift 2 ;;
    ''|*[!0-9]*) echo "unknown arg $1" >&2; exit 2 ;;
    *) PRS+=("$1"); shift ;;
  esac
done
[ ${#MODE_ARGS[@]} -gt 0 ] && [ ${#PRS[@]} -ge 1 ] || { sed -n '2,3p' "$0" >&2; exit 2; }
rev_of() { local kv; for kv in "${REVS[@]}"; do [ "${kv%%=*}" = "$1" ] && { printf '%s' "${kv#*=}"; return 0; }; done; return 1; }
cd "$(git rev-parse --show-toplevel)" || exit 2
if [ "${MODE_ARGS[0]}" = --owner ] && { [[ "$(basename "$PWD")" == *-cook2-* ]] || [ "${COOK2_SESSION:-}" = 1 ]; }; then
  echo "FAIL: --owner is not run from a cook2 worktree: the owner runs it from the main checkout"; exit 2
fi
git fetch -q origin dev || { echo "FAIL: git fetch origin dev"; exit 1; }
GATE_DIR=$(mktemp -d) || exit 2
trap 'rm -rf "$GATE_DIR"' EXIT
git show origin/dev:scripts/cook-merge-check.sh > "$GATE_DIR/cook-merge-check.sh" \
  || { echo "FAIL: cannot read scripts/cook-merge-check.sh from origin/dev"; exit 1; }
CHECK=(bash "$GATE_DIR/cook-merge-check.sh")
n=${#PRS[@]} tip=${PRS[$((n - 1))]} bottom=${PRS[0]}

info() { gh pr view "$1" --json state,baseRefName,headRefName,headRefOid -q '[.state,.baseRefName,.headRefName,.headRefOid]|@tsv'; }
prev_headref=""
HEADS=() # head SHA of each PR as the pre-flight saw it, same order as PRS
i=0
for pr in "${PRS[@]}"; do
  IFS=$'\t' read -r st base hr hs < <(info "$pr") || { echo "FAIL: cannot read #$pr"; exit 1; }
  [ "$st" = OPEN ] || { echo "FAIL: #$pr is $st"; exit 1; }
  if [ "$i" -eq 0 ]; then
    [ "$base" = dev ] || { echo "FAIL: bottom #$pr must have base dev (has $base)"; exit 1; }
  else
    [ "$base" = "$prev_headref" ] || { echo "FAIL: #$pr base is $base, expected the branch of #${PRS[$((i - 1))]} ($prev_headref)"; exit 1; }
  fi
  rev_of "$pr" >/dev/null || { echo "FAIL: missing -r $pr=<reviewed sha|none>"; exit 1; }
  HEADS+=("$hs")
  prev_headref=$hr; i=$((i + 1))
done

echo "Plan (bottom to top): ${PRS[*]} ; one squash of #$bottom into dev ; tip #$tip must have green local CI"
ok=1
i=0
for pr in "${PRS[@]}"; do
  args=("$pr" "${MODE_ARGS[@]}")
  rv=$(rev_of "$pr"); [ "$rv" = none ] || args+=(--reviewed "$rv")
  [ "$pr" = "$tip" ] || args+=(--no-ci)
  [ "$i" -eq 0 ] || args+=(--into-parent)
  if out=$("${CHECK[@]}" "${args[@]}" 2>&1); then echo "pre-flight #$pr: $(printf '%s' "$out" | tail -1)"
  else echo "pre-flight #$pr FAILED:"; printf '%s\n' "$out" | sed 's/^/  /'; ok=0; fi
  i=$((i + 1))
done
[ $ok -eq 1 ] || { echo "Nothing merged."; exit 1; }
[ -n "$YES" ] || { echo "Dry run only (add --yes to merge)."; exit 0; }

# 3. Top to bottom: each child goes into its parent's branch. The tip must still be at its pre-flight head; each
# lower PR must be at the head GitHub reported right after its child was merged into it.
expect=${HEADS[$((n - 1))]}
for ((i = n - 1; i >= 1; i--)); do
  pr=${PRS[$i]} parent=${PRS[$((i - 1))]}
  before=$(gh pr view "$parent" --json headRefOid -q .headRefOid)
  [ "$before" = "${HEADS[$((i - 1))]}" ] || { echo "FAIL: #$parent moved since the pre-flight (${before:0:7}); nothing more merged"; exit 1; }
  gh pr merge "$pr" --merge --match-head-commit "$expect" >/dev/null 2>&1 \
    || { echo "FAIL: merging #$pr into #$parent's branch (head moved since the pre-flight?)"; exit 1; }
  for _ in $(seq 1 30); do # GitHub moves the parent's head a moment after the merge
    now=$(gh pr view "$parent" --json headRefOid -q .headRefOid); [ "$now" != "$before" ] && break; sleep 2
  done
  [ "$now" != "$before" ] || { echo "FAIL: #$pr is merged into #$parent's branch but GitHub did not report the new head of #$parent within 60 s; nothing more merged. Run again with the PRs below it: ${PRS[*]:0:$i}"; exit 1; }
  # A push to #$parent in between would change the content: the collapsed check below then finds no green CI run
  # of that tree and refuses the squash.
  expect=$now
  echo "merged #$pr into #$parent (head ${now:0:7})"
done

# 4. The bottom PR now holds the whole stack: squash exactly the head step 3 produced (one PR: the pre-flight head).
git fetch -q origin dev "pull/$bottom/head" 2>/dev/null || true
bottom_head=$expect
if "${CHECK[@]}" "$bottom" "${MODE_ARGS[@]}" --collapsed >/tmp/cook-stack-$bottom.out 2>&1; then
  gh pr merge "$bottom" --squash --delete-branch --match-head-commit "$bottom_head" >/dev/null 2>&1
  st=$(gh pr view "$bottom" --json state,mergeCommit -q '.state+" "+((.mergeCommit.oid // "")[0:7])')
  echo "#$bottom $st"
  case "$st" in MERGED*) ;; *) echo "FAIL: the squash did not complete (conflict with dev?)"; exit 1 ;; esac
else
  echo "FAIL: collapsed check for #$bottom:"; sed 's/^/  /' "/tmp/cook-stack-$bottom.out"; exit 1
fi
for pr in "${PRS[@]:1}"; do echo "#$pr: $(gh pr view "$pr" --json state -q .state)"; done
