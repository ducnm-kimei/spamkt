#!/usr/bin/env bash
# Mark a task `done` the moment its task gate is green (ported from workshopman-crm, 24/11/2026): a green gate is the
# definition of done, so no row stays `in_progress` for a leader to fix later and no lane reopens the task.
#   scripts/workflow-stable/mark-done.sh <task> <gate sha>     # task-gate.sh calls this on green; record-done.sh too; idempotent
# 1. writes the done mark <main>/.cook2/done/<task> ("<sha> <iso time>"): cook2-lanes.sh spawn/claim and cook2-runner.sh
#    refuse a task with this mark, so no new session starts for it while the table PR is on its way;
# 2. sets the task's status cell in docs/plan/tasks/<sprint>.md to `done` on a fresh branch docs/<task>-done from
#    origin/$COOK2_BASE (a worktree in a temp dir; the caller's checkout is never touched);
# 3. opens the docs PR (labels cook2-trial, process) and merges it through scripts/merge-pr.sh --auto R1 (docs only:
#    pr_risk.py grades it R0). A failure leaves the PR open and exits 1; the done mark stays.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
T=${1:?usage: mark-done.sh <task> <gate sha>}; SHA=${2:?usage: mark-done.sh <task> <gate sha>}
[[ "$T" =~ ^S[0-9]+-[0-9]+[a-z]?$ ]] || { echo "mark-done: bad task id '$T'" >&2; exit 2; }
cook2_trial_forbid "mark-done.sh (done mark on dev)" "$T"
main=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
mkdir -p "$main/.cook2/done"
[ -s "$main/.cook2/done/$T" ] || echo "$SHA $(date -u +%FT%TZ)" > "$main/.cook2/done/$T"
# The task is finished: make every progress record say so, so no leader reads a stale `needs_owner`/PR and no runner parks
# for nothing. state.json of the task's own worktree and of its archived lane state (<main>/.cook2/lanes/<T>-state/) get
# step=merged, no PR and a note; the claim is left to record-done.sh. Best effort, never fails the mark.
for sf in "$main/.cook2/lanes/$T-state/state.json" "$(dirname "$main")/$(basename "$main")-cook2-$(echo "$T" | tr 'A-Z' 'a-z')/.cook2/$T/state.json"; do
  [ -f "$sf" ] || continue
  python3 -I - "$sf" "$SHA" <<'PY' 2>/dev/null || true
