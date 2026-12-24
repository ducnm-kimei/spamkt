#!/usr/bin/env bash
# Run the sprint gate, optionally with the machine's gate cores to itself (owner request 02/12/2026, ported from
# workshopman-crm scripts/cook2-helpers/sprint-gate-run.sh and its CPU split, #2901/#2904/#2905).
#   scripts/workflow-stable/sprint-gate-run.sh <sprint> <parallel|normal> [self-target]
#
# normal   : exactly `scripts/workflow-stable/sprint-gate.sh <sprint>` (`make sprint-gate S=… MODE=normal`).
# parallel : (the default of the automated flow and, since 18/12/2026, of `make sprint-gate`) pause this repo's OTHER cook2 runners (every lane and leader except
#            <self-target> and the caller's worktree), keeping all their work: the runner's TERM trap sets no-close, so no
#            lane is torn down and its worktree, claim, open PRs and .cook2/<target>/state.json stay. Then run the gate
#            with COOK_CI_PARALLEL=1: its test step runs two lanes on their own Compose projects and CPU sets
#            (scripts/cook-local-ci.sh, scripts/cpuset-guard.sh: lane 1 the API Vitest on CPUs 0,1,6,7, lane 2 the rest
#            and the later sprint steps on 2,3,4,8,9), and AUTO-RESUME every paused runner (lanes via cook2-lanes.sh
#            spawn, leaders via make workflow-stable-bg). Resume runs from an EXIT/INT/TERM trap, so a gate crash or a
#            Ctrl-C still brings the paused runners back; it skips a runner already running again and a task or sprint
#            that finished meanwhile (finished.sh). The next sprint's leader and its plan-only lanes (marker
#            <main>/.cook2/prep/<sprint>) keep running: they only read code and plan. Only this repo is touched.
#            The two test lanes take effect once scripts/cook-local-ci.sh on origin/dev has COOK_CI_PARALLEL (the gate
#            reads it from there); before that "parallel" only pauses the other runners.
# Test lanes (owner decision 09/12/2026, docs/plan/workflow/resource-diet.md, as workshopman-crm #3442): parallel mode
#            still pauses the other runners, but the test step runs as ONE lane by default (cpuset-guard in its normal
#            split); COOK_CI_TEST_LANES=2 brings the two lanes above back (COOK_CI_PARALLEL=1). The first sprint gate
#            after the change records its duration: up to 30 min keeps one lane, longer goes back to two.
# Green gate (both modes): scripts/workflow-stable/sprint-clean.sh <sprint> drops the sprint's leftover lane stacks.
# Exit code: the one of sprint-gate.sh (0 green, 1 red: the sprint stays open, 2 infra, 3 green but the red mark stays),
# 75: the gate of this sprint already runs (nothing paused, nothing run: wait for the pid it prints).
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/../cook2-lib.sh"

SPRINT=${1:?usage: sprint-gate-run.sh <sprint> <parallel|normal> [self-target]}
MODE=${2:?mode: parallel | normal}
SELF=$(cook_upper "${3:-${COOK2_SELF:-}}")
[[ "$SPRINT" =~ ^S[0-9]+$ ]] || { echo "sprint-gate-run: sprint must look like S6, got '$SPRINT'" >&2; exit 2; }
case "$MODE" in normal|parallel) ;; *) echo "sprint-gate-run: mode must be parallel|normal" >&2; exit 2 ;; esac
# ONE SPRINT GATE RUN AT A TIME (owner rule 11/12/2026): checked before anything is paused. A second call exits 75 at once
# (the gate of this sprint already runs, through this script or sprint-gate.sh by hand); wait for the pid it prints.
GMAIN=$(cook_main); [ -n "$GMAIN" ] || { echo "sprint-gate-run: main checkout not found" >&2; exit 2; }
GLOCKS="$GMAIN/.cook2/gate-locks"
RUNLOCK="$GLOCKS/lock-sprint-gate-run-$SPRINT"
holder=$(cook_lock "$RUNLOCK"); lrc=$?
[ "$lrc" = 2 ] && { echo "sprint-gate-run: cannot create $RUNLOCK" >&2; exit 2; }
[ "$lrc" = 1 ] && { echo "sprint-gate-run: cổng sprint $SPRINT đang chạy (pid ${holder:-?}). KHÔNG chạy lần hai: chờ tiến trình đó xong rồi đọc kết quả." >&2; exit 75; }
# taken: now the gate itself (sprint-gate.sh by hand) must not be running either
p=$(cook_lock_pid "$GLOCKS/lock-sprint-gate-$SPRINT")
if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
  cook_unlock "$RUNLOCK"
  echo "sprint-gate-run: cổng sprint $SPRINT đang chạy (pid $p, sprint-gate.sh). KHÔNG chạy lần hai: chờ tiến trình đó xong rồi đọc kết quả." >&2; exit 75
