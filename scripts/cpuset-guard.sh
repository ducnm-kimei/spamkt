#!/bin/bash
# Pin spamkt CI/lane containers to fixed CPU sets as soon as they start (owner request 02/12/2026, ported from
# workshopman-crm scripts/cpuset-guard.sh), so a gate or a lane never spreads over the whole machine shared with
# workshopman-crm:
#   CPUs 0,1,2,3,4,6,7,8,9 : local CI of task and sprint gates, smoke-zalo, e2e-zalo (compose projects spa-localci-*)
#   CPUs 5,10,11           : cook2 lanes (spamkt-cook2-*: lane dev stacks)
# Everything else (the dev stack spamkt-*, stacks of worktrees run by hand, other projects) is left alone.
# The gate set is the union of workshopman-crm's isolation and gate sets: the machine-wide heavy lock
# (scripts/cook-heavy.sh) already keeps the two repos from running their heavy test suites at the same time, so a spamkt
# gate takes the cores a workshopman-crm gate would use. The lane set is the one workshopman-crm lanes use (lanes stay light).
# Docker places containers in its own cgroup, so taskset/systemd-run on the caller cannot limit them: the guard watches
# `docker events` and applies `docker update --cpuset-cpus` right after each start. Sets are overridable through
# SPA_CPUS_GATE / SPA_CPUS_LANES (a machine with another core count or numbering: see
# /sys/devices/system/cpu/cpu*/topology/thread_siblings_list).
# Run as a user service: make cpuset-guard (install/restart) / make cpuset-guard-stop.
set -u
# Sets follow PHYSICAL cores: this i7-9850H has 6 cores x 2 threads and Linux numbers hyperthread siblings as (n, n+6).
# The gate owns physical cores 0-3 whole plus thread 4; lanes get thread 5 and 10,11 (siblings 4/10 and 5/11 are split
# exactly as in workshopman-crm).
GATE=${SPA_CPUS_GATE:-0,1,2,3,4,6,7,8,9}; LANES=${SPA_CPUS_LANES:-5,10,11}
classify() {
  case "$1" in
    spa-localci-*|spa-localci_*) echo "$GATE" ;;
    spamkt-cook2-*|spamkt-cook2_*) echo "$LANES" ;;
    *) echo "" ;;
  esac
}
pin() { # $1 id, $2 name
  local set; set=$(classify "$2"); [ -n "$set" ] || return 0
  if docker update --cpuset-cpus "$set" "$1" >/dev/null 2>&1; then
    echo "$(date '+%F %T') pinned $2 -> $set"
  fi
}
[ "${1:-}" = --classify ] && { classify "${2:-}"; exit 0; } # test hook: print the set a container name gets
# containers already running
docker ps --format '{{.ID}} {{.Names}}' | while read -r id name; do pin "$id" "$name"; done
# and every container that starts from now on
docker events --filter type=container --filter event=start --format '{{.Actor.ID}} {{.Actor.Attributes.name}}' |
  while read -r id name; do pin "$id" "$name"; done
