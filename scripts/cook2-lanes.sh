#!/usr/bin/env bash
# Parallel lanes for cook2/cook3/cook4 (ported from workshopman-crm, 24/11/2026): a sprint run (the leader, target S6)
# hands each task to its own task runner (a "lane", target S6-03), at most COOK2_MAX_PARALLEL task runners at a time
# (default 3; cook2-runner.sh enforces it too). The sprint runner itself is not counted: 3 lanes + 1 leader = 4 runners.
# Claims live in the MAIN checkout (.cook2/claims/<task>/, git-ignored) so every worktree sees the same set.
#
#   scripts/cook2-lanes.sh slots                      # "<live> <max> <free>" task runners of this repo, leader excluded
#   scripts/cook2-lanes.sh status [--line]            # owner report: lanes running, each with task, step, Remote Control
#   scripts/cook2-lanes.sh list                       # task  owner  status  alive  result
#   scripts/cook2-lanes.sh claim <task> <owner>       # atomic; exit 1 if a live runner holds it, 4 if the task is done
#   scripts/cook2-lanes.sh result <task> <status> [text]   # a lane reports: done|needs_owner|blocked|stopped
#   scripts/cook2-lanes.sh release <task>             # leader, after recording the result in the tasks table
#   scripts/cook2-lanes.sh spawn <task> <sprint> [auto|owner]   # claim + start `make cook2-bg T=<task>` as a lane
#   scripts/cook2-lanes.sh wait [seconds]             # block until a lane changes or the time passes ("changed"/"timeout")
#   scripts/cook2-lanes.sh reap                       # close lanes whose runner is dead (session, stack, worktree via
#                                                     # cook2-lane-close.sh); runners call it every ~10 minutes
#   scripts/cook2-lanes.sh idle-stop [minutes]        # stop (keep volumes) Compose stacks of this repo's cook2 worktrees
#                                                     # that no process uses and nothing (re)started for <minutes> (20)
#   scripts/cook2-lanes.sh heavy <cmd...>             # run a heavy command under the ONE machine-wide heavy lock shared
#                                                     # with workshopman-crm (scripts/cook-heavy.sh)
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/cook2-lib.sh"
MAIN=$(cook_main); [ -n "$MAIN" ] || exit 1
# Lanes always start on the repo's pinned Claude account, whatever the calling shell exports.
COOK2_LANE_OF=${COOK2_LANE_OF:-lanes} cook_account_apply || exit 1
CL="$MAIN/.cook2/claims"
MAX=${COOK2_MAX_PARALLEL:-3}
mkdir -p "$CL" "$MAIN/.cook2/lanes"

runner_alive() { [ -n "$(cook2_runner_pid "$1")" ]; }
# A runner whose only job left is its task gate (all PRs merged) is queued behind the ONE machine-wide heavy lock and
# does no work: it holds no slot, or three queued gates would stop every new task from starting.
gate_waiting() { pgrep -f "cook2-helpers/task-gate\.sh $1( |\$)" >/dev/null 2>&1; }
live_runners() {
  local pid t n=0
  while IFS=$'\t' read -r pid t; do
    [ -n "$t" ] || continue
    cook2_is_task "$t" || continue   # the sprint leader holds no slot
    gate_waiting "$t" || n=$((n + 1))
  done < <(cook2_runners)
  echo "$n"
}
finished() { bash "$HERE/cook2-helpers/finished.sh" task "$1"; }

