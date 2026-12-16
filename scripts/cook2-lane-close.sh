#!/usr/bin/env bash
# Close a finished parallel cook2 lane right away (ported from workshopman-crm, 24/11/2026), so it neither holds one of
# the COOK2_MAX_PARALLEL slots nor keeps its Docker stack and worktree on disk. cook2-runner.sh calls it when a lane
# (COOK2_LANE_OF set) ends with COOK_RESULT done or stopped; cook2-lanes.sh reap calls it for a lane whose runner died.
# Safe to run by hand.
#
#   scripts/cook2-lane-close.sh <task> <done|stopped> [claude short id]
#
# Steps (each one best effort, logged; nothing outside this lane is touched):
#   1. stop and remove (claude rm) the lane's Claude sessions (the short id given, and every other session of its worktree, every account);
#   2. no result reported by the lane -> record "stopped" in its claim, so the leader sees it (never released here);
#   3. archive .cook2/<task>/ to <main>/.cook2/lanes/<task>-state/ (cook2-runner.sh restores it if the lane restarts);
#   4. remove the lane's Compose project <main name>-cook2-<task>: containers, volumes, networks, its images (by the
#      compose project label, so services in every profile go too). Never another project: the name comes from the task;
#   5. remove the worktree unless it holds uncommitted work or unpushed commits.
set -uo pipefail
TASK=${1:?usage: cook2-lane-close.sh <task> <done|stopped> [claude short id]}
RESULT=${2:?usage: cook2-lane-close.sh <task> <done|stopped> [claude short id]}
SHORT=${3:-}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/cook2-lib.sh"
cook2_is_task "$TASK" || { echo "lane-close: <task> must be one task id, got '$TASK'" >&2; exit 2; }
MAIN=$(cook_main); [ -n "$MAIN" ] || exit 2
WT=$(cook2_wt "$TASK")
PROJECT=$(basename "$WT")
[ "$PROJECT" != "$(basename "$MAIN")" ] || { echo "lane-close: refusing the main project" >&2; exit 2; }
LOGF="$MAIN/.cook2/lanes/$TASK-close.log"
mkdir -p "$MAIN/.cook2/lanes"
log() { printf '%s %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOGF"; }
log "close lane $TASK ($RESULT)"

# 1. the Claude session(s) of the lane, on every account
# every session of the lane, stopped or not, is also removed from the list (`claude rm` keeps the transcript): a stopped entry comes
# back to life when the owner messages it, next to the lane opened later (one session per worktree)
for d in $(cook_account_dirs); do
  while read -r id st; do
    [ -n "$id" ] || continue
    [ "$st" = stopped ] || { CLAUDE_CONFIG_DIR=$d claude stop "$id" >>"$LOGF" 2>&1 && log "stopped session $id ($(basename "$d"))"; }
    CLAUDE_CONFIG_DIR=$d claude rm "$id" >>"$LOGF" 2>&1 && log "removed session $id ($(basename "$d"))"
  done < <(CLAUDE_CONFIG_DIR=$d claude agents --json --all 2>/dev/null | python3 -c '
import json, os, sys
try: data = json.load(sys.stdin)
except Exception: data = []
here = os.path.realpath(sys.argv[1])
for s in data:
    c = s.get("cwd") or ""
    if not c:
        continue
    c2 = os.path.realpath(c)
    if (c2 == here or c2.startswith(here + "/")) and s.get("id"):
        print(s["id"], s.get("state") or "")' "$WT")
done
[ -n "$SHORT" ] && { claude stop "$SHORT" >>"$LOGF" 2>&1 && log "stopped session $SHORT"; claude rm "$SHORT" >>"$LOGF" 2>&1; }

# 2. the claim keeps the lane's result for the leader
CLAIM="$MAIN/.cook2/claims/$TASK"
rm -f "$MAIN/.cook2/locks/$TASK"   # the lane is closed: no LOCK event for it any more
if [ -d "$CLAIM" ] && [ ! -f "$CLAIM/status" ]; then
  echo stopped > "$CLAIM/status"
  echo "luồng phụ đóng ($RESULT) mà chưa ghi kết quả; xem $LOGF" > "$CLAIM/result"
  log "claim had no result: recorded stopped"
fi

# 3. state, so a restarted lane (make workflow-stable-bg T=$TASK) continues instead of starting over
KEEP_WT=""
if [ -d "$WT/.cook2/$TASK" ]; then
  rm -rf "${MAIN:?}/.cook2/lanes/$TASK-state"
  if cp -a "$WT/.cook2/$TASK" "$MAIN/.cook2/lanes/$TASK-state"; then log "state archived to .cook2/lanes/$TASK-state"
  else log "state archive failed: keeping the worktree"; KEEP_WT=1; fi
fi

# 4. the lane's own Compose project
if docker info >/dev/null 2>&1; then
  label="label=com.docker.compose.project=$PROJECT"
  ids=$(docker ps -aq --filter "$label")
  # shellcheck disable=SC2086
  [ -n "$ids" ] && docker rm -f $ids >>"$LOGF" 2>&1
  vols=$(docker volume ls -q --filter "$label")
  # shellcheck disable=SC2086
  [ -n "$vols" ] && docker volume rm -f $vols >>"$LOGF" 2>&1
  nets=$(docker network ls -q --filter "$label")
  # shellcheck disable=SC2086
  [ -n "$nets" ] && docker network rm $nets >>"$LOGF" 2>&1
  imgs=$(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E "^$PROJECT-[a-z0-9_-]+:" || true)
  # shellcheck disable=SC2086
  [ -n "$imgs" ] && docker image rm -f $imgs >>"$LOGF" 2>&1
  log "compose project $PROJECT removed ($(wc -w <<<"$ids" | tr -d ' ') containers, $(wc -w <<<"$vols" | tr -d ' ') volumes, $(wc -w <<<"$imgs" | tr -d ' ') images)"
else
  log "docker unavailable: stack $PROJECT left in place"
fi

# 5. the worktree, only when nothing in it would be lost
if [ -d "$WT" ] && [ -z "$KEEP_WT" ]; then
  dirty=$(git -C "$WT" status --porcelain 2>/dev/null | grep -vE '^\?\? (\.claude/skills/workflow-stable/|\.cook2/|\.cook/|scripts/cook[^ ]*|\.env)$' | head -1)
  unpushed=$(git -C "$WT" rev-list -1 HEAD --not --remotes 2>/dev/null)
  # A kept worktree gets the no-close mark: reap must not come back every 10 minutes (and stop a session the owner opened there).
  if [ -n "$dirty" ]; then
    log "keep worktree $WT: uncommitted changes ($dirty)"; mkdir -p "$WT/.cook2/$TASK/runner" && touch "$WT/.cook2/$TASK/runner/no-close"
  elif [ -n "$unpushed" ]; then
    log "keep worktree $WT: commit ${unpushed:0:7} not pushed"; mkdir -p "$WT/.cook2/$TASK/runner" && touch "$WT/.cook2/$TASK/runner/no-close"
  else
    cd "$MAIN" || exit 1
    if ! git worktree remove --force "$WT" >>"$LOGF" 2>&1; then
      # files created as root by containers, or a process still writing into the tree: delete through docker, then let git
      # forget the worktree; retry, because a stack that was just removed can still be flushing files into it
      for _try in 1 2 3; do
        docker run --rm -v "$WT":/w alpine:3 sh -c 'rm -rf /w/* /w/.[!.]* /w/..?*' >>"$LOGF" 2>&1
        rm -rf "$WT" 2>>"$LOGF"
        [ -e "$WT" ] || break
        sleep 3
      done
      git worktree prune >>"$LOGF" 2>&1
    fi
    if [ -e "$WT" ]; then
      # git no longer knows this directory (the worktree entry is gone) but it is not empty: a half-deleted tree without .git. Move it
      # aside, never leave it at the lane's path: the next spawn would reuse it and every git command in it fails ("not a git repository").
      aside="$MAIN/.cook2/archive/leftover-$(basename "$WT")-$(date +%s)"
      mkdir -p "$MAIN/.cook2/archive" && mv "$WT" "$aside" 2>>"$LOGF" && log "worktree $WT could not be removed: moved aside to $aside" \
        || log "worktree $WT could not be removed and could not be moved aside"
    else log "worktree $WT removed"; fi
  fi
fi
exit 0
