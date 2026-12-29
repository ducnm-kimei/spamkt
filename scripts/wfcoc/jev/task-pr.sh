#!/usr/bin/env bash
# wfcoc-jev "one task = one PR, one phase = one commit" helper (owner decision 17/12/2026, wfcoc-jev targets only).
# Used by `make wf` and `make wfcoc` targets (marker .cook2/<target>/task-pr; rules: ref/task-pr.md for wf, orchestrator-addendum.md
# §J for wfcoc) and by targets whose .cook2/<target>/jev/config.json is mode=active (§J); the script is flow-independent. Others keep
# one PR per phase through phase.sh/finish.sh, which this script never touches. No file/line size limit applies here.
#
#   task-pr.sh branch <task>                      -> cook2/<task>  (the single branch every phase of the task commits to)
#   task-pr.sh commit <task> <code> "<subject>"   -> commit the verified phase work; refuse process/gate paths
#   task-pr.sh open   <task> "<PR title>"         -> push the branch, open (or reuse) the ONE PR, label it
#                                                    (cook2-trial, risk:R<n> by origin/dev pr_risk.py, needs-owner on R3); prints its number
#   task-pr.sh size   [base-ref]                  -> files/lines of the whole task diff and review chunks (soft threshold)
#   task-pr.sh delta  <reviewed-sha>              -> diff of the fix commits made after a review (review only this)
#   task-pr.sh sensitive [base-ref]               -> files of the diff in sensitive areas (pinned reviewers read only these)
#   task-pr.sh sensitive-diff [base-ref]          -> diff of exactly those sensitive files (empty when none)
# Soft threshold: WFC_JEV_REVIEW_CHUNK_LINES (default 1500) only splits the generic review into several passes over groups of
# phase commits; it never rejects or splits the PR.
set -uo pipefail
CMD=${1:-}; shift || true
die() { echo "task-pr: $*" >&2; exit 2; }
BASE_DEFAULT=origin/dev
CHUNK=${WFC_JEV_REVIEW_CHUNK_LINES:-1500}
# never committed by a phase: process files, gates, hooks, the brief, existing migrations (the guard hook also blocks these)
PROTECTED='^(\.claude/|docs/brief/|docs/plan/workflow/|scripts/cook|scripts/merge-pr\.sh|scripts/workflow-stable/|scripts/wfcoc/|\.cook2/)|(^|/)\.gitattributes$'
# areas where the pinned reviewers (tenant/zalo/security, Opus) must read the final diff regardless of the phase risk label:
# all API/worker/Zalo/shared/packages code and tests, CLI/gate scripts, gate/config files, deploy/CI/env/compose/dependency
# manifests, .gitattributes and SQL. The skip-pinned rule in orchestrator-addendum §4/§J is safe only because this list covers
# every pinned-reviewer area; generated API schema artifacts are excluded because they carry no independent security decision.
SENSITIVE='^(apps/(api|worker|zalo-gateway)/|packages/|deploy/|\.github/|\.claude/|\.agents/|scripts/|test/|eslint\.config\.|vitest\.config|\.dockerignore$|Makefile$|compose[^/]*\.ya?ml$|\.env[^/]*$|skills-lock\.json$|.*\.sql$)|(^|/)(package(-lock)?\.json|\.gitattributes|tsconfig[^/]*\.json)$'

sensitive_entries() { # $1 base -> NUL-delimited changed paths matching SENSITIVE (raw names, no pathspec magic, renames split)
  local f
  while IFS= read -r -d '' f; do
    case "$f" in apps/api/openapi.json) continue ;; esac
    printf '%s\n' "$f" | grep -Eq "$SENSITIVE" || continue
    printf '%s\0' "$f"
  done < <(git -c core.quotePath=false diff --name-only --no-renames -z "$1...HEAD")
}