fi
clean_if_green() { [ "$1" = 0 ] && bash "$HERE/sprint-clean.sh" "$SPRINT"; return 0; }
if [ "$MODE" = normal ]; then
  # Waited for in the background, so a TERM/INT here reaches the gate instead of leaving it running orphaned.
  bash "$HERE/sprint-gate.sh" "$SPRINT" & gpid=$!
  trap 'kill -TERM "$gpid" 2>/dev/null; wait "$gpid"; exit 143' TERM
  trap 'kill -INT "$gpid" 2>/dev/null; wait "$gpid"; exit 130' INT
  wait "$gpid"; rc=$?; trap - TERM INT
  cook_unlock "$RUNLOCK"
  clean_if_green "$rc"; exit "$rc"
fi
case "${COOK_CI_TEST_LANES:-1}" in 2) PAR=1 ;; *) PAR= ;; esac

MAIN=$(cook_main); [ -n "$MAIN" ] || exit 2
SELFT=$(cook2_target_of "$(git rev-parse --show-toplevel 2>/dev/null || true)")
RESUME=$(mktemp)

claude_sessions() { # $1 config dir, $2 worktree: ids of sessions still working there
  CLAUDE_CONFIG_DIR=$1 claude agents --json --all 2>/dev/null | python3 -c '
import json, sys
try: data = json.load(sys.stdin)
except Exception: data = []
for s in data:
    cwd = s.get("cwd") or ""
    if (cwd == sys.argv[1] or cwd.startswith(sys.argv[1] + "/")) and s.get("state") not in ("done", "stopped") and s.get("id"):
        print(s["id"])' "$2"
}

# This repo's live runners except SELF and the caller's worktree, one row each: pid  target  merge  lane_of ("-": a leader).
# "-" for an empty field: `read` with IFS=tab merges consecutive tabs and would shift the columns.
capture() {
  local pid t args lane
  while IFS=$'\t' read -r pid t; do
    [ -n "$t" ] || continue
    [ "$t" = "$SELF" ] && continue
    [ -n "$SELFT" ] && [ "$t" = "$SELFT" ] && continue
    [ -e "$MAIN/.cook2/prep/${t%%-*}" ] && continue   # the next sprint being prepared keeps running
    args=$(ps -o command= -p "$pid" 2>/dev/null)
    lane=$(cook_proc_env "$pid" COOK2_LANE_OF)
    printf '%s\t%s\t%s\t%s\n' "$pid" "$t" "$(case "$args" in *" owner"*) echo owner ;; *) echo auto ;; esac)" "${lane:--}"
  done < <(cook2_runners)
}

pause_one() { # $1 pid  $2 target  $3 lane_of ("-": a leader)
  local pid=$1 t=$2 w pgid d id
  w=$(cook2_wt "$t")
  # A leader is never stopped while its sprint is not finished (owner rule 11/12/2026): it is HELD instead (runner/hold: no
  # leader-tick, no wake, no new lane; cook2-lanes.sh spawn refuses), its session and runner stay. resume_one lifts the hold.
  if [ "${3:--}" = - ]; then
    mkdir -p "$w/.cook2/$t/runner" && echo $$ > "$w/.cook2/$t/runner/hold"
    echo "sprint-gate-run: holding leader $t (pid $pid), not stopping it"
    return 0
  fi
  mkdir -p "$w/.cook2/$t/runner" && touch "$w/.cook2/$t/runner/no-close"
  pgid=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')
  echo "sprint-gate-run: pausing $t (pid $pid)"
  # The whole process group when the runner leads one (setsid: its OpenCode/phase children go too), never our own group.
  if [ -n "$pgid" ] && [ "$pgid" = "$pid" ]; then kill -TERM -- "-$pgid" 2>/dev/null; else kill -TERM "$pid" 2>/dev/null; fi
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  kill -0 "$pid" 2>/dev/null && { echo "  runner $t ignored TERM, killing it"; kill -KILL "$pid" 2>/dev/null; }
  # Its Claude sessions on EVERY account: a leftover live session would be adopted by the resumed runner.
  for d in $(cook_account_dirs); do
    for id in $(claude_sessions "$d" "$w"); do CLAUDE_CONFIG_DIR=$d claude stop "$id" >/dev/null 2>&1 && echo "  stopped session $id"; done
  done
  cook2_oc_stop "$w" "$t"   # full OpenCode: its own process group, not reached by the runner's group
}

