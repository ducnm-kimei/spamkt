#!/bin/bash
# CPU split for the SPRINT GATE only (owner decisions 02/12/2026: the CPU sets of workshopman-crm scripts/cpuset-guard.sh;
# pin when the sprint gate starts, unpin when it ends; the task gate is light and is never pinned; no service runs
# outside the gate). scripts/cook-local-ci.sh (COOK_CI_TIER=sprint) starts `watch` once it holds the CI lock and, on any
# exit, stops it and runs `free`.
#   CPUs 0,1,6,7   : test lane 1, the API Vitest projects                          (compose project spa-localci-<hash>-l1)
#   CPUs 2,3,4,8,9 : the gate's other lane (other Vitest projects, test-sql, test-migrate-gate, web-check, web-build,
#                    build-images, smoke-zalo)                                      (spa-localci-<hash>)
#   CPUs 5,10,11   : cook2 lanes running meanwhile (spamkt-cook2-*: lane and leader dev stacks)
# Everything else (the dev stack spamkt-*, stacks of worktrees run by hand, other projects) is never touched.
# Docker places containers in its own cgroup, so taskset on the caller cannot limit them: `docker update --cpuset-cpus`
# does, and also changes the set of a running container. Sets are overridable through SPA_CPUS_ISO / SPA_CPUS_GATE /
# SPA_CPUS_LANES (a machine with another core count or numbering: /sys/devices/system/cpu/cpu*/topology/thread_siblings_list).
#   scripts/cpuset-guard.sh watch                    # pin the running containers, then each one that starts, until killed
#   scripts/cpuset-guard.sh free                     # every container of the sets above gets every CPU back
#   scripts/cpuset-guard.sh --classify <container>   # the set that name gets (empty: left alone)
set -u
# Sets follow PHYSICAL cores: this i7-9850H has 6 cores x 2 threads and Linux numbers hyperthread siblings as (n, n+6).
# Lane 1 owns physical cores 0,1 whole; the gate's other lane owns 2,3 whole plus thread 4; cook2 lanes get 5,10,11.
ISO=${SPA_CPUS_ISO:-0,1,6,7}; GATE=${SPA_CPUS_GATE:-2,3,4,8,9}; LANES=${SPA_CPUS_LANES:-5,10,11}
ALL="0-$(($(getconf _NPROCESSORS_ONLN) - 1))"
classify() {
  case "$1" in
    # Compose names containers <project>-<service>-<n> and <project>-<service>-run-<id>; the hash and run ids are hex.
    spa-localci-*-l1-*|spa-localci-*-l1_*) echo "$ISO" ;;
    spa-localci-*|spa-localci_*) echo "$GATE" ;;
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
running_to() { # $1 = split (each container to its set) | free (every CPU)
  local id name set
  docker ps --format '{{.ID}} {{.Names}}' | while read -r id name; do
    set=$(classify "$name"); [ -n "$set" ] || continue
    if [ "$1" = split ]; then set_cpus "$id" "$name" "$set"; else set_cpus "$id" "$name" "$ALL"; fi
  done
}
case "${1:-}" in
  --classify) classify "${2:-}" ;;
  free) running_to free ;;
  watch)
    # Follow start events first, so a container started while the running ones are pinned is not missed.
    docker events --filter type=container --filter event=start --format '{{.Actor.ID}} {{.Actor.Attributes.name}}' |
      while read -r id name; do set=$(classify "$name"); [ -n "$set" ] && set_cpus "$id" "$name" "$set"; done &
    running_to split
    wait ;;
  *) echo "usage: cpuset-guard.sh watch | free | --classify <container name>" >&2; exit 2 ;;
esac
