#!/usr/bin/env bash
# THE ONE PLACE that decides which copy of the workflow scripts a runner runs from and which modes it gets. Every path that
# opens or reopens a runner (cook2-lanes.sh spawn/prep, restart-runner.sh, cook2-account.sh, sprint-gate-run.sh) goes through
# cook2_launch; cook2-runner.sh pins its scripts and records its modes with the functions here.
#
#   scripts/cook2-launch.sh check-fresh      # owner entry points (make wf, wfcoc, ...): stop when this checkout's workflow
#                                            # scripts are older than origin/dev (COOK2_ALLOW_STALE=1 to run anyway)
#   scripts/cook2-launch.sh shared           # <main checkout>/.cook2: data every worktree shares
#   scripts/cook2-launch.sh jev-dir <target> # where the Jev config of a target is written (the place its runner reads)
#
# WHICH SCRIPTS (S34, 25/12/2026: lanes of a `make wf` leader ran the older scripts of the main checkout). A runner snapshots
# the checkout it was started from into <main>/.cook2/tooling/<content hash>/ and runs from there. Not the leader's source
# checkout or control worktree: either can be removed or switch branch while lanes run, and bash reads a script as it goes.
# The snapshot never changes; lanes and reopened runners get the same one. It lies inside the main checkout, so git commands
# there still resolve to this repository. Old snapshots can be deleted when no runner is live.
#
# WHICH MODES. The marker files of the leader (spawn, prep) or of the target itself (restart, resume), never variables left in
# the calling shell: flow, orchestrator, implementer, oc-model, oc-orchestrator-model, fallback, task-pr, merge, jev-tasks
# and tooling in <control worktree>/.cook2/<target>/, copied to <main>/.cook2/modes/<target>/ for when the worktree is gone.
# shellcheck shell=bash

COOK2_LAUNCH_SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)   # the checkout (or snapshot) holding this file
declare -F cook_main >/dev/null || . "$COOK2_LAUNCH_SRC/scripts/cook2-lib.sh"

# every variable that carries a mode into a runner: cleared before the recorded ones are set
COOK2_MODE_VARS="COOK2_ORCH COOK2_IMPLEMENTER COOK2_OC_MODEL COOK2_OC_PROVIDER COOK2_OC_ORCH_MODEL COOK2_OC_ORCH_PROVIDER
  COOK2_OC_ORCH_PIN COOK2_TASK_PR WFC_FLOW WFC_TRIAL_GRANT WFC_JEV_PARENT_STATE WFC_JEV_SPAWN_RUN JEV_TASKS
  COOK2_FALLBACK_UNTIL COOK2_FALLBACK_PREV COOK2_LANE_OF COOK2_RELOAD_TOOLING COOK2_ALLOW_STALE"
COOK2_MODE_FILES="flow orchestrator implementer oc-model oc-orchestrator-model fallback task-pr merge jev-tasks tooling"
# what "the workflow scripts" are for check-fresh
COOK2_FLOW_PATHS=("scripts/cook2-*" scripts/workflow-stable scripts/wfcoc .claude/skills/workflow-stable .claude/skills/wfcoc)

cook2_shared() { printf '%s/.cook2\n' "$(cook_main)"; }
cook2_tooling_ok() { [ -n "$1" ] && [ -r "$1/Makefile" ] && [ -r "$1/scripts/cook2-runner.sh" ]; }

