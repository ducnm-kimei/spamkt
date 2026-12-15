#!/usr/bin/env bash
# Deterministic pre-merge gate for /cook (agent-workflow.md §6, §8b). /cook runs it right before EVERY merge
# and merges only on exit 0. The rules live here, not in the prompt.
#
#   scripts/cook-merge-check.sh <PR> --auto R1|R2 [--reviewed <sha>]   # auto-merge by cook
#   scripts/cook-merge-check.sh <PR> --auto R3 --reviewed <sha>        # R3 auto-merge (P5, owner decision 09/11/2026)
#   scripts/cook-merge-check.sh <PR> --owner      [--reviewed <sha>]   # check for the owner's own merge (merge-pr.sh --owner, outside cook2)
#
# Candidate-branch trial (S11-01/S11-02 on a feature branch, never dev), two extra flags, both required together and only with
# --auto R3 (the same full gate as production): --base <feature branch> is the PR base and the comparison base, and
# --tooling <full sha> is the pinned tooling commit that classifier/gate code is read from (instead of origin/dev). The
# branch must contain the tooling commit, nothing protected may differ between them, and the PR may not touch protected code.
#
# Stack collapse (agent-workflow.md §2b, used by scripts/cook-stack-merge.sh), three extra flags:
#   --into-parent  the PR's base is the head branch of another open PR (merge child into parent, not into dev)
#   --no-ci        skip the CI check (pre-flight of a chain member whose own content only the tip's CI covers)
#   --collapsed    the head is a parent after its children were merged into it: its content is the union of
#                  increments that cook-stack-merge.sh already verified one by one, so the reviewed-content
#                  check is skipped (the tree-equal CI of the tip is still required)
#
# Checks: PR open with base dev; local CI (scripts/cook-local-ci.sh, replaces GitHub Actions since 23/10/2026)
# passed on the CURRENT head SHA, or on any commit with the IDENTICAL tree (the tip of a stack whose children
# were merged into the parent, a pure merge commit, a re-push of the same content), in full mode for --auto R3:
# only with COOK_CI_PER_PR=1 and for a collapsed stack (no local CI per PR since 10/11/2026; a red sprint gate no
# longer freezes dev since 07/12/2026: it only keeps the sprint open, see sprint-gate.sh); no unresolved
# review threads; the PR is re-graded now with pr_risk.py taken from origin/dev (never the PR's copy or an
# old label). --auto additionally requires level <= the given one and no needs-owner label. --auto R3 instead
# waives needs-owner and owner_only (full auto, owner decision 10/11/2026: gates, rules, deploy, secrets, crypto,
# Zalo session storage included) but requires --reviewed and a PR comment whose first line is
# "[security-review <reviewed sha7>]" and which has the line "Kết luận: sạch" (formerly also owner_only=false: gates, rules, deploy, secrets, crypto,
# Zalo session storage and weakened tests always wait for the owner). --reviewed: the
# head's content must equal a clean merge of the reviewed SHA with the dev commit the branch last merged, so
# syncing with dev (a stacked parent's squash included) passes and any other added content fails.
# (Owner answers to "Cần chủ dự án quyết" are checked by /cook from the owner's own messages, not here.)
set -uo pipefail
PR=${1:?usage: cook-merge-check.sh <PR> --auto R1|R2|R3 | --owner [--reviewed <sha>]}; shift
MODE="" ALLOW="" REVIEWED="" INTO_PARENT="" NO_CI="" COLLAPSED="" BASE=dev TRUST=origin/dev TRIAL_BASE="" TRIAL_TOOLING="" TRIAL_TIP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --auto) MODE=auto; ALLOW=${2:?}; shift 2 ;;
    --owner) MODE=owner; shift ;;
    --reviewed) REVIEWED=${2:?}; shift 2 ;;
    --into-parent) INTO_PARENT=1; shift ;;
    --no-ci) NO_CI=1; shift ;;
    --collapsed) COLLAPSED=1; shift ;;
    --base) TRIAL_BASE=${2:?}; shift 2 ;;
    --tooling) TRIAL_TOOLING=${2:?}; shift 2 ;;
    --base-tip) TRIAL_TIP=${2:?}; shift 2 ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -n "$MODE" ] || { echo "FAIL: --auto or --owner required"; exit 2; }
