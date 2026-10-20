#!/usr/bin/env bash
# Deterministic pre-merge gate for /cook (agent-workflow.md §6, §8b). /cook runs it right before EVERY merge
# and merges only on exit 0. The rules live here, not in the prompt.
#
#   scripts/cook-merge-check.sh <PR> --auto R1|R2 [--reviewed <sha>]   # auto-merge by cook
#   scripts/cook-merge-check.sh <PR> --owner      [--reviewed <sha>]   # owner said `merge #<PR>` in the session
#
# Checks: PR open with base dev; CI checks backend, web, risk succeeded on the CURRENT head SHA; no unresolved
# review threads; the PR is re-graded now with pr_risk.py taken from origin/dev (never the PR's copy or an
# old label). --auto additionally requires level <= the given one and no needs-owner label. --reviewed: every
# commit after the reviewed SHA that is not on dev must be a pure merge (its tree equals a clean re-merge of
# its parents) or belong to a PR already merged into dev (a stacked parent's commits, which passed this gate).
# (Owner answers to "Cần chủ dự án quyết" are checked by /cook from the owner's own messages, not here.)
set -uo pipefail
PR=${1:?usage: cook-merge-check.sh <PR> --auto R1|R2 | --owner [--reviewed <sha>]}; shift
MODE="" ALLOW="" REVIEWED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --auto) MODE=auto; ALLOW=${2:?}; shift 2 ;;
    --owner) MODE=owner; shift ;;
    --reviewed) REVIEWED=${2:?}; shift 2 ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -n "$MODE" ] || { echo "FAIL: --auto or --owner required"; exit 2; }
cd "$(git rev-parse --show-toplevel)" || exit 2
fail=()

info=$(gh pr view "$PR" --json state,baseRefName,headRefOid,labels 2>/dev/null) || { echo "FAIL: cannot read PR #$PR"; exit 1; }
read -r state base head labels < <(printf '%s' "$info" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["state"],d["baseRefName"],d["headRefOid"],",".join(l["name"] for l in d["labels"]) or "-")')
[ "$state" = "OPEN" ] || fail+=("PR không mở ($state)")
[ "$base" = "dev" ] || fail+=("base là $base, chưa phải dev (merge PR cha trước, đồng bộ §2b)")

repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
runs=$(gh api "repos/$repo/commits/$head/check-runs?per_page=100" 2>/dev/null) || runs='{"check_runs":[]}'
for c in backend web risk; do
  concl=$(printf '%s' "$runs" | python3 -c 'import json,sys;n=sys.argv[1];r=[x for x in json.load(sys.stdin)["check_runs"] if x["name"]==n];r.sort(key=lambda x:x.get("started_at") or "");print(r[-1]["conclusion"] if r else "missing")' "$c")
  [ "$concl" = "success" ] || fail+=("check '$c' trên ${head:0:7}: $concl")
done

owner=${repo%/*} name=${repo#*/}
open_threads=$(gh api graphql -f query="query{repository(owner:\"$owner\",name:\"$name\"){pullRequest(number:$PR){reviewThreads(first:100){nodes{isResolved}}}}}" \
  --jq '[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length' 2>/dev/null) || open_threads="?"
[ "$open_threads" = "0" ] || fail+=("luồng nhận xét chưa resolve: $open_threads")

# Re-grade now with the base branch's classifier against the PR head.
git fetch -q origin dev "pull/$PR/head" 2>/dev/null || fail+=("git fetch thất bại")
tmp=$(mktemp -d); trap 'git worktree remove --force "$tmp/wt" >/dev/null 2>&1; rm -rf "$tmp"' EXIT
level="?"
if git worktree add -q --detach "$tmp/wt" "$head" 2>/dev/null && git show origin/dev:.github/scripts/pr_risk.py > "$tmp/pr_risk.py"; then
  level=$( cd "$tmp/wt" && python3 "$tmp/pr_risk.py" origin/dev 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin)["level"])' ) || level="?"
fi
[ "$level" != "?" ] || fail+=("không phân loại lại được")
if [ "$MODE" = auto ]; then
  rank() { case "$1" in R0) echo 0;; R1) echo 1;; R2) echo 2;; R3) echo 3;; *) echo 9;; esac; }
  [ "$(rank "$level")" -le "$(rank "$ALLOW")" ] || fail+=("mức hiện tại $level > cho phép $ALLOW")
  case ",$labels," in *",needs-owner,"*) fail+=("có nhãn needs-owner: chỉ chủ dự án duyệt");; esac
fi

if [ -n "$REVIEWED" ] && [ "$REVIEWED" != "$head" ]; then
  git merge-base --is-ancestor "$REVIEWED" "$head" 2>/dev/null || fail+=("head không chứa commit đã review ${REVIEWED:0:7}")
  # Fail closed: without origin/dev the exclusion below would silently skip every commit.
  if ! git rev-parse -q --verify origin/dev >/dev/null || ! after=$(git rev-list "$REVIEWED..$head" --not origin/dev); then
    fail+=("không liệt kê được commit sau review")
  else
    merges=$(git rev-list --merges "$REVIEWED..$head" --not origin/dev)
    for c in $after; do
      if printf '%s\n' "$merges" | grep -qx "$c"; then
        remerge=$(git merge-tree --write-tree "$c^1" "$c^2" 2>/dev/null | head -1)
        [ "$remerge" = "$(git rev-parse "$c^{tree}")" ] || fail+=("commit merge ${c:0:7} có thay đổi ngoài phép merge (cần review lại)")
        continue
      fi
      # A non-merge commit is accepted only when it belongs to a PR already merged into dev (e.g. a fix on
      # the stacked parent, merged into this branch); a commit pushed to this PR itself still fails.
      merged=$(gh api "repos/$repo/commits/$c/pulls" --jq '[.[]|select(.merged_at!=null and .base.ref=="dev")]|length' 2>/dev/null) || merged=0
      [ "${merged:-0}" -gt 0 ] || fail+=("commit mới sau review: ${c:0:7} (không phải commit merge)")
    done
  fi
fi

if [ ${#fail[@]} -eq 0 ]; then echo "OK #$PR $level ${head:0:7}"; exit 0; fi
echo "FAIL #$PR ($level ${head:0:7}):"; printf -- '- %s\n' "${fail[@]}"; exit 1
