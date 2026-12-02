#!/bin/bash
# CPU split for the SPRINT GATE only (owner decisions 02/12/2026: the CPU sets of workshopman-crm scripts/cpuset-guard.sh;
# pin when the sprint gate starts, unpin when it ends; the task gate is light and is never pinned; no service runs
# outside the gate). scripts/cook-local-ci.sh (COOK_CI_TIER=sprint) starts `watch` once it holds the CI lock and, on any
# exit, stops it and runs `free`. If the gate dies without its cleanup (SIGKILL), `watch` sees its parent gone within
# 5 s, frees and exits: it never outlives the gate.
#   mode parallel (COOK_CI_PARALLEL=1, two test lanes):
#     CPUs 0,1,6,7   : test lane 1, the API Vitest projects                        (compose project spa-localci-<hash>-l1)
#     CPUs 2,3,4,8,9 : the gate's other lane (other Vitest projects, test-sql, test-migrate-gate, web-check, web-build,
#                      build-images, smoke-zalo)                                    (spa-localci-<hash>)
#   mode normal (one lane): the whole gate on CPUs 0-4,6-9 (both gate sets).
#   both modes: cook2 lanes running meanwhile (spamkt-cook2-*: lane and leader dev stacks) on CPUs 5,10,11.
# Everything else (the dev stack spamkt-*, stacks of worktrees run by hand, other projects) is never touched. BuildKit's
# image builds (build-images) run in the Docker daemon, not in a container, and are not pinned.
# Docker places containers in its own cgroup, so taskset on the caller cannot limit them: `docker update --cpuset-cpus`
# does, and also changes the set of a running or stopped container. Sets are overridable through SPA_CPUS_ISO /
# SPA_CPUS_GATE / SPA_CPUS_LANES (another core count or numbering: /sys/devices/system/cpu/cpu*/topology/thread_siblings_list).
#   scripts/cpuset-guard.sh watch <parallel|normal> <gate pid>  # pin running containers, then each new one; ends with the gate
#   scripts/cpuset-guard.sh free                                # every container of these names gets every CPU back
#   scripts/cpuset-guard.sh --classify <parallel|normal> <name> # the set that name gets (empty: left alone)
set -u
# Sets follow PHYSICAL cores: this i7-9850H has 6 cores x 2 threads and Linux numbers hyperthread siblings as (n, n+6).
# Lane 1 owns physical cores 0,1 whole; the gate's other lane owns 2,3 whole plus thread 4; cook2 lanes get 5,10,11.
ISO=${SPA_CPUS_ISO:-0,1,6,7}; GATE=${SPA_CPUS_GATE:-2,3,4,8,9}; LANES=${SPA_CPUS_LANES:-5,10,11}
ALL="0-$(($(getconf _NPROCESSORS_ONLN) - 1))"
classify() { # $1 mode, $2 container name
  case "$2" in
    # Compose names containers <project>-<service>-<n> and <project>-<service>-run-<id>; the hash and run ids are hex.
    spa-localci-*-l1-*|spa-localci-*-l1_*) echo "$ISO" ;;
    spa-localci-*|spa-localci_*) if [ "$1" = parallel ]; then echo "$GATE"; else echo "$ISO,$GATE"; fi ;;
    spamkt-cook2-*|spamkt-cook2_*) echo "$LANES" ;;
    *) echo "" ;;
  esac
}
set_cpus() { # $1 id, $2 name, $3 set; nothing when the container already has it (a never-pinned one has every CPU)
  local cur; cur=$(docker inspect -f '{{.HostConfig.CpusetCpus}}' "$1" 2>/dev/null)
  [ "$cur" = "$3" ] && return 0
  [ -z "$cur" ] && [ "$3" = "$ALL" ] && return 0
  docker update --cpuset-cpus "$3" "$1" >/dev/null 2>&1 && echo "$(date '+%F %T') $2 -> $3"
}
split_running() { # $1 mode
  local id name set
  docker ps --format '{{.ID}} {{.Names}}' | while read -r id name; do
    set=$(classify "$1" "$name"); [ -n "$set" ] && set_cpus "$id" "$name" "$set"
  done
}
free_all() { # stopped containers too (-a): one stopped during the gate would keep its set when started again
  local id name
  docker ps -a --format '{{.ID}} {{.Names}}' | while read -r id name; do
    [ -n "$(classify parallel "$name")" ] && set_cpus "$id" "$name" "$ALL"
  done
}
case "${1:-}" in
  --classify) classify "${2:-}" "${3:-}" ;;
  free) free_all ;;
  watch)
    mode=${2:-}; parent=${3:-}
    case "$mode" in parallel|normal) ;; *) echo "cpuset-guard: watch <parallel|normal> <gate pid>" >&2; exit 2 ;; esac
    [[ "$parent" =~ ^[0-9]+$ ]] || { echo "cpuset-guard: watch needs the gate's pid" >&2; exit 2; }
    # Follow start events first, so a container started while the running ones are pinned is not missed.
    docker events --filter type=container --filter event=start --format '{{.Actor.ID}} {{.Actor.Attributes.name}}' |
      while read -r id name; do set=$(classify "$mode" "$name"); [ -n "$set" ] && set_cpus "$id" "$name" "$set"; done &
    split_running "$mode"
    # The gate's cleanup stops this process group; a gate that died without cleanup is noticed here.
    while kill -0 "$parent" 2>/dev/null; do sleep 5; done
    echo "$(date '+%F %T') gate pid $parent gone without its cleanup: freeing the CPUs"
    free_all
    # Our own process group (setsid) holds the docker events pipeline; without setsid, end the pipeline's jobs only.
    if [ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ]; then kill -TERM -- "-$$" 2>/dev/null; else kill $(jobs -p) 2>/dev/null; fi
    exit 0 ;;
  *) echo "usage: cpuset-guard.sh watch <parallel|normal> <gate pid> | free | --classify <parallel|normal> <name>" >&2; exit 2 ;;
esac