cd "$(git rev-parse --show-toplevel)" || exit 2
fail=()
PROTECTED_RE='^(scripts/workflow-stable/|scripts/wfcoc/|scripts/cook|scripts/merge-pr\.sh|\.github/|\.claude/|\.cook2/|\.git/)'
if [ -n "$TRIAL_BASE$TRIAL_TOOLING$TRIAL_TIP" ]; then
  # Trial: both flags, a feature branch (never dev/main/a phase branch), --auto R3 only, a tooling commit that is part of the branch.
  [ -n "$TRIAL_BASE" ] && [[ "$TRIAL_TOOLING" =~ ^[0-9a-f]{40}$ && "$TRIAL_TIP" =~ ^[0-9a-f]{40}$ ]] \
    || { echo "FAIL: a trial needs --base <feature branch>, --tooling <full sha> and --base-tip <validated accepted tip sha>"; exit 2; }
  [[ "$TRIAL_BASE" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && "$TRIAL_BASE" != *..* && "$TRIAL_BASE" != dev && "$TRIAL_BASE" != main && "$TRIAL_BASE" != cook2/* ]] \
    || { echo "FAIL: trial base '$TRIAL_BASE' is not a feature branch"; exit 2; }
  [ "$MODE" = auto ] && [ "$ALLOW" = R3 ] || { echo "FAIL: a trial merges only through --auto R3"; exit 2; }
  [ -z "$INTO_PARENT$COLLAPSED$NO_CI" ] || { echo "FAIL: a trial takes no stack/CI-skip flags"; exit 2; }
  git fetch -q origin "$TRIAL_BASE" 2>/dev/null || { echo "FAIL: cannot fetch trial base $TRIAL_BASE"; exit 1; }
  git cat-file -e "$TRIAL_TOOLING^{commit}" 2>/dev/null && git merge-base --is-ancestor "$TRIAL_TOOLING" "origin/$TRIAL_BASE" 2>/dev/null \
    || { echo "FAIL: tooling commit ${TRIAL_TOOLING:0:7} is not part of origin/$TRIAL_BASE"; exit 1; }
  # The caller validated the accepted tip (the registered base advanced only by recorded merges); the gate must see exactly it. A
  # tip that moved since then (unrecorded work landing on the feature branch) is refused here, before any merge can be attempted.
  [ "$(git rev-parse "origin/$TRIAL_BASE" 2>/dev/null)" = "$TRIAL_TIP" ] \
    || { echo "FAIL: origin/$TRIAL_BASE is not the validated accepted tip ${TRIAL_TIP:0:7} (tip moved since validation)"; exit 1; }
  drift=$(git diff --name-only --no-renames "$TRIAL_TOOLING" "origin/$TRIAL_BASE" | grep -E "$PROTECTED_RE" | head -3 | tr '\n' ' ')
  [ -z "$drift" ] || { echo "FAIL: protected workflow/gate code differs from the pinned tooling commit: $drift"; exit 1; }
  BASE=$TRIAL_BASE TRUST=$TRIAL_TOOLING
fi
info=$(gh pr view "$PR" --json state,baseRefName,headRefOid,labels 2>/dev/null) || { echo "FAIL: cannot read PR #$PR"; exit 1; }
read -r state base head labels < <(printf '%s' "$info" | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["state"],d["baseRefName"],d["headRefOid"],",".join(l["name"] for l in d["labels"]) or "-")')
[ "$state" = "OPEN" ] || fail+=("PR không mở ($state)")
if [ -n "$INTO_PARENT" ]; then
  # The child goes into its parent's branch: the base must be the head branch of another open PR.
  parent_pr=$(gh pr list --state open --head "$base" --json number --jq '.[0].number // empty' 2>/dev/null)
  [ -n "$parent_pr" ] && [ "$base" != "$BASE" ] || fail+=("base $base không phải nhánh của PR cha đang mở (--into-parent)")
else
  [ "$base" = "$BASE" ] || fail+=("base là $base, chưa phải $BASE (merge PR cha trước, đồng bộ §2b)")
fi

repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
main=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}') # .cook lives in the main checkout
# workflow-stable: a sprint in PREP mode (marker <main>/.cook2/prep/<sprint>, set by cook2-lanes.sh prep) is only brainstormed and planned:
# none of its PRs may merge until the previous sprint's gate is green and the marker is gone. Checked here because both merge paths
# (finish.sh, merge-pr.sh) call this trusted copy; the sprint is read from the PR's own head branch and title, not from a caller argument.
if meta=$(gh pr view "$PR" --json headRefName,title --jq '.headRefName+" "+.title' 2>/dev/null) && [ -n "$meta" ]; then
  # only task codes (S7-04b, from the branch name or the title): a title that merely mentions "S8" is not a PR of S8
  for sp in $(printf '%s' "$meta" | grep -oiE 'S[0-9]+-[0-9]+' | sed -E 's/-.*//' | tr '[:lower:]' '[:upper:]' | sort -u); do
    [ -e "$main/.cook2/prep/$sp" ] && fail+=("sprint $sp đang ở chế độ chuẩn bị (chỉ brainstorm và kế hoạch), chưa được merge tới khi cổng sprint trước xanh")
  done
else fail+=("không đọc được nhánh/tiêu đề của PR để kiểm chế độ chuẩn bị (fail-closed)"); fi
# Full OpenCode (COOK2_FULL_OC=1, set by oc-backend.sh) merges like any run (owner 27/11/2026: auto merge for the whole project, R2/R3 included):
# the same gates apply (--reviewed <sha>, the [security-review <sha7>] comment, full test run); the PR carries owner-spot-check.
# --auto R3 accepts only a full run: the fast tier tests only what the changed files reach (two-tier CI, owner
# decision 10/11/2026), and web-only/docs runs skip the backend. A result without a mode predates the tiers and
# is full when it lists a test step.
need_full=$([ "$MODE" = auto ] && [ "$ALLOW" = R3 ] && echo 1)
# <sha> [tree]: a local CI result file for this commit with ok=true (full mode for --auto R3). With "tree" (the
# result of ANOTHER commit with the same tree): only fast or full, since a docs/web-only verdict was decided from
# that commit's own diff against an older dev, which may not match this head's diff.
ci_green() {
  local f="$main/.cook/local-ci/$1.json"
  [ -f "$f" ] && python3 -c 'import json,sys
d=json.load(open(sys.argv[1])); m=d.get("mode")
if m not in ("full","task","fast","web-only","docs"): m="full" if "test" in (d.get("steps") or {}) else "docs"
ok = d.get("ok") is True and (not sys.argv[2] or m=="full") and (not sys.argv[3] or m in ("full","fast"))
sys.exit(0 if ok else 1)' "$f" "$need_full" "${2:-}"
}
git fetch -q origin "$BASE" "pull/$PR/head" 2>/dev/null || true # the head must be local to compare trees
tree=$(git rev-parse --verify -q "$head^{tree}" 2>/dev/null || true)
# No local CI per PR (owner decision 10/11/2026; since 10/12/2026 a phase runs no Docker check either): a PR merges
# on review; the light task gate runs once per task (task-gate.sh, red = that task red) and the heavy suite once per sprint (sprint-gate.sh, red = the sprint stays open; no freeze since 07/12/2026).
# COOK_CI_PER_PR=1 restores the per-PR check below. One case always needs it: a collapsed stack (--collapsed skips the reviewed-content check, so the tip's tree-equal green run is what
# proves the squashed content; cook-stack-merge.sh asks for it).
if [ -n "$NO_CI" ] || { [ -z "${COOK_CI_PER_PR:-}" ] && [ -z "$COLLAPSED" ]; }; then
  :
elif ci_green "$head"; then
  :
else
  # Same CONTENT already tested under another commit (stack tip, merge commit, re-push): still a green run.
  covered=""
  if [ -n "$tree" ]; then
    for f in $(ls -t "$main"/.cook/local-ci/*.json 2>/dev/null | head -200); do
      s=$(basename "$f" .json)
      [ "$s" != "$head" ] || continue
      [ "$(git rev-parse --verify -q "$s^{tree}" 2>/dev/null)" = "$tree" ] && ci_green "$s" tree && { covered=$s; break; }
    done
  fi
  if [ -z "$covered" ]; then
    lci="$main/.cook/local-ci/$head.json"
    if [ ! -f "$lci" ]; then
      fail+=("chưa chạy test trên máy cho ${head:0:7} (và không có lượt xanh nào cùng nội dung): scripts/cook-local-ci.sh $PR")
    else
      fail+=("test trên máy ${head:0:7} không xanh${need_full:+ hoặc chưa chạy đủ (--auto R3 cần chế độ full: COOK_CI_FULL=1 scripts/cook-local-ci.sh $PR)}: $(cat "$lci")")
    fi
  else
    echo "CI: nội dung ${head:0:7} đã được test xanh ở ${covered:0:7} (cùng cây)" >&2
  fi
fi

owner=${repo%/*} name=${repo#*/}
open_threads=$(gh api graphql -f query="query{repository(owner:\"$owner\",name:\"$name\"){pullRequest(number:$PR){reviewThreads(first:100){nodes{isResolved}}}}}" \
  --jq '[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length' 2>/dev/null) || open_threads="?"
[ "$open_threads" = "0" ] || fail+=("luồng nhận xét chưa resolve: $open_threads")

# Re-grade now with the base branch's classifier against the PR head.
git fetch -q origin "$BASE" "pull/$PR/head" 2>/dev/null || fail+=("git fetch thất bại")
if [ -n "$TRIAL_BASE" ]; then   # a trial PR may not touch trusted workflow/gate/classifier code (its tooling is the pinned commit)
  touched=$(git diff --name-only --no-renames "origin/$BASE...$head" 2>/dev/null | grep -E "$PROTECTED_RE" | head -3 | tr '\n' ' ')
  [ -z "$touched" ] || fail+=("PR chạm mã quy trình/cổng được bảo vệ (protected): $touched")
fi
tmp=$(mktemp -d); trap 'git worktree remove --force "$tmp/wt" >/dev/null 2>&1; rm -rf "$tmp"' EXIT
level="?" owner_only="?"
if git worktree add -q --detach "$tmp/wt" "$head" 2>/dev/null && git show "$TRUST:.github/scripts/pr_risk.py" > "$tmp/pr_risk.py"; then
  read -r level owner_only < <( cd "$tmp/wt" && python3 "$tmp/pr_risk.py" "origin/$BASE" 2>/dev/null \
    | python3 -c 'import json,sys;d=json.load(sys.stdin);print(d["level"], {True:"yes",False:"no"}.get(d.get("owner_only"),"?"))' ) \
    || { level="?"; owner_only="?"; }
fi
[ "$level" != "?" ] || fail+=("không phân loại lại được")
if [ "$MODE" = auto ]; then
  rank() { case "$1" in R0) echo 0;; R1) echo 1;; R2) echo 2;; R3) echo 3;; *) echo 9;; esac; }
  [ "$(rank "$level")" -le "$(rank "$ALLOW")" ] || fail+=("mức hiện tại $level > cho phép $ALLOW")
  if [ "$ALLOW" = R3 ]; then
    # Full auto (owner decision 10/11/2026): needs-owner and pr_risk owner_only no longer block. Every PR that
    # would have waited for the owner merges here behind review and a clean security review; finish.sh and
    # merge-pr.sh label it owner-spot-check on this NOTE (or needs-owner), and release-digest.sh lists it.
    [ "$owner_only" = no ] || echo "NOTE #$PR owner_only=yes: merged under full auto, owner reads it afterwards" >&2
    if [ -n "$COLLAPSED" ]; then
      : # each member of the stack passed this gate with its own --reviewed SHA in cook-stack-merge.sh's pre-flight
    elif [ -z "$REVIEWED" ]; then
      fail+=("--auto R3 cần --reviewed <sha>")
    else
      # A comment whose FIRST line is exactly the marker for the reviewed SHA and which concludes clean.
      gh pr view "$PR" --json comments --jq '[.comments[].body]' 2>/dev/null | python3 -c '
