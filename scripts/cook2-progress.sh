#!/usr/bin/env bash
# Progress log and phone notices of cook2 (.claude/skills/workflow-stable/SKILL.md §11). Never stops cook2: always exit 0.
#
#   scripts/cook2-progress.sh event  <target> "<phase>: <việc vừa xong>"
#   scripts/cook2-progress.sh pr     <target> <PR> opened|ready|needs-owner|mergeable|fixing|merged|blocked
#   scripts/cook2-progress.sh status <target>
#
# event and pr also regenerate .cook2/<target>/sprint-report.md (scripts/workflow-stable/sprint-report.py, SKILL.md §5),
# the one file a new session reads to resume.
#
# Events go to .cook2/<target>/progress.log (date + time). Notices never carry PR titles, customer data or
# secrets: only PR number, size and risk level. Kept apart from the old /cook (.cook/, cook-status issue).
set -u
cmd=${1:-} TARGET=${2:-}
[ -n "$cmd" ] && [ -n "$TARGET" ] || { echo "usage: cook2-progress.sh event|pr|status <target> ..."; exit 0; }
cd "$(git rev-parse --show-toplevel 2>/dev/null)" 2>/dev/null || exit 0
D=".cook2/$TARGET"
mkdir -p "$D" 2>/dev/null || exit 0
LOG="$D/progress.log"
stamp() { date '+%Y-%m-%d %H:%M'; }
notify() {
  if command -v osascript >/dev/null 2>&1; then
    osascript -e "display notification \"${1//\"/\'}\" with title \"cook2 $TARGET\"" >/dev/null 2>&1
  elif command -v notify-send >/dev/null 2>&1 && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    notify-send "cook2 $TARGET" "$1" >/dev/null 2>&1
  fi
  return 0
}

case "$cmd" in
  event)
    msg=${3:-}
    [ -n "$msg" ] || exit 0
    printf '%s %s\n' "$(stamp)" "$msg" >> "$LOG"
    notify "$msg"
    ;;
  pr)
    pr=${3:-} what=${4:-}
    [[ "$pr" =~ ^[0-9]+$ ]] || exit 0
    # One notice per PR and event: a resumed session must not repeat it.
    sent="$D/notified"
    if grep -qx "$pr $what" "$sent" 2>/dev/null; then exit 0; fi
    info=$(gh pr view "$pr" --json url,additions,deletions,changedFiles,labels \
      --jq '"\(.url)|\(.changedFiles)|\(.additions)|\(.deletions)|\([.labels[].name|select(startswith("risk:"))]|join(","))"' 2>/dev/null)
    IFS='|' read -r url files add del risk <<< "${info:-||||}"
    size="${files:-?} file, +${add:-?}/−${del:-?}${risk:+, ${risk#risk:}}"
    case "$what" in
      opened) msg="PR #$pr mới mở ($size)" ;;
      ready) msg="Cần review PR #$pr ($size). Kiểm chứng xanh, review sạch" ;;
      needs-owner) msg="PR #$pr chờ bạn duyệt và merge ($size)" ;;
      mergeable) msg="PR #$pr đủ điều kiện merge ($size)" ;;
      fixing) msg="PR #$pr đang sửa theo review ($size)" ;;
      merged) msg="PR #$pr đã merge ($size)" ;;
      blocked) msg="PR #$pr bị chặn, cần bạn xem ($size)" ;;
      *) exit 0 ;;
    esac
    printf '%s [pr] #%s %s\n' "$(stamp)" "$pr" "$what" >> "$LOG"
    printf '%s %s\n' "$pr" "$what" >> "$sent"
    notify "$msg${url:+ $url}"
    ;;
  status)
    echo "== state ($D/state.json)"
    if [ -f "$D/state.json" ]; then
      python3 -c 'import json,sys
s=json.load(open(sys.argv[1]))
for k in ("target","mode","task","phase","step","pr","fix_rounds","complexity","plan_model","updated_at"):
    print(f"  {k}: {s.get(k)}")
q=s.get("queue") or {}
if q: print("  queue: " + ", ".join(f"{t}={v}" for t,v in q.items()))' "$D/state.json" 2>/dev/null || cat "$D/state.json"
    else
      echo "  (chưa có)"
    fi
    echo "== 15 sự kiện gần nhất"
    tail -n 15 "$LOG" 2>/dev/null || echo "  (chưa có)"
    echo "== PR cook2-trial đang mở"
    gh pr list --label cook2-trial --state open --json number,headRefName,baseRefName,labels \
      --jq '.[] | "  #\(.number) \(.headRefName) → \(.baseRefName) [\([.labels[].name]|join(","))]"' 2>/dev/null || echo "  (không đọc được GitHub)"
    if [ -f "$D/runner/jev-status.json" ]; then
      echo "== Jev ($D/runner/jev-status.json)"
      python3 -c 'import json,sys
s=json.load(open(sys.argv[1]))
a=s.get("attention") or {}
print("  status: %s" % s.get("status"))
if a.get("detail"): print("  CẦN BẠN: %s (chi tiết: .cook2/jev-attention.md của checkout chính)" % a["detail"])' \
        "$D/runner/jev-status.json" 2>/dev/null || echo "  (không đọc được)"
    fi
    echo "== runner (8 dòng cuối)"
    tail -n 8 "$D/runner/runner.log" 2>/dev/null || echo "  (chưa có)"
    ;;
esac
# In the background: gh may take up to 25 s and must not hold up the session's turn.
case "$cmd" in event|pr) (python3 scripts/workflow-stable/sprint-report.py "$TARGET" </dev/null >/dev/null 2>&1 &) ;; esac
exit 0
