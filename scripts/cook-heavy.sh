#!/usr/bin/env bash
# Machine-wide heavy-test queue shared with workshopman-crm (owner decision 11/11/2026): the two repositories
# never run two heavy test suites at once on this 12-thread server (both saturated it and timed tests went red).
# The lock spec is the same, word for word, in workshopman-crm; change it in both repositories or not at all:
#   directory ${COOK_HEAVY_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/cook-heavy}, file heavy.lock;
#   an exclusive, blocking flock on an fd opened with `exec {fd}>>"$dir/heavy.lock"; flock "$fd"` (never gives
#   up), released when the heavy command ends; the holder overwrites the file with one line
#   `<project> <task or pr> <pid> <ISO time>` (project spamkt here, wcrm there); a waiter prints
#   "đang chờ bộ test nặng của <that line>" to stderr every 60 s; the queue is flock's order.
#
#   scripts/cook-heavy.sh <task|pr> <command> [args...]   # run one command under the lock, exit = its exit code
#   . scripts/cook-heavy.sh; cook_heavy <task|pr> <command> [args...]
#
# Re-entrant: the command runs with COOK_HEAVY_HELD=1, so a heavy command started inside it (local CI step ->
# make test) runs at once instead of waiting for its own parent. Without flock (macOS dev machine) the command
# runs unlocked with a warning. COOK_HEAVY_OFF=1 skips the lock (never in cook2).
cook_heavy() {
  local label=${1:?usage: cook_heavy <task|pr> <command> [args...]}; shift
  [ $# -gt 0 ] || { echo "cook_heavy: no command" >&2; return 2; }
  if [ -n "${COOK_HEAVY_HELD:-}" ] || [ -n "${COOK_HEAVY_OFF:-}" ]; then "$@"; return; fi
  if ! command -v flock >/dev/null 2>&1; then
    echo "cook-heavy: flock not found, running without the machine-wide heavy lock" >&2
    "$@"; return
  fi
  local dir=${COOK_HEAVY_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/cook-heavy} fd rc waiter=""
  mkdir -p "$dir" || return 2
  exec {fd}>>"$dir/heavy.lock" || return 2
  if ! flock -n "$fd"; then
    # Blocking wait, in flock's order; the notice re-reads the file so it names the current holder.
    # The sleep is killed with the loop: an orphan sleep would keep the caller's stderr pipe open for up to 60 s.
    ( s=""; trap 'kill "$s" 2>/dev/null; exit 0' TERM
      while :; do
        echo "đang chờ bộ test nặng của $(head -n1 "$dir/heavy.lock" 2>/dev/null)" >&2
        sleep 60 & s=$!; wait "$s"
      done ) {fd}>&- &
    waiter=$!
    flock "$fd"; rc=$?
    kill "$waiter" 2>/dev/null; wait "$waiter" 2>/dev/null
    [ "$rc" -eq 0 ] || { exec {fd}>&-; echo "cook-heavy: flock failed ($rc)" >&2; return 2; }
  fi
  # Overwrite (not append): truncating the file keeps the lock, which belongs to the open file, not its content.
  printf 'spamkt %s %s %s\n' "$(printf '%s' "$label" | tr -s ' \n\t' '_')" "$BASHPID" "$(date -Iseconds)" > "$dir/heavy.lock"
  # The command does not inherit the lock fd: a daemon it leaves behind must not keep the lock.
  COOK_HEAVY_HELD=1 "$@" {fd}>&-; rc=$?
  : > "$dir/heavy.lock"  # empty while still holding the lock, as the shared spec says: no stale holder line
  exec {fd}>&-
  return "$rc"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  [ $# -ge 2 ] || { echo "usage: scripts/cook-heavy.sh <task|pr> <command> [args...]" >&2; exit 2; }
  cook_heavy "$@"
fi