cmd=${1:-}; shift || true
case "$cmd" in
  slots)
    live=$(live_runners); free=$((MAX - live)); [ $free -lt 0 ] && free=0
    echo "$live $MAX $free" ;;
  status)
    rows=()
    while IFS=$'\t' read -r pid tg; do
      [ -n "$tg" ] || continue
      w=$(cook2_wt "$tg")
      info=$(python3 -c 'import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: d={}
print("%s %s %s" % (d.get("task") or "-", d.get("phase") or "-", d.get("step") or "-"))' "$w/.cook2/$tg/state.json")
      read -r task phase step <<<"$info"
      kind=$(cook2_is_task "$tg" && echo "luồng phụ" || echo "luồng chính")
      gate_waiting "$tg" && step="chờ-cổng-task"
      rows+=("$tg|$kind|$task|$phase|$step|cook2-$tg")
    done < <(cook2_runners)
    n=0 waiting=0 leaders=0
    for r in ${rows[@]+"${rows[@]}"}; do case "$r" in *"|luồng chính|"*) leaders=$((leaders + 1)) ;; *"chờ-cổng-task"*) waiting=$((waiting + 1)) ;; *) n=$((n + 1)) ;; esac; done
    if [ "${1:-}" = "--line" ]; then
      printf 'Song song: %s/%s luồng task + %s luồng chính' "$n" "$MAX" "$leaders"; [ "$waiting" -gt 0 ] && printf ' (+%s chờ cổng task)' "$waiting"
      for r in ${rows[@]+"${rows[@]}"}; do IFS='|' read -r tg kind task phase step rc <<<"$r"; printf ' · %s (%s, %s)' "$task" "$step" "$rc"; done
      echo
    else
      echo "Đang chạy song song: $n/$MAX luồng task + $leaders luồng chính (luồng chính không giữ chỗ)$([ "$waiting" -gt 0 ] && echo " (+$waiting chờ cổng task, không giữ chỗ)")"
      for r in ${rows[@]+"${rows[@]}"}; do IFS='|' read -r tg kind task phase step rc <<<"$r"
        printf '  - %-8s %-11s task %-7s phase %-8s bước %-14s Remote Control: %s\n' "$tg" "$kind" "$task" "$phase" "$step" "$rc"; done
      w=$(find "$CL" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')
      [ "$w" -gt 0 ] && echo "  claim: $(ls "$CL" | tr '\n' ' ')"
    fi ;;
  list)
    for d in "$CL"/*/; do
      [ -d "$d" ] || continue
      t=$(basename "$d"); o=$(cat "$d/owner" 2>/dev/null)
      printf '%s\t%s\t%s\t%s\t%s\n' "$t" "$o" "$(cat "$d/status" 2>/dev/null || echo working)" \
        "$(runner_alive "$o" && echo alive || echo dead)" "$(cat "$d/result" 2>/dev/null)"
    done ;;
  claim)
    t=${1:?task}; o=${2:?owner}
    if finished "$t"; then echo "$t is done (green task gate mark or done row on origin)" >&2; exit 4; fi
    if ! mkdir "$CL/$t" 2>/dev/null; then
      cur=$(cat "$CL/$t/owner" 2>/dev/null)
      [ "$cur" = "$o" ] && exit 0
      if runner_alive "$cur" || [ -f "$CL/$t/status" ]; then echo "claimed by $cur" >&2; exit 1; fi
      rm -rf "${CL:?}/$t"; mkdir "$CL/$t" || exit 1     # stale claim of a dead runner that reported nothing
    fi
    echo "$o" > "$CL/$t/owner"; date -u +%FT%TZ > "$CL/$t/since" ;;
  result)
    t=${1:?task}; s=${2:?status}; shift 2
    case "$s" in done|needs_owner|blocked|stopped) ;; *) echo "status must be done|needs_owner|blocked|stopped" >&2; exit 2 ;; esac
    [ -d "$CL/$t" ] || { echo "no claim for $t" >&2; exit 1; }
    echo "$s" > "$CL/$t/status"; printf '%s\n' "$*" > "$CL/$t/result" ;;
  release)
    t=${1:?task}; cook2_is_task "$t" || { echo "release takes one task id (S6-03)" >&2; exit 2; }
    rm -rf "${CL:?}/$t" ;;
  spawn)
    t=${1:?task}; sp=${2:?sprint}; m=${3:-auto}
    cook2_is_task "$t" || { echo "spawn takes one task id (S6-03)" >&2; exit 2; }
    cook2_is_sprint "$sp" || { echo "spawn: sprint must look like S6" >&2; exit 2; }
    case "$m" in auto|owner) ;; *) echo "spawn: merge mode must be auto or owner" >&2; exit 2 ;; esac
    if finished "$t"; then echo "$t is done (green task gate mark or done row on origin): not spawning" >&2; exit 4; fi
    read -r live max free <<<"$("$0" slots)"
    [ "$free" -gt 0 ] || { echo "no free slot ($live/$max runners live)" >&2; exit 1; }
    "$0" claim "$t" "$t" || exit 1
    # A lane runs the leader's flow (cook2/cook3/cook4) and, for cook4, its Codex API profile.
    lw=$(cook2_wt "$sp")
    flow=${COOK_FLOW:-$(cat "$lw/.cook2/$sp/flow" 2>/dev/null || echo 2)}
    chome=$(head -n 1 "$lw/.cook2/$sp/codex-home" 2>/dev/null)
    log="$MAIN/.cook2/lanes/$t.log"
    # `env`: an assignment that comes out of an expansion is not an assignment to bash but the command name, so
    # ${chome:+COOK4_CODEX_HOME=...} before `make` failed every cook4 lane spawn ("No such file or directory").
    ( cd "$MAIN" && env COOK2_LANE_OF="$sp" COOK_FLOW="$flow" ${chome:+COOK4_CODEX_HOME="$chome"} \
        make --no-print-directory cook2-bg T="$t" MERGE="$m" </dev/null >>"$log" 2>&1 )
    for _ in 1 2 3 4 5 6; do sleep 5; runner_alive "$t" && break; done
    if runner_alive "$t" || pgrep -f "cook2-runner\.sh $t( |\$)" >/dev/null 2>&1; then
      echo "spawned lane $t (log: $log, Remote Control: cook2-$t)"
    else
      echo "lane $t did not start; see $log and .cook2/make-cook2-$t.out" >&2; tail -5 "$MAIN/.cook2/make-cook2-$t.out" >&2 2>/dev/null
      "$0" release "$t"; exit 1
    fi ;;
  wait)
    max_s=${1:-540}; [[ "$max_s" =~ ^[0-9]+$ ]] || max_s=540
    snap() { { "$0" list; "$0" slots; } 2>/dev/null | cksum; }
    before=$(snap); end=$(( $(date +%s) + max_s ))
    while [ "$(date +%s)" -lt "$end" ]; do
      sleep 30
      [ "$(snap)" != "$before" ] && { echo changed; exit 0; }
    done
    echo timeout ;;
  idle-stop)
    mins=${1:-20}; now=$(date +%s); prefix=$(cook2_wt_prefix)
    # cwd of every process, once: a stack is in use while anything runs inside its worktree.
    cwds=$(for p in /proc/[0-9]*; do readlink "$p/cwd" 2>/dev/null; done | sort -u)
    for proj in $(docker ps --format '{{.Label "com.docker.compose.project"}}' 2>/dev/null | sort -u); do
      dir=$(docker ps --filter "label=com.docker.compose.project=$proj" --format '{{.Label "com.docker.compose.project.working_dir"}}' | head -1)
      case "$dir" in "$prefix"*) ;; *) continue ;; esac   # only this repo's cook2 worktrees, never the main stack
      awk -v d="$dir" 'index($0, d) == 1 && (length($0) == length(d) || substr($0, length(d) + 1, 1) == "/") {f=1} END {exit !f}' <<<"$cwds" && continue
      newest=$(docker ps -q --filter "label=com.docker.compose.project=$proj" | xargs -r docker inspect -f '{{.State.StartedAt}}' \
        | python3 -c 'import sys,datetime as d
ts=[d.datetime.fromisoformat(l.strip()[:19]).replace(tzinfo=d.timezone.utc).timestamp() for l in sys.stdin if l.strip()]
print(int(max(ts)) if ts else 0)')
      [ $(( now - newest )) -lt $(( mins * 60 )) ] && continue
      ids=$(docker ps -q --filter "label=com.docker.compose.project=$proj")
      # shellcheck disable=SC2086
      docker stop $ids >/dev/null 2>&1 && echo "stopped idle stack $proj ($(wc -w <<<"$ids" | tr -d ' ') containers, $dir)"
    done ;;
  reap)
    # A lane whose runner died leaves its Claude session, Docker stack and worktree behind. Close it when it reported nothing
    # or reported done/stopped; a lane marked needs_owner/blocked is kept for the leader. Only worktrees a lane runner made
    # (.cook2/<task>/lane-of): single-task runs of the owner are never reaped. cook2-lane-close.sh keeps a worktree that
    # holds uncommitted or unpushed work.
    prefix=$(cook2_wt_prefix)
    for w in "$prefix"s*-*; do
      [ -d "$w" ] || continue
      t=$(cook2_target_of "$w"); cook2_is_task "$t" || continue
      [ -f "$w/.cook2/$t/lane-of" ] || continue
      runner_alive "$t" && continue
      pgrep -f "cook2-runner\.sh $t( |\$)" >/dev/null 2>&1 && continue   # queued for a slot, lock not taken yet
      find "$w/.git" -maxdepth 0 -mmin -15 2>/dev/null | grep -q . && continue
      # anything but a Claude session working there (a finished or blocked lane session is what we are here to stop)
      for p in /proc/[0-9]*; do
        case "$(readlink "$p/cwd" 2>/dev/null)" in "$w"|"$w"/*)
          case "$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)" in *claude*) ;; *) continue 2 ;; esac ;;
        esac
      done
      [ -e "$w/.cook2/$t/runner/no-close" ] && continue   # paused or killed by hand: the owner decides
      # fail closed: if the session list cannot be read, we do not know whether a session works there
      busy=$(for d in $(cook_account_dirs); do CLAUDE_CONFIG_DIR=$d claude agents --json --all 2>/dev/null || echo '"x"'; echo; done | python3 -c '
import json, sys
dec, buf, data, bad = json.JSONDecoder(), sys.stdin.read().strip(), [], False
while buf:
    try: obj, n = dec.raw_decode(buf)
    except Exception: bad = True; break
    if isinstance(obj, list): data += obj
    else: bad = True
    buf = buf[n:].lstrip()
print("busy" if bad or any(s.get("cwd") == sys.argv[1] and s.get("state") == "working" for s in data) else "idle")' "$w" 2>/dev/null)
      [ "$busy" = idle ] || continue
      gate_waiting "$t" && continue
      st=$(cat "$CL/$t/status" 2>/dev/null)
      case "$st" in needs_owner|blocked) continue ;; esac
      echo "reap: lane $t has no runner (claim status: ${st:-none})"
      [ -n "${COOK2_REAP_DRY:-}" ] && continue
      bash "$HERE/cook2-lane-close.sh" "$t" "${st:-stopped}" 2>&1 | tail -4
    done ;;
  heavy)
    [ $# -gt 0 ] || { echo "heavy <cmd...>" >&2; exit 2; }
    # shellcheck source=scripts/cook-heavy.sh
    . "$HERE/cook-heavy.sh"
    cook_heavy "${COOK_HEAVY_LABEL:-lanes-heavy}" "$@" ;;
  *) sed -n '2,22p' "$0"; exit 2 ;;
esac
