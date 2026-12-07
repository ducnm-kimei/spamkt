# Shared setup for the cook2 helpers (.claude/skills/workflow-stable/SKILL.md). Sourced, never run on its own.
#
# Sets and exports:
#   COOK2_ROOT      top of the current worktree (the cook2 control worktree when run by /cook2)
#   COOK2_HELPERS   this directory
#   COOK2_SPRINT    the cook2 target (S2 or S2-03): env, else the control worktree name (spamkt-cook2-s2),
#                   else the most recently updated .cook2/<target>/state.json
#   COOK2_BASE      integration branch: always dev (an inherited value is ignored)
#   COMPOSE_PROJECT_NAME  env, else .env, else the worktree directory name in lower case. Every make /
#                   docker compose call of cook2 runs under it, so the owner's main stack is never touched.
# Helpers:
#   cook2_dir <task>   working directory of a task: .cook2/<target>/<task> in sprint mode, .cook2/<target>
#                      when the target is the task itself
#   cook2_die <msg>    print and exit 1
#   cook2_now          UTC timestamp (date -Is does not exist on macOS)
#   cook2_mark_running this script counts as work in progress for the runner until it exits
# shellcheck shell=bash

COOK2_HELPERS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
COOK2_ROOT=$(git -C "$COOK2_HELPERS" rev-parse --show-toplevel 2>/dev/null) || {
  echo "cook2: not inside a git worktree" >&2
  exit 1
}
cd "$COOK2_ROOT" || exit 1
# spamkt has one integration branch, dev (owner 07/12/2026): an inherited COOK2_BASE (workshopman-crm runners export
# dev-external into the machine's shared Claude processes) is ignored, never trusted.
COOK2_BASE=dev

if [ -z "${COOK2_SPRINT:-}" ]; then
  wt=$(basename "$COOK2_ROOT")
  if [[ "$wt" =~ -cook2-(s[0-9]+(-[0-9]+)?)$ ]]; then
    COOK2_SPRINT=$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:lower:]' '[:upper:]')
  else
    latest=$(ls -t .cook2/*/state.json 2>/dev/null | head -1)
    [ -n "$latest" ] && COOK2_SPRINT=$(basename "$(dirname "$latest")")
  fi
fi
COOK2_SPRINT=${COOK2_SPRINT:-}

if [ -z "${COMPOSE_PROJECT_NAME:-}" ] && [ -f .env ]; then
  COMPOSE_PROJECT_NAME=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env | tail -1)
fi
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-$(basename "$COOK2_ROOT" | tr '[:upper:]' '[:lower:]')}
# The main checkout's stack is "spamkt": a helper must never run against it.
if [ "$COMPOSE_PROJECT_NAME" = "spamkt" ] && [ -z "${COOK2_ALLOW_MAIN_STACK:-}" ]; then
  echo "cook2: COMPOSE_PROJECT_NAME=spamkt is the owner's main stack; run inside the cook2 worktree" >&2
  exit 1
fi
export COOK2_ROOT COOK2_HELPERS COOK2_SPRINT COOK2_BASE COMPOSE_PROJECT_NAME

cook2_die() {
  echo "cook2: $*" >&2
  exit 1
}

cook2_now() { date -u +%FT%TZ; }

cook2_mark_running() {
  COOK2_RUNNING_FILE="$COOK2_ROOT/.cook2/$COOK2_SPRINT/running/$$"
  mkdir -p "$(dirname "$COOK2_RUNNING_FILE")" && : > "$COOK2_RUNNING_FILE"
  trap 'rm -f "$COOK2_RUNNING_FILE"' EXIT
}

cook2_dir() {
  local task=${1:?task required}
  [ -n "$COOK2_SPRINT" ] || cook2_die "COOK2_SPRINT unknown (set it or run in the cook2 worktree)"
  if [ "$task" = "$COOK2_SPRINT" ]; then printf '.cook2/%s' "$COOK2_SPRINT"; else printf '.cook2/%s/%s' "$COOK2_SPRINT" "$task"; fi
}

# Append one line to the task's metrics.md (created with a header when missing).
cook2_metric() { # $1 task, $2 line
  local w
  w=$(cook2_dir "$1")
  mkdir -p "$w"
  [ -f "$w/metrics.md" ] || printf '# Số đo %s\n\n' "$1" > "$w/metrics.md"
  printf '%s\n' "$2" >> "$w/metrics.md"
}