case "$CMD" in
  branch)
    t=${1:?task}; echo "cook2/$t" ;;
  commit)
    t=${1:?task}; code=${2:?code}; subj=${3:?subject}
    cur=$(git branch --show-current)
    [ "$cur" = "cook2/$t" ] || [[ "$cur" == cook2/$t-* ]] || die "on '$cur', not the task branch cook2/$t"
    [ -n "$(git status --porcelain)" ] || die "nothing to commit for $code"
    # NUL-delimited porcelain keeps raw paths (spaces/unicode are not quoted) and includes both sides of renames
    bad=""
    while IFS= read -r -d '' entry; do
      xy=${entry:0:2}; path=${entry:3}
      if printf '%s\n' "$path" | grep -Eq "$PROTECTED"; then bad="$bad$path"$'\n'; fi
      case "$xy" in
        *R*|*C*)
          IFS= read -r -d '' old || old=""
          if [ -n "$old" ] && printf '%s\n' "$old" | grep -Eq "$PROTECTED"; then bad="$bad$old"$'\n'; fi ;;
      esac
    done < <(git status --porcelain -z --untracked-files=all)
    [ -z "$bad" ] || die "protected paths changed, not committing: $(echo "$bad" | tr '\n' ' ')"
    git add -A || die "git add failed"
    git commit -q -m "feat($code): $subj" || die "git commit failed"
    git rev-parse HEAD ;;
  open)
    t=${1:?task}; title=${2:?title}
    cur=$(git branch --show-current)
    [ "$cur" = "cook2/$t" ] || [[ "$cur" == cook2/$t-* ]] || die "on '$cur', not the task branch cook2/$t"
    git push -q -u origin "$cur" || die "push failed"
    n=$(gh pr list --head "$cur" --state open --json number --jq '.[0].number // empty' 2>/dev/null)
    if [ -z "$n" ]; then
      body="Task $t, one commit per phase:"$'\n\n'"$(git log --reverse --format='- %h %s' "$BASE_DEFAULT..HEAD")"
      body="$body"$'\n\n'"🤖 Generated with [Claude Code](https://claude.com/claude-code)"
      url=$(gh pr create --base dev --head "$cur" --title "$title" --body "$body") || die "gh pr create failed"
      n=${url##*/}
    fi
    # Same labels as ship.sh, graded on every push (fix commits can raise the level). The classifier is origin/dev's, never
    # the branch's copy. No grade: needs-owner, so the merge gate never treats the PR as lower risk than it may be.
    tmp=$(mktemp) || die "mktemp failed"
    level=""
    git fetch -q origin dev 2>/dev/null || true
    if git show "$BASE_DEFAULT:.github/scripts/pr_risk.py" > "$tmp" 2>/dev/null; then
      level=$(python3 -I "$tmp" "$BASE_DEFAULT" 2>/dev/null | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["level"])' 2>/dev/null)
    fi
    rm -f "$tmp"
    labels="cook2-trial"
    case "$level" in
      R0|R1|R2) labels="$labels,risk:$level" ;;
      R3) labels="$labels,risk:R3,needs-owner" ;;
      *) labels="$labels,needs-owner"; echo "task-pr: could not grade the diff, adding needs-owner" >&2 ;;
    esac
    # REST, not `gh pr edit`: gh 2.46 asks for the removed projectCards field there and always fails.
    for old in R0 R1 R2 R3; do
      [ "$old" = "$level" ] || gh api -X DELETE "repos/{owner}/{repo}/issues/$n/labels/risk:$old" >/dev/null 2>&1 || true
    done
    args=(); IFS=, read -ra names <<<"$labels"; for l in "${names[@]}"; do args+=(-f "labels[]=$l"); done
    gh api "repos/{owner}/{repo}/issues/$n/labels" "${args[@]}" >/dev/null || die "labelling PR #$n failed"
    echo "$n" ;;
  size)
    base=${1:-$BASE_DEFAULT}
    # hand-written lines: tests, generated files and lockfiles are not counted
    git diff --numstat "$base...HEAD" | awk -v chunk="$CHUNK" '
      $3 ~ /(\.test\.|\.spec\.|\/test\/|__tests__|package-lock\.json|\/generated\/|\.gen\.)/ {next}
      {f++; l += $1 + $2}
      END {printf "files=%d lines=%d chunk_threshold=%d passes=%d\n", f, l, chunk, (l > chunk ? int((l + chunk - 1) / chunk) : 1)}'
    # one pass = consecutive phase commits whose summed lines stay under the threshold
    pass=1; sum=0
    for c in $(git rev-list --reverse "$base..HEAD"); do
      n=$(git show --numstat --format= "$c" | awk '$3 !~ /(\.test\.|\.spec\.|\/test\/|package-lock\.json|\/generated\/|\.gen\.)/ {s += $1 + $2} END {print s + 0}')
      if [ $((sum + n)) -gt "$CHUNK" ] && [ "$sum" -gt 0 ]; then pass=$((pass + 1)); sum=0; fi
      sum=$((sum + n)); echo "pass=$pass $(git log -1 --format='%h %s' "$c") lines=$n"
    done ;;
  delta)
    sha=${1:?reviewed sha}
    git merge-base --is-ancestor "$sha" HEAD || die "$sha is not an ancestor of HEAD (history was rewritten?)"
    git diff --no-renames --text --no-ext-diff --no-textconv "$sha..HEAD" ;;
  sensitive)
    base=${1:-$BASE_DEFAULT}
    while IFS= read -r -d '' f; do printf '%s\n' "$f"; done < <(sensitive_entries "$base") ;;
  sensitive-diff)
    base=${1:-$BASE_DEFAULT}
    files=()
    while IFS= read -r -d '' f; do files+=("$f"); done < <(sensitive_entries "$base")
    [ "${#files[@]}" -gt 0 ] || exit 0
    git --literal-pathspecs -c core.quotePath=false diff --no-renames --text --no-ext-diff --no-textconv "$base...HEAD" -- "${files[@]}" ;;
  *) die "usage: task-pr.sh branch|commit|open|size|delta|sensitive|sensitive-diff ..." ;;
esac
