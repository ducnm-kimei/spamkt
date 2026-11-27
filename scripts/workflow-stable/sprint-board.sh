#!/usr/bin/env bash
# Sprint board + stall watchdog (ported from workshopman-crm, 24/11/2026).
#   scripts/workflow-stable/sprint-board.sh <S6|auto> [--heal]
# Writes <main>/.cook2/boards/<sprint>.md (one line per lane, rebuilt from state.json + claims + live processes, never from
# memory) so the sprint leader reads ONE small file instead of every lane's handoff. Statuses:
#   chạy           runner alive
#   chậm?          runner alive but state.json untouched for COOK2_BOARD_SLOW_MIN (default 60) minutes: look, never auto-fixed
#   chỉ-phiên      runner dead, a Claude session still works (finishes this phase, then nobody continues): AT RISK
#   TREO           runner dead, no working session, not paused, not waiting for the owner: HUNG
#   chờ-chủ        claim says needs_owner/blocked: the owner decides
#   đã-báo         claim says done/stopped, the leader has not recorded it yet
#   khởi-động      a runner process without its lock yet (queued for a slot), a task gate waiting, or the worktree changed < 15 min ago
#   tạm-dừng       listed in .cook2/paused.json (cook2-account.sh pause): the owner resumes it
# --heal restarts every TREO lane (restart-runner.sh) once its state.json has been quiet for COOK2_BOARD_HEAL_MIN (default 10)
# minutes. A hung leader is only reported: restarting it costs a new leader session, so the owner decides.
# `auto` runs every sprint that has a cook2 worktree (for a cron: */10 * * * * .../sprint-board.sh auto --heal).
set -uo pipefail
T=${1:?usage: sprint-board.sh <S6|auto> [--heal]}; HEAL=0; [ "${2:-}" = "--heal" ] && HEAL=1
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/../cook2-lib.sh"
MAIN=$(cook_main); PREFIX=$(cook2_wt_prefix)
SLOW=${COOK2_BOARD_SLOW_MIN:-60}; QUIET=${COOK2_BOARD_HEAL_MIN:-10}
mkdir -p "$MAIN/.cook2/boards" "$MAIN/.cook2/lanes"
if command -v flock >/dev/null 2>&1; then exec 9>"$MAIN/.cook2/boards/.lock-$T"; flock -n 9 || exit 0; fi
if [ "$T" = auto ]; then
  for w in "$PREFIX"s[0-9]*; do [ -d "$w" ] || continue; n=$(cook2_target_of "$w"); echo "${n%%-*}"; done | sort -u | while read -r s; do
    cook2_is_sprint "$s" && "$0" "$s" $([ "$HEAL" = 1 ] && echo --heal) 9>&- </dev/null; done
  exit 0
fi
cook2_is_sprint "$T" || { echo "sprint must look like S6 or auto" >&2; exit 2; }

