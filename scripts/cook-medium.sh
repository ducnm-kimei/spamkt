#!/usr/bin/env bash
# Machine-wide "medium" queue for the steps between a quick command and a heavy suite: lint, gen-check, migrate,
# web-check, web-test (docs/plan/workflow/resource-diet.md). Unlike cook-heavy.sh (ONE suite at a time, a contract shared
# with workshopman-crm) this one is a counting semaphore plus a load guard, so it never changes that contract.
# Copied from workshopman-crm (#3442), plus the no-flock fallback below (as cook-heavy.sh): both repositories share the
# slots, keep the two copies in step.
#
#   scripts/cook-medium.sh <cmd...>                  # run a command in one of N slots, exit with its status
#   . scripts/cook-medium.sh; cook_medium <cmd...>   # same as a function
#
#   slots   COOK_MEDIUM_SLOTS (default 2): flock(2) on <dir>/medium.<i>.lock, first free slot wins, polled every 2 s.
#   load    before taking a slot, wait while load1 > COOK_MEDIUM_LOAD_MAX (default 0.8 x cores) for at most
#           COOK_MEDIUM_LOAD_WAIT seconds (default 600), then run anyway: a guard against piling on, never a deadlock.
#           load1 comes from /proc/loadavg, else macOS `sysctl vm.loadavg`; unreadable => no waiting. The workshopman-crm
#           copy needs the same macOS port.
#   dir     COOK_MEDIUM_DIR (default ${XDG_CACHE_HOME:-$HOME/.cache}/cook-medium).
#   nesting COOK_MEDIUM_HELD=1 marks children of a holder: they run directly, so a medium step that calls another cannot
#           deadlock on its own slot. The slot dies with the holding process (the kernel drops the flock).
#   notice  a waiter prints "đang chờ slot vừa ..." to stderr at once and every 60 s (COOK_MEDIUM_NOTICE_SECS, tests only).
cook_medium_load1() {
  local v
  v=$(cut -d' ' -f1 "${COOK_MEDIUM_LOADAVG_FILE:-/proc/loadavg}" 2>/dev/null)
  if ! printf '%s' "$v" | grep -Eq '^[0-9]+([.][0-9]+)?$'; then
    v=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}')
    printf '%s' "$v" | grep -Eq '^[0-9]+([.][0-9]+)?$' || return 1
  fi
  printf '%s\n' "$v"
}
cook_medium() {
  [ $# -gt 0 ] || { echo "usage: cook_medium <cmd...>" >&2; return 2; }
  if [ "${COOK_MEDIUM_HELD:-}" = 1 ]; then "$@"; return $?; fi
  # No flock(1) (macOS without util-linux): run directly, like cook-heavy.sh, never spin on the slots.
  command -v flock >/dev/null 2>&1 || { echo "cook_medium: flock not found, running without the medium queue" >&2; "$@"; return $?; }
  local dir=${COOK_MEDIUM_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/cook-medium}
  local slots=${COOK_MEDIUM_SLOTS:-2} cores max wait_s every=${COOK_MEDIUM_NOTICE_SECS:-60}
  local i fd rc waited=0 last=0 load
  cores=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)
  max=${COOK_MEDIUM_LOAD_MAX:-$(awk -v c="$cores" 'BEGIN { printf "%.1f", c * 0.8 }')}
  wait_s=${COOK_MEDIUM_LOAD_WAIT:-600}
  mkdir -p "$dir" || return 2
  # 1. load guard; once it has given up in this shell, later steps skip it (a gate never waits 600 s per step)
  [ -n "${COOK_MEDIUM_LOAD_GAVE_UP:-}" ] && max=999999
  while load=$(cook_medium_load1) && awk -v l="$load" -v m="$max" 'BEGIN { exit !(l > m) }'; do
    [ "$waited" -lt "$wait_s" ] || { echo "cook_medium: load $load > $max for ${wait_s}s, running anyway" >&2; COOK_MEDIUM_LOAD_GAVE_UP=1; export COOK_MEDIUM_LOAD_GAVE_UP; break; }
    [ $((waited - last)) -lt "$every" ] && [ "$waited" -gt 0 ] || { echo "đang chờ máy bớt tải (load1 $load > $max)" >&2; last=$waited; }
    sleep 2; waited=$((waited + 2))
  done
  # 2. a free slot
  while :; do
    for ((i = 1; i <= slots; i++)); do
      exec {fd}<>"$dir/medium.$i.lock" || return 2
      if flock -n "$fd"; then
        printf '%s %s %s\n' "${COOK_HEAVY_WHO:-$(basename "$PWD")}" "$BASHPID" "$(date -u +%FT%TZ)" > "$dir/medium.$i.lock"
        export COOK_MEDIUM_HELD=1
        "$@" {fd}>&-; rc=$?
        unset COOK_MEDIUM_HELD
        : > "$dir/medium.$i.lock"
        exec {fd}>&-
        return $rc
      fi
      exec {fd}>&-
    done
    [ $((waited - last)) -lt "$every" ] && [ "$waited" -gt 0 ] || { echo "đang chờ slot vừa (mọi $slots slot đang bận)" >&2; last=$waited; }
    sleep 2; waited=$((waited + 2))
  done
}
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  cook_medium "$@"; exit $?
fi
