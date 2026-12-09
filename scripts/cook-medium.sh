#!/usr/bin/env bash
# Machine-wide TEST QUEUE (owner 09/12/2026, docs/plan/workflow/resource-diet.md #6): at most COOK_MEDIUM_SLOTS test/lint
# runs at once on the whole machine, every lane and every project that uses the same lock dir (spamkt included), the rest
# wait their turn. Used by the Makefile ($(Q): test, lint, web-check, web-e2e, bare, ...), by cook-local-ci.sh's medium steps,
# and by hand/agents: `scripts/cook-medium.sh docker compose run --rm tools go test ./...` (the guard hook asks for it). Unlike cook-heavy.sh (ONE suite at a time, a contract shared
# with the spamkt repo; copy of workshopman-crm ae9b880 plus the no-flock fallback below, keep the two in step) this one is a counting semaphore plus a load guard, so it never changes that contract.
#
#   scripts/cook-medium.sh <cmd...>                  # run a command in one of N slots, exit with its status
#   . scripts/cook-medium.sh; cook_medium <cmd...>   # same as a function
#   . scripts/cook-medium.sh; cook_medium_all <cmd...>  # take EVERY slot (sprint/full gate): the machine runs nothing else
#
#   slots   COOK_MEDIUM_SLOTS (default 2; owner 09/12/2026: two test runs fill the 12 cores): flock(2) on <dir>/medium.<i>.lock, first free slot wins, polled every 2 s.
#   load    before taking a slot, wait while load1 > COOK_MEDIUM_LOAD_MAX (default 0.8 x cores) for at most
#           COOK_MEDIUM_LOAD_WAIT seconds (default 180), then run anyway: a guard against piling on, never a deadlock.
#   dir     COOK_MEDIUM_DIR (default ${XDG_CACHE_HOME:-$HOME/.cache}/cook-medium).
#   nesting COOK_MEDIUM_HELD=1 marks children of a holder: they run directly, so a medium step that calls another cannot
#           deadlock on its own slot. The slot dies with the holding process (the kernel drops the flock).
#   notice  a waiter prints "đang chờ slot vừa ..." to stderr at once and every 60 s (COOK_MEDIUM_NOTICE_SECS, tests only).
cook_medium() {
  [ $# -gt 0 ] || { echo "usage: cook_medium <cmd...>" >&2; return 2; }
  if [ "${COOK_MEDIUM_HELD:-}" = 1 ]; then "$@"; return $?; fi
  # No flock(1) (macOS without util-linux): run directly, like cook-heavy.sh, never spin on the slots.
  command -v flock >/dev/null 2>&1 || { echo "cook_medium: flock not found, running without the medium queue" >&2; "$@"; return $?; }
  local dir=${COOK_MEDIUM_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/cook-medium}
  local slots=${COOK_MEDIUM_SLOTS:-2} cores max wait_s every=${COOK_MEDIUM_NOTICE_SECS:-60}
  local i fd rc waited=0 last=0 load
  cores=$(nproc 2>/dev/null || echo 4)
  max=${COOK_MEDIUM_LOAD_MAX:-$(awk -v c="$cores" 'BEGIN { printf "%.1f", c * 0.8 }')}
  wait_s=${COOK_MEDIUM_LOAD_WAIT:-180}
  mkdir -p "$dir" || return 2
  # 1. load guard; once it has given up in this shell, later steps skip it (a gate never waits 180 s per step)
  [ -n "${COOK_MEDIUM_LOAD_GAVE_UP:-}" ] && max=999999
  while load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null) && awk -v l="$load" -v m="$max" 'BEGIN { exit !(l > m) }'; do
    [ "$waited" -lt "$wait_s" ] || { echo "cook_medium: load $load > $max for ${wait_s}s, running anyway" >&2; COOK_MEDIUM_LOAD_GAVE_UP=1; export COOK_MEDIUM_LOAD_GAVE_UP; break; }
    [ $((waited - last)) -lt "$every" ] && [ "$waited" -gt 0 ] || { echo "đang chờ máy bớt tải (load1 $load > $max)" >&2; last=$waited; }
    sleep 2; waited=$((waited + 2))
  done
  # 2. a free slot, never while an all-holder (sprint/full gate) is waiting or running: it holds <dir>/all.lock, so new runs
  # queue behind it instead of slipping into a slot it is draining
  while :; do
    exec {fd}<>"$dir/all.lock" || return 2
    if ! flock -n -s "$fd"; then
      exec {fd}>&-
      [ $((waited - last)) -lt "$every" ] && [ "$waited" -gt 0 ] || { echo "đang chờ: cổng sprint đang chạy một mình" >&2; last=$waited; }
      sleep 2; waited=$((waited + 2)); continue
    fi
    exec {fd}>&-
    for ((i = 1; i <= slots; i++)); do
      exec {fd}<>"$dir/medium.$i.lock" || return 2
      if flock -n "$fd"; then
        printf '%s %s %s\n' "${COOK_HEAVY_WHO:-$(basename "$PWD")}" "$BASHPID" "$(date -Is)" > "$dir/medium.$i.lock"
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
# Every slot, taken in order 1..N with a blocking flock (ordered, so two all-holders never deadlock; a single-slot holder never
# waits while holding, so neither can it). Used by the sprint/full gate: it drains the running test runs, then runs alone.
cook_medium_all() {
  [ $# -gt 0 ] || { echo "usage: cook_medium_all <cmd...>" >&2; return 2; }
  if [ "${COOK_MEDIUM_HELD:-}" = 1 ]; then "$@"; return $?; fi
  # No flock(1) (macOS without util-linux): run directly, like cook-heavy.sh, never spin on the slots.
  command -v flock >/dev/null 2>&1 || { echo "cook_medium: flock not found, running without the medium queue" >&2; "$@"; return $?; }
  local dir=${COOK_MEDIUM_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/cook-medium}
  local slots=${COOK_MEDIUM_SLOTS:-2} i fd rc afd= idx=() fds=()
  mkdir -p "$dir" || return 2
  _cma_release() { local f; for f in "${fds[@]}"; do exec {f}>&-; done; [ -n "$afd" ] && exec {afd}>&-; fds=(); afd=; }
  exec {afd}<>"$dir/all.lock" || { afd=; return 2; }
  flock -n "$afd" || { echo "đang chờ một bộ test nặng khác chạy xong" >&2; flock "$afd" || { _cma_release; return 2; }; }
  # slots 1..N AND every slot file already there: a caller with an older default (3) or another project's copy must not slip
  # into a slot this shell does not count
  mapfile -t idx < <({ seq 1 "$slots"; ls "$dir" 2>/dev/null | sed -n 's/^medium\.\([0-9][0-9]*\)\.lock$/\1/p'; } | sort -n -u)
  for i in "${idx[@]}"; do
    exec {fd}<>"$dir/medium.$i.lock" || { _cma_release; return 2; }
    fds+=("$fd")
    if ! flock -n "$fd"; then
      echo "đang chờ slot $i: bộ test nặng chạy một mình, chờ các lượt test đang chạy xong" >&2
      flock "$fd" || { _cma_release; return 2; }
    fi
    printf '%s %s %s (all)\n' "${COOK_HEAVY_WHO:-$(basename "$PWD")}" "$BASHPID" "$(date -Is)" > "$dir/medium.$i.lock"
  done
  export COOK_MEDIUM_HELD=1
  ( for fd in "${fds[@]}" "$afd"; do exec {fd}>&-; done; "$@" ); rc=$?   # children do not inherit the lock fds
  unset COOK_MEDIUM_HELD
  for i in "${idx[@]}"; do : > "$dir/medium.$i.lock"; done
  _cma_release
  return $rc
}
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  cook_medium "$@"; exit $?
fi