alive() { [ -n "$(cook2_runner_pid "$1")" ]; }
# every non-stopped session as "<state>\t<cwd>" over all accounts (fail closed: an unreadable list counts as busy below)
SESS=$(for cfg in $(cook_account_dirs); do
  CLAUDE_CONFIG_DIR=$cfg claude agents --json --all 2>/dev/null | python3 -I -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception: print("UNREADABLE"); d=[]
for s in d:
    if s.get("state")!="stopped": print("%s\t%s" % (s.get("state") or "-", s.get("cwd") or "-"))'
done)
working_in() { # $1 worktree: a session there that is not done (working, or blocked on a prompt)
  grep -q '^UNREADABLE' <<<"$SESS" && return 0
  awk -F'\t' -v w="$1" '($2==w || index($2, w "/")==1) && $1!="done" {f=1} END {exit !f}' <<<"$SESS"
}
paused() { python3 -I -c '
import json,sys
try: d=json.load(open(sys.argv[2]))
except Exception: d=[]
sys.exit(0 if any(r.get("target")==sys.argv[1] for r in d) else 1)' "$1" "$MAIN/.cook2/paused.json"; }
state_info() { # "<task> <phase> <step> <pr> <age_minutes>" from state.json
  python3 -I -c '
import json,sys,datetime
try: d=json.load(open(sys.argv[1]))
except Exception: print("- - - - -1"); sys.exit()
try:
    u=datetime.datetime.fromisoformat(str(d.get("updated_at")).replace("Z","+00:00")); u=u.astimezone()
    age=int((datetime.datetime.now().astimezone()-u).total_seconds()/60)
except Exception: age=-1
print(d.get("task") or "-", d.get("phase") or "-", d.get("step") or "-", d.get("pr") or "-", age)' "$1"; }

OUT="$MAIN/.cook2/boards/$T.md"; TMP=$(mktemp); HUNG=()
{
  echo "# Board $T ($(date '+%Y-%m-%d %H:%M')): dựng lại từ state.json, claim và tiến trình thật; không sửa tay"
  lw=$(cook2_wt "$T")
  [ -d "$lw" ] && echo "- leader $T: $(alive "$T" && echo chạy || echo "KHÔNG CÓ RUNNER (chủ dự án quyết định chạy lại: scripts/workflow-stable/restart-runner.sh $T)")"
  echo; echo "| Lane | Trạng thái | Phase | Bước | PR | Im (phút) | Ghi chú |"; echo "| --- | --- | --- | --- | --- | --- | --- |"
  for w in "$PREFIX$(cook_lower "$T")"-*; do
    [ -d "$w" ] || continue; t=$(cook2_target_of "$w"); cook2_is_task "$t" || continue
    "$HERE/finished.sh" task "$t" >/dev/null 2>&1 && continue
    read -r task phase step pr age <<<"$(state_info "$w/.cook2/$t/state.json")"
    [ "$task" = "-" ] && continue
    cs=$(cat "$MAIN/.cook2/claims/$t/status" 2>/dev/null); note=""
    if alive "$t"; then st=chạy; [ "$age" -ge "$SLOW" ] && { st="chậm?"; note="runner sống nhưng state.json im $age phút"; }
    elif [ "$cs" = needs_owner ] || [ "$cs" = blocked ]; then st="chờ-chủ"; note="claim: $cs"
    elif [ "$cs" = "done" ] || [ "$cs" = stopped ]; then st="đã-báo"; note="claim: $cs, chờ leader ghi bảng task"
    elif pgrep -f "cook2-runner\.sh $t( |\$)" >/dev/null 2>&1 || pgrep -f "workflow-stable/task-gate\.sh $t( |\$)" >/dev/null 2>&1 \
         || find "$w/.git" -maxdepth 0 -mmin -15 2>/dev/null | grep -q .; then st="khởi-động"; note="đang xếp chỗ/cổng task/vừa chạm"
    elif paused "$t"; then st="tạm-dừng"
    elif working_in "$w"; then st="chỉ-phiên"; note="runner chết, phiên còn làm: xong phase sẽ không ai nối"
    else st=TREO; note="không runner, không phiên làm việc"; [ "$age" -ge "$QUIET" ] && HUNG+=("$t"); fi
    echo "| $t | $st | $phase | $step | $pr | $age | $note |"
  done
} > "$TMP"
mv "$TMP" "$OUT"

for t in ${HUNG[@]+"${HUNG[@]}"}; do
  echo "$(date '+%F %T') sprint-board: $T lane $t TREO" >> "$MAIN/.cook2/lanes/board.log"
  # only lanes a lane runner made (.cook2/<task>/lane-of): a single-task run of the owner is never restarted
  [ -f "$(cook2_wt "$t")/.cook2/$t/lane-of" ] || continue
  if [ "$HEAL" = 1 ] && ! pgrep -f "restart-runner\.sh $t( |\$)" >/dev/null 2>&1; then
    echo "$(date '+%F %T') sprint-board: restarting $t" >> "$MAIN/.cook2/lanes/board.log"
    ( cd "$MAIN" && nohup perl -MPOSIX -e 'setsid; exec @ARGV' "$HERE/restart-runner.sh" "$t" </dev/null >>"$MAIN/.cook2/lanes/board.log" 2>&1 9>&- & )
  fi
done
cat "$OUT"