import json, re, sys
want = "[security-review %s]" % sys.argv[1]
ok = any(b.strip().splitlines()[:1] == [want] and re.search(r"(?m)^Kết luận: sạch\s*$", b) for b in json.load(sys.stdin) if b.strip())
sys.exit(0 if ok else 1)' "${REVIEWED:0:7}" \
        || fail+=("chưa có security review sạch cho ${REVIEWED:0:7}: cần comment có dòng đầu đúng dấu của SHA này và dòng 'Kết luận: sạch'")
    fi
  else
    case ",$labels," in *",needs-owner,"*) fail+=("có nhãn needs-owner: tự merge qua --auto R3 (review high + security review sạch)");; esac
  fi
fi

if [ -n "$COLLAPSED" ]; then
  : # increments were verified one by one by cook-stack-merge.sh before the children were merged in
elif [ -n "$REVIEWED" ] && [ "$REVIEWED" != "$head" ]; then
  if [ -n "$tree" ] && [ "$(git rev-parse --verify -q "$REVIEWED^{tree}" 2>/dev/null)" = "$tree" ]; then
    : # identical content to the reviewed commit
  elif ! git merge-base --is-ancestor "$REVIEWED" "$head" 2>/dev/null; then
    fail+=("head không chứa commit đã review ${REVIEWED:0:7}")
  elif ! synced=$(git merge-base "$head" "origin/$BASE" 2>/dev/null) || ! expected=$(git merge-tree --write-tree "$REVIEWED" "$synced" 2>/dev/null); then
    fail+=("SHA đã review ${REVIEWED:0:7} không merge sạch với dev (cần review lại)")
  elif [ "$(printf '%s\n' "$expected" | head -1)" != "$(git rev-parse "$head^{tree}")" ]; then
    fail+=("head có thay đổi ngoài bản đã review ${REVIEWED:0:7} + merge dev (cần review lại)")
  fi
fi

if [ ${#fail[@]} -eq 0 ]; then echo "OK #$PR $level ${head:0:7}"; exit 0; fi
echo "FAIL #$PR ($level ${head:0:7}):"; printf -- '- %s\n' "${fail[@]}"; exit 1
