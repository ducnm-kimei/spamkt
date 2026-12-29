#!/usr/bin/env bash
# Parallel lanes for workflow-stable (ported from workshopman-crm, 24/11/2026): a sprint run (the leader, target S6)
# hands each task to its own task runner (a "lane", target S6-03), at most COOK2_MAX_PARALLEL task runners at a time
# (default 3; cook2-runner.sh enforces it too). The sprint runner itself is not counted: 3 lanes + 1 leader = 4 runners.
# Claims live in the MAIN checkout (.cook2/claims/<task>/, git-ignored) so every worktree sees the same set.
#
#   scripts/cook2-lanes.sh slots                      # "<live> <max> <free>" task runners of this repo, leader excluded
#   scripts/cook2-lanes.sh status [--line]            # owner report: lanes running, each with task, step, session name
#   scripts/cook2-lanes.sh list                       # task  owner  status  alive  result
#   scripts/cook2-lanes.sh claim <task> <owner>       # atomic; exit 1 if a live runner holds it, 4 if the task is done
#   scripts/cook2-lanes.sh result <task> <status> [text]   # a lane reports: done|needs_owner|needs_fix|blocked|stopped
#   scripts/cook2-lanes.sh release <task>             # leader, after recording the result in the tasks table
#   scripts/cook2-lanes.sh spawn <task> <sprint> [auto|owner]   # claim + start `make workflow-stable-bg T=<task>` as a lane
#   scripts/cook2-lanes.sh wait [seconds]             # block until a lane changes or the time passes ("changed"/"timeout")
#   scripts/cook2-lanes.sh reap                       # close lanes whose runner is dead (session, stack, worktree via
#                                                     # cook2-lane-close.sh); runners call it every ~10 minutes
#   workflow-stable pipeline (owner 25/11/2026; markers in <main>/.cook2/prep/<sprint>, .cook2/planned/<task>):
#   scripts/cook2-lanes.sh prep <sprint> <auto|owner> # leader of the sprint being gated: open the NEXT sprint in PREP mode (its leader
#                                                     # and plan-only lanes: brainstorm + plan, no code); one sprint ahead at most
#   scripts/cook2-lanes.sh unprep <sprint>            # end PREP mode by hand (leader-tick does it itself once the previous sprint is done)
#   scripts/cook2-lanes.sh planned <task> [text]      # a plan-only lane finished brainstorm + plan: mark it (claim status `planned`)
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
# A runner whose only job left is its task gate (all PRs merged) is queued behind the repo's CI lock / the medium queue and
# does no work: it holds no slot, or three queued gates would stop every new task from starting.
gate_waiting() { pgrep -f "workflow-stable/task-gate\.sh $1( |\$)" >/dev/null 2>&1; }
live_runners() {
  local pid t n=0
  while IFS=$'\t' read -r pid t; do
    [ -n "$t" ] || continue
    cook2_is_task "$t" || continue   # the sprint leader holds no slot
    gate_waiting "$t" && continue
    n=$((n + 1)); [ -n "${COOK2_SLOTS_LIST:-}" ] && echo "  counts: $t (pid $pid)" >&2
  done < <(cook2_runners)
  echo "$n"
}
finished() { bash "$HERE/workflow-stable/finished.sh" task "$1"; }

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
        printf '  - %-8s %-11s task %-7s phase %-8s bước %-14s phiên: %s\n' "$tg" "$kind" "$task" "$phase" "$step" "$rc"; done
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
      # a `planned` claim (plan-only lane finished) re-claimed by the same task: the coding lane starts clean, not as "planned"
      if [ "$cur" = "$o" ] && [ "$(cat "$CL/$t/status" 2>/dev/null)" = planned ] && ! runner_alive "$cur"; then
        rm -f "$CL/$t/status" "$CL/$t/result" "$MAIN/.cook2/planned/$t"; date -u +%FT%TZ > "$CL/$t/since"; exit 0
      fi
      [ "$cur" = "$o" ] && exit 0
      if runner_alive "$cur" || [ -f "$CL/$t/status" ]; then echo "claimed by $cur" >&2; exit 1; fi
      rm -rf "${CL:?}/$t"; mkdir "$CL/$t" || exit 1     # stale claim of a dead runner that reported nothing
    fi
    echo "$o" > "$CL/$t/owner"; date -u +%FT%TZ > "$CL/$t/since" ;;
  result)
    t=${1:?task}; s=${2:?status}; shift 2
    case "$s" in done|needs_owner|needs_fix|blocked|stopped|planned) ;; *) echo "status must be done|needs_owner|needs_fix|blocked|stopped|planned" >&2; exit 2 ;; esac
    [ -d "$CL/$t" ] || { echo "no claim for $t" >&2; exit 1; }
    echo "$s" > "$CL/$t/status"; printf '%s\n' "$*" > "$CL/$t/result" ;;
  planned)
    t=${1:?task}; shift; cook2_is_task "$t" || { echo "planned takes one task id (S6-03)" >&2; exit 2; }
    mkdir -p "$MAIN/.cook2/planned"; printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" > "$MAIN/.cook2/planned/$t"
    "$0" result "$t" planned "$*" ;;
  unprep)
    cook2_is_sprint "${1:-}" || { echo "unprep takes a sprint like S17" >&2; exit 2; }
    [ -e "$MAIN/.cook2/prep/$1" ] || { echo "no PREP marker for $1" >&2; exit 1; }
    rm -f "$MAIN/.cook2/prep/$1" ;;   # by hand: no OPEN event (the sprint still opens through SLOT)
  prep)
    sp=${1:?sprint}; m=${2:?merge mode: auto|owner (the mode of the calling leader)}
    cook2_is_sprint "$sp" || { echo "prep takes a sprint like S17 auto|owner" >&2; exit 2; }
    case "$m" in auto|owner) ;; *) echo "prep: merge mode must be auto or owner (the mode of the calling leader)" >&2; exit 2 ;; esac
    if ls "$MAIN"/.cook2/prep/S* >/dev/null 2>&1; then echo "a sprint is already being prepared ($(ls "$MAIN"/.cook2/prep | tr '\n' ' ')): one sprint ahead at most" >&2; exit 1; fi
    if bash "$HERE/workflow-stable/finished.sh" sprint "$sp"; then echo "$sp is finished: nothing to prepare" >&2; exit 4; fi
    if runner_alive "$sp" || [ -d "$(cook2_wt "$sp")" ]; then echo "$sp already has a leader or worktree: not preparing it again" >&2; exit 1; fi
    mkdir -p "$MAIN/.cook2/prep"; : > "$MAIN/.cook2/prep/$sp"
    log="$MAIN/.cook2/lanes/$sp-prep.log"
    ( cd "$MAIN" && env ${COOK2_IMPLEMENTER:+COOK2_IMPLEMENTER="$COOK2_IMPLEMENTER"} ${COOK2_OC_MODEL:+COOK2_OC_MODEL="$COOK2_OC_MODEL"} setsid nohup make --no-print-directory workflow-stable-bg T="$sp" MERGE="$( [ "$m" = owner ] && echo owner )" </dev/null >>"$log" 2>&1 & )
    # a sprint leader makes its worktree and runs the checks first: give it up to 3 minutes. The marker is NOT removed on a slow start
    # (a leader that started late without it would code during the previous sprint's gate); `unprep <sprint>` cancels by hand.
    for _i in $(seq 1 "${COOK2_PREP_WAIT_POLLS:-36}"); do runner_alive "$sp" && break; sleep 5; done
    if runner_alive "$sp"; then echo "preparing $sp (leader in PREP mode, merge $m; log: $log, phiên: cook2-$sp)"
    else echo "leader $sp is not up after 3 minutes (marker kept: it may still be starting); see $log; cancel with: cook2-lanes.sh unprep $sp" >&2; tail -5 "$log" >&2; exit 1; fi ;;
  release)
    t=${1:?task}; cook2_is_task "$t" || { echo "release takes one task id (S6-03)" >&2; exit 2; }
    rm -rf "${CL:?}/$t" ;;
  spawn)
    t=${1:?task}; sp=${2:?sprint}; m=${3:-auto}
    cook2_is_task "$t" || { echo "spawn takes one task id (S6-03)" >&2; exit 2; }
    cook2_is_sprint "$sp" || { echo "spawn: sprint must look like S6" >&2; exit 2; }
    case "$m" in auto|owner) ;; *) echo "spawn: merge mode must be auto or owner" >&2; exit 2 ;; esac
    if finished "$t"; then echo "$t is done (green task gate mark or done row on origin): not spawning" >&2; exit 4; fi
    # the leader is held while another sprint's gate runs (sprint-gate-run.sh): no new lane until it is released
    hold="$(cook2_wt "$sp")/.cook2/$sp/runner/hold"   # holds the gate's pid; a dead gate does not hold anything
    if [ -e "$hold" ] && [ -z "${COOK2_GATE_RESUME:-}" ] && kill -0 "$(cat "$hold" 2>/dev/null)" 2>/dev/null; then echo "leader $sp is held (another sprint gate runs): not spawning $t now" >&2; exit 1; fi
    read -r live max free <<<"$("$0" slots)"
    [ "$free" -gt 0 ] || { echo "no free slot ($live/$max runners live):" >&2; COOK2_SLOTS_LIST=1 "$0" slots >/dev/null; exit 1; }
    # A spawn can take minutes (worktree, .env, images) before the runner takes its lock. Mark it BEFORE the claim, so `reap` (run by
    # every runner and by the leader) never sees a claimed lane without the mark and closes a lane that is still being built (S15-10
    # was closed twice that way, 10/12/2026). reap ignores a mark older than COOK2_SPAWN_MARK_MIN (10) minutes, so a spawn that
    # crashed or gave up cannot shield a dead lane for ever; the mark is removed when the claim fails and when the spawn succeeds.
    # A runner of this task left in a removed worktree (cwd "... (deleted)") keeps running and confuses every count: stop it first
    # (it leaves without touching the new lane: cook2-runner.sh wt_orphaned). Linux /proc only; elsewhere nothing to do.
    wt_t=$(cook2_wt "$t")
    for p in $(pgrep -f "cook2-runner\.sh $t( |\$)" 2>/dev/null); do
      c=$(readlink "/proc/$p/cwd" 2>/dev/null) || continue
      case "$c" in "$wt_t (deleted)"|"$wt_t/"*" (deleted)") ;; *) continue ;; esac
      pp=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
      kill -TERM "$p" 2>/dev/null && echo "stopped orphan runner $p of $t (its worktree was removed)" >&2
      case "$(ps -o command= -p "$pp" 2>/dev/null)" in *systemd-inhibit*|*caffeinate*) kill -TERM "$pp" 2>/dev/null ;; esac
    done
    mark="$MAIN/.cook2/lanes/$t.spawning"; date +%s > "$mark"
    "$0" claim "$t" "$t" || { rm -f "$mark"; exit 1; }
    rm -f "$MAIN/.cook2/lanes/$t.reap-kept"
    log="$MAIN/.cook2/lanes/$t.log"
    # a lane writes its code with the leader's implementer (claude or opencode) and, for opencode, its model
    # always explicit (claude when the leader has no file): a lane restored from an archive keeps its OLD implementer file, and an
    # empty value let that file win over the leader's current choice (S15-03 came back on OpenCode after `make wf T=S15`, 11/12/2026)
    lw=$(cook2_wt "$sp"); impl=$(cat "$lw/.cook2/$sp/implementer" 2>/dev/null); ocm=$(sed -n 1p "$lw/.cook2/$sp/oc-model" 2>/dev/null); ocp=$(sed -n 2p "$lw/.cook2/$sp/oc-model" 2>/dev/null)
    impl=${impl:-claude}
    orch=$(cat "$lw/.cook2/$sp/orchestrator" 2>/dev/null); orch=${orch:-claude}; fbu="" fbp=""; [ -f "$lw/.cook2/$sp/fallback" ] && read -r fbu fbp < "$lw/.cook2/$sp/fallback"
    # a wfcoc leader's lanes are wfcoc too (the marker lives in the leader's worktree, not the lane's): pass it, else a lane
    # would start as plain full OpenCode and skip scripts/wfcoc/.
    wflow=$(cat "$lw/.cook2/$sp/flow" 2>/dev/null); case "$wflow" in wfcoc) wenv="WFC_FLOW=1" ;; *) wenv="" ;; esac
    tpr=""; [ -f "$lw/.cook2/$sp/task-pr" ] && tpr=1   # one task = one PR (make wf, wfcoc): a lane follows its leader
    jparent=""; jrun=""
    if [ -f "$lw/.cook2/$sp/jev/state.json" ]; then
      IFS=$'\t' read -r jparent jrun < <(python3 "$HERE/wfcoc/jev-runner.py" --root "$lw" --target "$sp" --spawn-context "$t")
    fi
    ( cd "$MAIN" && env COOK2_LANE_OF="$sp" ${tpr:+COOK2_TASK_PR=1} ${jparent:+WFC_JEV_PARENT_STATE="$jparent"} ${jrun:+WFC_JEV_SPAWN_RUN="$jrun"} ${wenv:+WFC_FLOW=1} ${impl:+COOK2_IMPLEMENTER="$impl"} ${ocm:+COOK2_OC_MODEL="$ocm"} ${ocp:+COOK2_OC_PROVIDER="$ocp"} ${orch:+COOK2_ORCH="$orch"} ${fbu:+COOK2_FALLBACK_UNTIL="$fbu"} ${fbp:+COOK2_FALLBACK_PREV="$fbp"} make --no-print-directory workflow-stable-bg T="$t" MERGE="$m" </dev/null >>"$log" 2>&1 )
    for _ in 1 2 3 4 5 6; do sleep 5; runner_alive "$t" && break; done
    if runner_alive "$t" || pgrep -f "cook2-runner\.sh $t( |\$)" >/dev/null 2>&1; then
      rm -f "$mark"
      echo "spawned lane $t (log: $log, phiên: cook2-$t)"
    else
      echo "lane $t did not start; see $log and .cook2/make-cook2-$t.out" >&2; tail -5 "$MAIN/.cook2/make-cook2-$t.out" >&2 2>/dev/null
      rm -f "$mark"; "$0" release "$t"; exit 1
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
    for m in "$MAIN"/.cook2/lanes/*.reap-kept; do   # worktree gone (cleaned by hand): forget the marker
      [ -e "$m" ] || continue; mt=$(basename "$m" .reap-kept); [ -d "$(cook2_wt "$mt")" ] || rm -f "$m"
    done
    for w in "$prefix"s*-*; do
      [ -d "$w" ] || continue
      t=$(cook2_target_of "$w"); cook2_is_task "$t" || continue
      [ -f "$w/.cook2/$t/lane-of" ] || continue
      if [ -f "$w/.cook2/$t/jev/state.json" ]; then
        python3 "$HERE/wfcoc/jev-runner.py" --root "$w" --target "$t" --probe >/dev/null 2>&1; jrc=$?
        # Controller wait/paused/ambiguous jobs are not dead stopped lanes.
        [ "$jrc" = 0 ] || continue
      fi
      runner_alive "$t" && continue
      pgrep -f "cook2-runner\.sh $t( |\$)" >/dev/null 2>&1 && continue   # queued for a slot, lock not taken yet
      find "$w/.git" -maxdepth 0 -mmin -15 2>/dev/null | grep -q . && continue
      # a spawn of this lane is in progress (its runner has not taken the lock yet)
      find "$MAIN/.cook2/lanes/$t.spawning" -maxdepth 0 -mmin "-${COOK2_SPAWN_MARK_MIN:-10}" 2>/dev/null | grep -q . && continue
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
      # A lane waiting for the owner may not have written its claim status (it only sets step=blocked in state.json) and its
      # PR is open: it is not dead, closing it would remove the worktree under a running gate (S32-01/S32-02, 23/12/2026).
      # Fail closed: an unreadable state.json or a gh error keeps the lane.
      keep=""
      if [ -f "$w/.cook2/$t/state.json" ]; then
        sstep=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("step",""))' "$w/.cook2/$t/state.json" 2>/dev/null) \
          || keep="state.json unreadable"
        case "$sstep" in blocked|needs_owner) keep="state step=$sstep" ;; esac
      fi
      if [ -z "$keep" ]; then
        prs=$(cd "$w" 2>/dev/null && gh pr list --head "cook2/$t" --state open --json number 2>/dev/null) \
          && prs=$(printf '%s' "$prs" | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin)))' 2>/dev/null) \
          || prs=err
        case "$prs" in 0) ;; err) keep="gh pr list failed" ;; *) keep="open PR on cook2/$t" ;; esac
      fi
      if [ -n "$keep" ]; then
        [ "$(cat "$MAIN/.cook2/lanes/$t.keep-logged" 2>/dev/null)" = "$keep" ] || echo "reap: lane $t kept ($keep)"
        printf '%s' "$keep" > "$MAIN/.cook2/lanes/$t.keep-logged"
        continue
      fi
      rm -f "$MAIN/.cook2/lanes/$t.keep-logged"
      # a kept worktree (uncommitted work) makes every later pass repeat the same reap: report it once, until the lane is spawned again
      [ -e "$MAIN/.cook2/lanes/$t.reap-kept" ] && continue
      echo "reap: lane $t has no runner (claim status: ${st:-none})"
      [ -n "${COOK2_REAP_DRY:-}" ] && continue
      bash "$HERE/cook2-lane-close.sh" "$t" "${st:-stopped}" 2>&1 | tail -4
      [ -d "$w" ] && touch "$MAIN/.cook2/lanes/$t.reap-kept"   # worktree kept (unsaved work): do not reap it again every pass
    done ;;
  heavy)
    [ $# -gt 0 ] || { echo "heavy <cmd...>" >&2; exit 2; }
    # shellcheck source=scripts/cook-heavy.sh
    . "$HERE/cook-heavy.sh"
    cook_heavy "${COOK_HEAVY_LABEL:-lanes-heavy}" "$@" ;;
  *) sed -n '2,22p' "$0"; exit 2 ;;
esac