cook2_pin_tooling() { # $1 checkout -> the snapshot of its workflow scripts (itself when it already is one)
  local src root
  src=$(cook_realpath "$1")
  root="$(cook_realpath "$(cook_main)")/.cook2/tooling"
  case "$src" in "$root"/*) printf '%s\n' "$src"; return 0 ;; esac
  mkdir -p "$root" || return 1
  python3 -I - "$src" "$root" <<'PY'
import hashlib, os, shutil, sys, tempfile
src, root = sys.argv[1:3]
rels = [r for r in ["Makefile"] + ["scripts/" + n for n in os.listdir(os.path.join(src, "scripts"))]
        if os.path.isfile(os.path.join(src, r))]
for tree in ("scripts/workflow-stable", "scripts/wfcoc", ".claude/skills/workflow-stable", ".claude/skills/wfcoc"):
    for d, dirs, names in os.walk(os.path.join(src, tree)):
        dirs[:] = [x for x in dirs if x != "__pycache__"]
        rels += [os.path.relpath(os.path.join(d, n), src) for n in names if not n.endswith(".pyc")]
files, digest = [], hashlib.sha256()
for rel in sorted(rels):
    with open(os.path.join(src, rel), "rb") as f:
        data = f.read()
    mode = 0o755 if os.stat(os.path.join(src, rel)).st_mode & 0o111 else 0o644
    digest.update(("%s\0%o\0%d\0" % (rel, mode, len(data))).encode() + data)
    files.append((rel, mode, data))
dest = os.path.join(root, digest.hexdigest()[:16])
if not os.path.isdir(dest):
    tmp = tempfile.mkdtemp(prefix=".new-", dir=root)
    files.append((".origin", 0o644, (src + "\n").encode()))
    for rel, mode, data in files:
        path = os.path.join(tmp, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)
        os.chmod(path, mode)          # whatever the umask: the OpenCode sandbox and containers must read it
    for d, _, _ in os.walk(tmp):
        os.chmod(d, 0o755)
    try:
        os.rename(tmp, dest)
    except OSError:
        if not os.path.isdir(dest):
            raise
        shutil.rmtree(tmp)            # another runner made the same snapshot first
print(dest)
PY
}

cook2_mode_dir() { # $1 target -> the directory holding its mode markers, or nothing
  local w m
  w="$(cook2_wt "$1")/.cook2/$1"; m="$(cook2_shared)/modes/$1"
  if [ -e "$w/tooling" ] || [ -d "$w/runner" ]; then printf '%s\n' "$w"   # a runner ran in that worktree
  elif [ -d "$m" ]; then printf '%s\n' "$m"
  elif [ -d "$w" ]; then printf '%s\n' "$w"; fi
}

cook2_save_mode() { # $1 target, $2 its control worktree: copy the markers to the shared place (survives the worktree)
  local s="$2/.cook2/$1" d f
  [ -d "$s" ] || return 0
  d="$(cook2_shared)/modes/$1"
  mkdir -p "$d/jev" || return 1
  for f in $COOK2_MODE_FILES jev/config.json; do
    if [ -f "$s/$f" ]; then cp "$s/$f" "$d/$f"; else rm -f "$d/$f"; fi
  done
}

# A sprint opened in PREP mode keeps the Jev choice of the leader that opened it (make wfcoc-jev names one sprint only).
cook2_carry_jev_mode() { # $1 leader sprint, $2 new sprint
  local md dst
  md=$(cook2_mode_dir "$1"); dst="$(cook2_shared)/$2/jev/config.json"
  [ -n "$md" ] && [ "$(cat "$md/flow" 2>/dev/null)" = wfcoc ] && [ ! -e "$dst" ] \
    && grep -qs '"mode": *"active"' "$md/jev/config.json" || return 0
  mkdir -p "$(dirname "$dst")" && cp "$md/jev/config.json" "$dst"
}

# Open a runner in the background. $1 target, $2 whose markers decide (the leader for a lane or a prepared sprint, else the
# target), $3 merge mode (auto|owner), then extra VAR=VALUE for the runner. COOK2_RELOAD_TOOLING=1: the caller's scripts.
cook2_launch() {
  local t=$1 from=$2 merge=$3 main md tool="" v flow orch a b
  shift 3
  local -a clear=() set=()
  main=$(cook_main); [ -n "$main" ] || return 1
  md=$(cook2_mode_dir "$from"); [ -n "$md" ] || md=$(cook2_mode_dir "$t")
  if [ -z "${COOK2_RELOAD_TOOLING:-}" ] && [ -n "$md" ]; then tool=$(cat "$md/tooling" 2>/dev/null); fi
  cook2_tooling_ok "$tool" || tool=$(cook2_pin_tooling "$COOK2_LAUNCH_SRC") || return 1
  for v in $COOK2_MODE_VARS MAKEFLAGS MFLAGS MAKELEVEL MAKEOVERRIDES; do clear+=(-u "$v"); done
  if [ -n "$md" ]; then
    flow=$(cat "$md/flow" 2>/dev/null)
    if [ "$flow" = wfcoc ]; then
      # wfcoc has its own one-task-one-PR (scripts/wfcoc/jev/task-pr.sh): the wf marker is not forced on it
      set+=(WFC_FLOW=1); orch=opencode; a=opencode
    else
      set+=(WFC_FLOW=0 "COOK2_TASK_PR=$([ -f "$md/task-pr" ] && echo 1 || echo 0)"); orch=claude; a=claude
    fi
    orch=$(cat "$md/orchestrator" 2>/dev/null || echo "$orch")
    a=$(cat "$md/implementer" 2>/dev/null || echo "$a")
    set+=("COOK2_ORCH=$orch" "COOK2_IMPLEMENTER=$a")
    if [ "$a" = opencode ] && [ -f "$md/oc-model" ]; then
      set+=("COOK2_OC_MODEL=$(sed -n 1p "$md/oc-model")" "COOK2_OC_PROVIDER=$(sed -n 2p "$md/oc-model")")
    fi
    if [ -f "$md/oc-orchestrator-model" ]; then
      set+=("COOK2_OC_ORCH_MODEL=$(sed -n 1p "$md/oc-orchestrator-model")" "COOK2_OC_ORCH_PROVIDER=$(sed -n 2p "$md/oc-orchestrator-model")")
    else
      set+=(COOK2_OC_ORCH_PIN=none)
    fi
    if [ "$orch" = opencode ] && [ -f "$md/fallback" ]; then
      read -r a b < "$md/fallback"; set+=("COOK2_FALLBACK_UNTIL=$a" "COOK2_FALLBACK_PREV=$b")
    fi
    [ "$(cat "$md/merge" 2>/dev/null)" = owner ] && merge=owner   # owner merge is never weakened by a reopen
    [ "$from" = "$t" ] && [ -s "$md/jev-tasks" ] && set+=("JEV_TASKS=$(cat "$md/jev-tasks")")
  fi
  mkdir -p "$main/.cook2/lanes"
  ( cd "$main" && env "${clear[@]}" COOK2_PINNED=1 ${set[@]+"${set[@]}"} "$@" \
      make --no-print-directory -C "$tool" workflow-stable-bg T="$t" MERGE="$([ "$merge" = owner ] && echo owner)" </dev/null )
}

cook2_check_fresh() { # $1 checkout: fail when its workflow scripts miss commits of origin/dev
  [ -z "${COOK2_ALLOW_STALE:-}${COOK2_PINNED:-}" ] || return 0   # COOK2_PINNED: cook2_launch starting a pinned snapshot
  git -C "$1" rev-parse --git-dir >/dev/null 2>&1 || return 0
  cook2_timeout 20 git -C "$1" fetch -q origin dev 2>/dev/null \
    || echo "cook2: không fetch được origin/dev; so với bản đã tải gần nhất" >&2
  git -C "$1" rev-parse -q --verify origin/dev >/dev/null || return 0
  git -C "$1" diff --quiet HEAD origin/dev -- "${COOK2_FLOW_PATHS[@]}" && return 0
  [ "$(git -C "$1" rev-list --count HEAD..origin/dev -- "${COOK2_FLOW_PATHS[@]}")" != 0 ] || return 0   # only ahead
  cat >&2 <<MSG
cook2: script luồng ở $1 cũ hơn origin/dev, không chạy.
  Sửa một trong hai cách:
    - cập nhật checkout này: git -C "$1" merge origin/dev
    - hoặc chạy từ một worktree mới: git -C "$1" worktree add --detach <thư mục> origin/dev
  Cố ý chạy bản này (đang thử bản sửa): thêm COOK2_ALLOW_STALE=1
MSG
  return 1
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    check-fresh) cook2_check_fresh "$COOK2_LAUNCH_SRC" ;;
    shared) cook2_shared ;;
    jev-dir)
      # the target's own control worktree when called there (its runner reads it), else the main checkout (carried in)
      t=${2:?usage: cook2-launch.sh jev-dir <target>}
      top=$(cook_realpath "$(git rev-parse --show-toplevel)")
      if [ "$top" = "$(cook_realpath "$(cook2_wt "$t")")" ] || [ "$top" = "$(cook_realpath "$(wfcoc_jev_wt "$t")")" ]; then
        printf '%s/.cook2/%s/jev\n' "$top" "$t"
      else
        printf '%s/%s/jev\n' "$(cook2_shared)" "$t"
      fi ;;
    *) sed -n '2,10p' "$0"; exit 2 ;;
  esac
fi