import json, sys, datetime
p, sha = sys.argv[1:3]
s = json.load(open(p, encoding="utf-8"))
s.update(step="merged", pr=None, note="Xong: cổng task xanh trên dev %s, dòng bảng đã ghi done. Không còn việc chờ chủ dự án." % sha[:7],
         updated_at=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
s.pop("step_before_owner", None)
import os
json.dump(s, open(p + ".tmp", "w", encoding="utf-8"), ensure_ascii=False)
os.replace(p + ".tmp", p)
PY
done
SPR=${T%%-*}; FILE="docs/plan/tasks/$SPR.md"; BR="docs/$T-done"
git fetch -q origin "$COOK2_BASE" || { echo "mark-done: fetch failed"; exit 1; }
git show "origin/$COOK2_BASE:$FILE" 2>/dev/null | grep -qE "^\| $T \| .*\| *done( |\(|\|)" && { echo "mark-done: $T already done in the table"; exit 0; }
existing=$(gh pr list --state open --head "$BR" --json number --jq '.[0].number // empty' 2>/dev/null)
if [ -n "$existing" ]; then   # left open by an earlier run (gate refused, conflict): merge it now, or report failure
  ( cd "$main" && cook2_timeout 300 scripts/merge-pr.sh "$existing" --auto R1 --reviewed "$(gh pr view "$existing" --json headRefOid --jq .headRefOid)" 2>&1 | tail -3 ) \
    && { echo "mark-done: $T marked done (PR #$existing)"; exit 0; }
  echo "mark-done: PR #$existing for $T is open and could not be merged (conflict or gate): fix it by hand"; exit 1
fi
WT=$(mktemp -d); rmdir "$WT"
trap 'git -C "$main" worktree remove --force "$WT" >/dev/null 2>&1; rm -rf "$WT"; git -C "$main" branch -D "$BR" >/dev/null 2>&1' EXIT
git -C "$main" worktree add -q -B "$BR" "$WT" "origin/$COOK2_BASE" || exit 1
python3 -I - "$WT/$FILE" "$T" <<'PY' || { echo "mark-done: row for $T not found in $FILE (done mark written anyway)"; exit 1; }
import re, sys
path, task = sys.argv[1:3]
lines = open(path, encoding="utf-8").read().split("\n")
for i, l in enumerate(lines):
    if re.match(r"^\| %s \|" % re.escape(task), l):
        cells = l.rstrip().rstrip("|").split("|")
        if cells[-1].strip().startswith("done"):
            sys.exit(0)
        cells[-1] = " done "
        lines[i] = "|".join(cells) + "|"
        open(path, "w", encoding="utf-8").write("\n".join(lines))
        sys.exit(0)
sys.exit(3)
PY
cd "$WT" || exit 1
git diff --quiet && { echo "mark-done: nothing to change"; exit 0; }
# The task's merged PRs, for the title (same shape as the rows marked by hand: "docs(S6-05): mark S6-05 done (#1099, #1103)").
prs=$(gh pr list --state merged --base "$COOK2_BASE" --search "$T in:title" --limit 30 --json number,title \
  --jq ".[] | select(.title | test(\"(^|[^0-9A-Za-z-])${T}[a-z]?([^0-9A-Za-z]|\$)\")) | select(.title | test(\"mark $T done\") | not) | .number" 2>/dev/null \
  | sort -n | sed 's/^/#/' | paste -sd, - | sed 's/,/, /g')
title="docs($T): mark $T done${prs:+ ($prs)}"
git add "$FILE" && git commit -q -m "$title

Task gate green on $COOK2_BASE ${SHA:0:7} (scripts/workflow-stable/mark-done.sh).

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" && git push -q origin "HEAD:refs/heads/$BR" || { echo "mark-done: push failed"; exit 1; }
body=$(mktemp)
cat > "$body" <<MD
## Mô tả

Ghi $T là \`done\` vì cổng task đã xanh (\`${SHA:0:7}\` trên \`$COOK2_BASE\`). Việc này do \`task-gate.sh\` tự làm khi cổng xanh (\`scripts/workflow-stable/mark-done.sh\`), để không ai phải nhớ sửa bảng và để luồng tự động không mở lại task đã xong.

Task: $T · Quy mô: 1 file, 1 dòng.

## Đối chiếu tiêu chí

- [x] Cổng task xanh: \`task-gate.sh\` thoát 0 trên \`${SHA:0:7}\`
- [x] Chỉ đổi cột "Trạng thái" của đúng dòng $T trong \`$FILE\`

## Cần chủ dự án quyết

Không có.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
MD
pr=$(gh pr create --base "$COOK2_BASE" --head "$BR" --title "$title" --body-file "$body" --label cook2-trial --label process 2>/dev/null | grep -oE '[0-9]+$')
[ -n "$pr" ] || pr=$(gh pr create --base "$COOK2_BASE" --head "$BR" --title "$title" --body-file "$body" --label cook2-trial 2>/dev/null | grep -oE '[0-9]+$')
rm -f "$body"
[ -n "$pr" ] || { echo "mark-done: gh pr create failed"; exit 1; }
head=$(git rev-parse HEAD)
( cd "$main" && cook2_timeout 300 scripts/merge-pr.sh "$pr" --auto R1 --reviewed "$head" 2>&1 | tail -3 ) || { echo "mark-done: PR #$pr left open"; exit 1; }
echo "mark-done: $T marked done (PR #$pr)"
