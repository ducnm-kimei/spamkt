#!/usr/bin/env bash
# A red task gate whose failures are not the lane's own code (owner rule 11/12/2026): the lane reports it to its leader
# (`cook2-lanes.sh result <task> needs_fix "<failing tests, log>"`, event FIX), and the leader opens ONE fix task in the
# SAME sprint as the blocked task, whatever sprint the failing code came from. The blocked tasks wait for it (no respawn,
# no leader wake for their RED); once the fix task is done (green task gate), leader-tick emits RERUN <task> and the
# leader's runner reopens each blocked lane, which runs its task gate again.
#   scripts/workflow-stable/fix-task.sh new  "<title>" "<what failed: tests, log path, suspected cause>" <blocked task>... [--risk R2] [--merge auto|owner]
#   scripts/workflow-stable/fix-task.sh join <fix task> <blocked task>...    # the same failure is already being fixed: only wait for it
#   scripts/workflow-stable/fix-task.sh list                                 # blocked tasks and the fix task each waits for
#   scripts/workflow-stable/fix-task.sh rerun <task> [auto|owner]            # RERUN: drop the wait, reopen the lane (it runs its gate again)
#   scripts/workflow-stable/fix-task.sh cancel <task>...                     # the fix task was dropped: stop waiting
# new: picks the next free id of the sprint (S15-16), adds its row (todo, no dependency) and a section with the failure to
#      docs/plan/tasks/<sprint>.md through a docs PR merged like mark-done.sh (--auto R1), writes the wait marks
#      <main>/.cook2/waits/<blocked task> ("<fix task>") and spawns the fix lane when a slot is free (else the SLOT event offers it).
# Prints the fix task id on its last line. Exit 0 ok, 1 failure (nothing half-done is left without a message), 2 usage.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
main=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
WAITS="$main/.cook2/waits"; mkdir -p "$WAITS"
usage() { sed -n '7,11p' "$0" >&2; exit 2; }
is_task() { [[ "$1" =~ ^S[0-9]+-[0-9]+[a-z]?$ ]]; }
wait_on() { # $1 fix task, rest blocked tasks
  local f=$1 t; shift
  for t in "$@"; do is_task "$t" || { echo "fix-task: bad task id '$t'" >&2; exit 2; }; printf '%s\n' "$f" > "$WAITS/$t"; echo "fix-task: $t waits for $f"; done
}
case "${1:-}" in
  list)
    for w in "$WAITS"/*; do [ -e "$w" ] && echo "$(basename "$w") -> $(cat "$w")"; done; exit 0 ;;
  join)
    f=${2:-}; is_task "$f" || usage; shift 2; [ $# -gt 0 ] || usage
    wait_on "$f" "$@"; echo "$f"; exit 0 ;;
  rerun)
    t=${2:-}; is_task "$t" || usage
    rm -f "$WAITS/$t"
    LANES="$COOK2_HELPERS/../cook2-lanes.sh"
    wt=$(cook2_wt "$t"); st="$wt/.cook2/$t/state.json"
    p=$(cat "$wt/.cook2/$t/runner/lock/pid" 2>/dev/null)
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
      step=$(python3 -I -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("step") or "")
except Exception: print("")' "$st" 2>/dev/null)
      case "$step" in
        needs_owner|blocked)
          # A single-task runner parks at needs_owner/blocked instead of closing its lane; the task gate never reruns
          # by itself. Restore the step before that wait and restart the runner, so the gate actually runs again.
          python3 -I - "$st" <<'PYSTATE' || { echo "fix-task: cannot update $st" >&2; exit 1; }
import datetime as dt, json, os, sys
p = sys.argv[1]
try:
    with open(p, encoding="utf-8") as fh:
        s = json.load(fh)
    if not isinstance(s, dict):
        s = {}
except (OSError, ValueError):
    s = {}
prev = s.get("step_before_owner")
if not prev or prev in ("needs_owner", "blocked"):
    prev = "merged"
s["step"] = prev
s.pop("step_before_owner", None)
s.pop("task_gate_red", None)
s["updated_at"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
with open(p + ".tmp", "w", encoding="utf-8") as fh:
    json.dump(s, fh, ensure_ascii=False)
os.replace(p + ".tmp", p)
PYSTATE
          "$COOK2_HELPERS/restart-runner.sh" "$t" --when-idle 2>&1 | tail -1
          exit "${PIPESTATUS[0]}" ;;
        *) echo "fix-task: lane $t is running: it runs its gate itself"; exit 0 ;;
      esac
    fi
    bash "$COOK2_HELPERS/finished.sh" task "$t" >/dev/null 2>&1 && { echo "fix-task: $t is already done"; exit 0; }
    "$LANES" release "$t" >/dev/null 2>&1
    "$LANES" spawn "$t" "${t%%-*}" "${3:-auto}" 2>&1 | tail -1; exit "${PIPESTATUS[0]}" ;;
  cancel)   # the fix task was dropped: the blocked tasks stop waiting (their RED/FIX reach the leader again)
    shift; [ $# -gt 0 ] || usage
    for t in "$@"; do is_task "$t" || usage; rm -f "$WAITS/$t" && echo "fix-task: $t no longer waits"; done; exit 0 ;;
  new) shift ;;
  *) usage ;;
esac
TITLE=${1:-}; WHY=${2:-}; shift 2 2>/dev/null || usage
[ -n "$TITLE" ] && [ -n "$WHY" ] || usage
RISK=R2 MERGE=auto; BLOCKED=()
while [ $# -gt 0 ]; do
  case "$1" in
    --risk) RISK=${2:?}; shift 2 ;;
    --merge) MERGE=${2:?}; shift 2 ;;
    *) is_task "$1" || { echo "fix-task: bad task id '$1'" >&2; exit 2; }; BLOCKED+=("$1"); shift ;;
  esac
done
[ "${#BLOCKED[@]}" -gt 0 ] || usage
[[ "$RISK" =~ ^R[0-3]$ ]] || { echo "fix-task: risk must be R0..R3" >&2; exit 2; }
SPR=${BLOCKED[0]%%-*}
for t in "${BLOCKED[@]}"; do [ "${t%%-*}" = "$SPR" ] || { echo "fix-task: blocked tasks of one call must share a sprint (one fix task per sprint)" >&2; exit 2; }; done
FILE="docs/plan/tasks/$SPR.md"
git -C "$main" fetch -q origin "$COOK2_BASE" || { echo "fix-task: fetch failed"; exit 1; }
WT=$(mktemp -d); rmdir "$WT"; BR=""
trap 'git -C "$main" worktree remove --force "$WT" >/dev/null 2>&1; rm -rf "$WT"; [ -n "$BR" ] && git -C "$main" branch -D "$BR" >/dev/null 2>&1' EXIT
git -C "$main" worktree add -q --detach "$WT" "origin/$COOK2_BASE" || exit 1
[ -f "$WT/$FILE" ] || { echo "fix-task: $FILE not on origin/$COOK2_BASE"; exit 1; }
# next id: one more than the highest number used in the table or any section of the sprint (ids are never reused)
FIX=$(python3 -I - "$WT/$FILE" "$SPR" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read(); s = sys.argv[2]
nums = [int(n) for n in re.findall(r"\b%s-(\d+)[a-z]?\b" % re.escape(s), text)]
print("%s-%02d" % (s, max(nums, default=0) + 1))
PY
)
is_task "$FIX" || { echo "fix-task: could not pick an id"; exit 1; }
BR="docs/$FIX-fix-task"
blocked_list=$(printf '%s, ' "${BLOCKED[@]}"); blocked_list=${blocked_list%, }
python3 -I - "$WT/$FILE" "$FIX" "$TITLE" "$RISK" "$WHY" "$blocked_list" <<'PY' || { echo "fix-task: task table not found in the file"; exit 1; }
import re, sys
path, fix, title, risk, why, blocked = sys.argv[1:7]
lines = open(path, encoding="utf-8").read().rstrip("\n").split("\n")
hdr = next((i for i, l in enumerate(lines) if re.match(r"^\| (ID|Task) \|", l)), None)
if hdr is None: sys.exit(3)
cols = [c.strip() for c in lines[hdr].strip().strip("|").split("|")]
last = hdr + 1
for i in range(hdr + 1, len(lines)):
    if lines[i].startswith("|"): last = i
    else: break
def cell(name):
    n = name.lower()
    if n in ("id",): return fix
    if n == "task": return "Sửa cổng task đỏ: %s (chặn %s)" % (title, blocked)
    if n.startswith("phụ thuộc"): return "—"
    if n.startswith("rủi ro"): return risk
    if n.startswith("độ phức tạp"): return "trung bình"
    if n.startswith("trạng thái"): return "todo"
    return "—"
lines.insert(last + 1, "| " + " | ".join(cell(c) for c in cols) + " |")
lines += ["", "## %s: sửa cổng task đỏ (%s)" % (fix, title), "",
          "**Lý do:** cổng task của %s đỏ vì lỗi không thuộc code của task đó; luồng chính mở task này để sửa (chủ dự án chốt 11/12/2026: lỗi thuộc sprint nào cũng sửa ở task mới trong chính sprint của task bị chặn)." % blocked, "",
          "**Lỗi:** %s" % why, "",
          "**Skill:** `systematic-debugging`, `test-driven-development`, `verification-before-completion`; thêm `tenant-data`/`zalo-channel` khi lỗi chạm vùng đó.", "",
          "**Phạm vi:** tìm nguyên nhân gốc (không sửa test cho xanh), sửa ở code gây lỗi; mỗi PR một nguyên nhân. Không làm việc của task bị chặn.", "",
          "**Tiêu chí xong:** các test trên xanh, cổng task của %s xanh; khi task này `done`, runner của luồng chính tự mở lại %s để chạy lại cổng." % (fix, blocked)]
open(path, "w", encoding="utf-8").write("\n".join(lines) + "\n")
PY
cd "$WT" || exit 1
git checkout -q -b "$BR"
title="docs($FIX): add fix task for the red task gate of $blocked_list"
git add "$FILE" && git commit -q -m "$title

$WHY

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" && git push -q origin "HEAD:refs/heads/$BR" || { echo "fix-task: push failed"; exit 1; }
body=$(mktemp)
cat > "$body" <<MD
## Mô tả

Thêm task sửa lỗi **$FIX** vào \`$FILE\`: cổng task của $blocked_list đỏ vì lỗi không thuộc code của task đó. Luồng chính mở task này trong chính sprint $SPR (\`scripts/workflow-stable/fix-task.sh\`); các task bị chặn chờ nó, xong thì chạy lại cổng.

Lỗi: $WHY

Quy mô: 1 file, 1 dòng bảng + 1 mục.

## Cần chủ dự án quyết

Không có.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
MD
pr=$(gh pr create --base "$COOK2_BASE" --head "$BR" --title "$title" --body-file "$body" --label cook2-trial --label process 2>/dev/null | grep -oE '[0-9]+$')
[ -n "$pr" ] || pr=$(gh pr create --base "$COOK2_BASE" --head "$BR" --title "$title" --body-file "$body" --label cook2-trial 2>/dev/null | grep -oE '[0-9]+$')
rm -f "$body"
[ -n "$pr" ] || { echo "fix-task: gh pr create failed (branch $BR pushed)"; exit 1; }
head=$(git rev-parse HEAD)
( cd "$main" && cook2_timeout 300 scripts/merge-pr.sh "$pr" --auto R1 --reviewed "$head" 2>&1 | tail -3 ) || { echo "fix-task: PR #$pr left open, merge it then run: fix-task.sh join $FIX ${BLOCKED[*]}"; exit 1; }
git -C "$main" fetch -q origin "$COOK2_BASE"
cd "$main" || exit 1
wait_on "$FIX" "${BLOCKED[@]}"
if "$COOK2_HELPERS/../cook2-lanes.sh" spawn "$FIX" "$SPR" "$MERGE" 2>&1 | tail -1; then :; else echo "fix-task: $FIX not spawned now (no free slot?): the SLOT event offers it"; fi
echo "$FIX"