resume_one() { # $1 target  $2 merge  $3 lane_of ("-": a leader)
  local t=$1 m=$2 lane=$3 w k=task
  w=$(cook2_wt "$t")
  [ "$lane" = - ] && [ -e "$w/.cook2/$t/runner/hold" ] && { rm -f "$w/.cook2/$t/runner/hold"; echo "sprint-gate-run: released leader $t"; }
  # Never relaunch what no longer needs it: a runner already brought back by hand, or a task/sprint that finished meanwhile.
  if [ -n "$(cook2_runner_pid "$t")" ]; then echo "sprint-gate-run: $t already running; not relaunching"; return 0; fi
  cook2_is_sprint "$t" && k=sprint
  if bash "$HERE/finished.sh" "$k" "$t" >/dev/null 2>&1; then echo "sprint-gate-run: $t already finished; not relaunching"; return 0; fi
  if [ "$lane" != - ]; then
    # No free slot (the next sprint's prep lanes kept running and may hold them): keep the claim and no-close, so the
    # lane is neither lost nor closed by reap; the leader or the owner spawns it later.
    local live max free
    read -r live max free <<<"$("$HERE/../cook2-lanes.sh" slots 2>/dev/null)"
    if [ "${free:-0}" -le 0 ]; then
      echo "sprint-gate-run: WARNING $t not resumed: no free lane slot (${live:-?}/${max:-?}); claim and no-close kept, run: scripts/cook2-lanes.sh release $t && scripts/cook2-lanes.sh spawn $t $lane $m"
      return 0
    fi
    rm -f "$w/.cook2/$t/runner/no-close"
    "$HERE/../cook2-lanes.sh" release "$t" >/dev/null 2>&1
    "$HERE/../cook2-lanes.sh" spawn "$t" "$lane" "$m" 2>&1 | tail -1
  else
    rm -f "$w/.cook2/$t/runner/no-close"
    mkdir -p "$MAIN/.cook2/lanes"
    ( cd "$MAIN" && make --no-print-directory workflow-stable-bg T="$t" MERGE="$([ "$m" = owner ] && echo owner)" </dev/null \
        >>"$MAIN/.cook2/lanes/$t-leader.log" 2>&1 )
    echo "sprint-gate-run: resumed leader $t"
  fi
}

resume_all() { # lanes first (their leader adopts the claims), then leaders; idempotent: the trap and the normal path
  [ -s "$RESUME" ] || return 0
  local _ t m lane
  # holds go first: a lane cannot be spawned while its leader is held (cook2-lanes.sh spawn)
  while IFS=$'\t' read -r _ t m lane; do [ "$lane" = - ] && rm -f "$(cook2_wt "$t")/.cook2/$t/runner/hold"; done < "$RESUME"
  while IFS=$'\t' read -r _ t m lane; do [ "$lane" != - ] && resume_one "$t" "$m" "$lane"; done < "$RESUME"
  while IFS=$'\t' read -r _ t m lane; do [ "$lane" = - ] && resume_one "$t" "$m" "$lane"; done < "$RESUME"
  : > "$RESUME"
}

capture > "$RESUME"
GATE_PID=""
trap 'resume_all; rm -f "$RESUME"; cook_unlock "$RUNLOCK"' EXIT
# A stop (TERM/INT) ends the gate too (its own process group: sprint-gate.sh, cook-local-ci.sh, whose EXIT cleanup frees
# the CPUs and removes the stacks), then the EXIT trap resumes the paused runners. Without this, a TERM would wait for
# the whole gate before the trap ran.
stop_gate() { [ -n "$GATE_PID" ] && { kill -TERM -- "-$GATE_PID" 2>/dev/null || kill -TERM "$GATE_PID" 2>/dev/null; wait "$GATE_PID" 2>/dev/null; }; exit "$1"; }
trap 'stop_gate 143' TERM
trap 'stop_gate 130' INT
n=$(grep -c . "$RESUME" 2>/dev/null || true); n=${n:-0}
echo "sprint-gate-run: parallel mode, pausing $n other cook2 runner(s) of this repo, then sprint gate $SPRINT (test lanes: ${PAR:+2}${PAR:-1})"
while IFS=$'\t' read -r pid t _ lane; do pause_one "$pid" "$t" "$lane"; done < "$RESUME"

# In the background and waited for: a trapped signal interrupts `wait` at once (not a foreground command).
if command -v setsid >/dev/null 2>&1; then COOK_CI_PARALLEL=$PAR setsid bash "$HERE/sprint-gate.sh" "$SPRINT" &
else COOK_CI_PARALLEL=$PAR bash "$HERE/sprint-gate.sh" "$SPRINT" & fi
GATE_PID=$!
wait "$GATE_PID"; rc=$?
GATE_PID=""

resume_all
trap - EXIT INT TERM
rm -f "$RESUME"; cook_unlock "$RUNLOCK"
# After resume_all, so a resumed lane of this sprint is running again and sprint-clean.sh keeps its stack.
clean_if_green "$rc"
echo "sprint-gate-run: sprint gate $SPRINT exit $rc; $n paused runner(s) resumed."
exit $rc
