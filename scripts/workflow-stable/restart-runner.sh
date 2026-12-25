#!/usr/bin/env bash
# Restart one cook2 runner (lane or sprint leader) WITHOUT losing work (ported from workshopman-crm, 24/11/2026): the runner
# gets SIGTERM (its trap leaves a no-close mark, so the worktree, open PRs and .cook2/<target>/state.json stay), every live
# session of its worktree is stopped on all accounts, then it is launched again: a lane through cook2-lanes.sh spawn (same
# sprint, same merge mode), a leader through make workflow-stable-bg.
#   scripts/workflow-stable/restart-runner.sh <target> [--when-idle] [--reload]
#   It comes back with the same workflow scripts and modes (cook2-launch.sh). --reload: take the scripts of THIS checkout
#   instead (to load new code; refused when they are older than origin/dev).
#   --when-idle: first wait (poll 30 s, up to 3 h) until the runner's session is idle or done, so a busy phase is never cut.
# Full OpenCode sessions are stopped too (cook2_oc_stop): the runner killed in its poll sleep never stops them itself.
set -uo pipefail
T=${1:?usage: restart-runner.sh <S6|S6-03> [--when-idle] [--reload]}; shift
WHEN="" RELOAD=""
for a in "$@"; do case "$a" in --when-idle) WHEN=$a ;; --reload) RELOAD=1 ;; *) echo "restart-runner: unknown option $a" >&2; exit 2 ;; esac; done
[[ "$T" =~ ^S[0-9]+(-[0-9]+[a-z]?)?$ ]] || { echo "target must look like S6 or S6-03" >&2; exit 2; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/../cook2-lib.sh"
# shellcheck source=scripts/cook2-launch.sh
. "$HERE/../cook2-launch.sh"
if [ -n "$RELOAD" ]; then cook2_check_fresh "$COOK2_LAUNCH_SRC" || exit 1; export COOK2_RELOAD_TOOLING=1; fi
MAIN=$(cook_main); W=$(cook2_wt "$T")
[ -d "$W" ] || { echo "no worktree $W" >&2; exit 1; }
sessions() { # "<cfg>\t<id>\t<state>\t<status>" for every non-stopped session of the worktree
  local cfg
  for cfg in $(cook_account_dirs); do
    CLAUDE_CONFIG_DIR=$cfg claude agents --json --all 2>/dev/null | python3 -I -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception: d=[]
for s in d:
    if s.get("cwd")==sys.argv[2] and s.get("state")!="stopped" and s.get("id"): print("%s\t%s\t%s\t%s" % (sys.argv[1], s["id"], s.get("state"), s.get("status") or ""))' "$cfg" "$W"
  done
}
# A sprint leader is always restarted when idle (owner rule 11/12/2026: never cut the leader in the middle of a turn).
cook2_is_sprint "$T" && WHEN=--when-idle
# helpers of the target still running (phase.sh, task-gate.sh: their pid files in .cook2/<T>/running/)
helpers_alive() { local p; for p in "$W/.cook2/$T/running"/*; do [ -e "$p" ] && kill -0 "$(basename "$p")" 2>/dev/null && return 0; done; return 1; }
if [ "$WHEN" = "--when-idle" ]; then
  # busy = a session in the middle of a turn (status busy). NOT state "working": a parked background session stays
  # "working" with status idle for hours, and waiting on it held this script for its whole 3 hours (S15-04, 11/12/2026).
  end=$(( $(date +%s) + 3*3600 ))
  while [ "$(sessions | awk -F'\t' '$4=="busy"' | wc -l)" -gt 0 ] || helpers_alive || [ -n "$(cook2_oc_live "$W" "$T")" ]; do
    [ "$(date +%s)" -ge "$end" ] && { echo "restart-runner: $T still busy after 3 h; not restarted" >&2; exit 1; }
    sleep 30
  done
fi
pid=$(cook2_runner_pid "$T"); [ -z "$pid" ] && pid=$(pgrep -f "cook2-runner\.sh $T( |\$)" | head -1)
lane=""; merge=auto
if [ -n "$pid" ]; then
  lane=$(cook_proc_env "$pid" COOK2_LANE_OF)
  case "$(ps -o command= -p "$pid" 2>/dev/null)" in *" owner"*) merge=owner ;; esac
fi
md=$(cook2_mode_dir "$T"); [ -n "$md" ] && [ "$(cat "$md/merge" 2>/dev/null)" = owner ] && merge=owner
[ -z "$lane" ] && [ -f "$W/.cook2/$T/lane-of" ] && lane=$(head -1 "$W/.cook2/$T/lane-of")
if [ -n "$pid" ]; then
  echo "restart-runner: stopping $T runner (pid $pid)"
  kill -TERM "$pid" 2>/dev/null
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  kill -KILL "$pid" 2>/dev/null
fi
while IFS=$'\t' read -r cfg id st _; do
  [ -n "$id" ] && CLAUDE_CONFIG_DIR=$cfg claude stop "$id" >/dev/null 2>&1 && echo "  stopped session $id ($st)"
done < <(sessions)
cook2_oc_stop "$W" "$T"
rm -f "$W/.cook2/$T/runner/no-close"
if [ -n "$lane" ]; then
  "$HERE/../cook2-lanes.sh" release "$T" >/dev/null 2>&1
  # The freed slot can be taken by another lane first, and a lane with no runner and no claim is reaped within ~10 minutes:
  # retry the spawn for ~5 minutes instead of giving up after one "no free slot".
  out=$(mktemp); ok=""
  for _ in $(seq 1 10); do
    if "$HERE/../cook2-lanes.sh" spawn "$T" "$lane" "$merge" >"$out" 2>&1; then ok=1; tail -1 "$out"; break; fi
    grep -q 'is done' "$out" && { tail -1 "$out"; ok=1; break; }
    sleep 30
  done
  [ -n "$ok" ] || { echo "restart-runner: could not respawn $T after 10 tries: $(tail -1 "$out")" >&2; rm -f "$out"; exit 1; }
  rm -f "$out"
else
  mkdir -p "$MAIN/.cook2/lanes"
  cook2_launch "$T" "$T" "$merge" >>"$MAIN/.cook2/lanes/$T-leader.log" 2>&1 \
    || { echo "restart-runner: could not restart $T (see .cook2/lanes/$T-leader.log)" >&2; exit 1; }
  echo "restart-runner: $T restarted (log .cook2/make-cook2-$T.out)"
fi
