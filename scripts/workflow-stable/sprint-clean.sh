#!/usr/bin/env bash
# End-of-sprint Docker cleanup (owner decision 09/12/2026, docs/plan/workflow/resource-diet.md; ported from
# workshopman-crm scripts/cook2-helpers/sprint-clean.sh, #3442). cook2-lane-close.sh removes a lane's Compose project
# when the lane closes; what stays behind is a lane whose runner died before closing, and the lane's side objects
# (<lane project>-<suffix> projects, the unlabelled <lane project>-zalo-nm volume). Once the sprint gate is green,
# sprint-gate-run.sh calls this to drop every one of them for the sprint.
#
#   scripts/workflow-stable/sprint-clean.sh <sprint> [--dry-run]     (also: make sprint-clean S=S10 [ARGS=--dry-run])
#
# Lane projects are spamkt-cook2-<task> (the worktree's name, lower case: spamkt-cook2-s10-05f), side projects
# spamkt-cook2-<task>-<suffix>; never spamkt-cook2-<sprint> (the sprint leader's own stack). A project is skipped while
# its task's runner still runs; a lane's MAIN project (its dev database) goes only once the task is finished
# (scripts/workflow-stable/finished.sh task): a paused or crashed lane resumes on its own data. Worktrees are not
# touched (cook2-lane-close.sh removes them, and one holding uncommitted work stays for the owner).
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
S=${1:?usage: sprint-clean.sh <sprint> [--dry-run]}
DRY=; [ "${2:-}" = --dry-run ] && DRY=1
[[ "$S" =~ ^S[0-9]+$ ]] || { echo "sprint-clean: sprint must look like S10, got '$S'" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "sprint-clean: docker unavailable, nothing done"; exit 0; }
s=$(printf '%s' "$S" | tr 'A-Z' 'a-z')
lane_re="^spamkt-cook2-$s-[0-9]+[a-z0-9]*(-[a-z0-9-]+)?$"
# Task id from a project name: only the sprint prefix goes upper case (s10-05f -> S10-05f, the id the task table, the
# runner's command line and .cook2/done use); runner and finished checks also accept an upper-case suffix letter.
task_of() { printf '%s' "$1" | sed -E "s/^spamkt-cook2-($s-[0-9]+[a-z0-9]*).*/\1/; s/^s/S/"; }
running() { pgrep -if "cook2-runner\.sh $1([[:space:]]|$)" >/dev/null 2>&1; }
finished() { bash "$HERE/finished.sh" task "$1" >/dev/null 2>&1 || bash "$HERE/finished.sh" task "$(printf '%s' "$1" | tr 'a-z' 'A-Z')" >/dev/null 2>&1; }
projects=$({ docker ps -a --format '{{.Label "com.docker.compose.project"}}'
  docker volume ls --format '{{.Label "com.docker.compose.project"}}'
  docker network ls --format '{{.Label "com.docker.compose.project"}}'; } 2>/dev/null | grep -E "$lane_re" | sort -u)
run() { if [ -n "$DRY" ]; then echo "would: $*"; else "$@" >/dev/null 2>&1; fi; }
n=0
for p in $projects; do
  task=$(task_of "$p")
  if running "$task"; then echo "sprint-clean: $p kept ($task still running)"; continue; fi
  if [ "$p" = "spamkt-cook2-$(printf '%s' "$task" | tr 'A-Z' 'a-z')" ] && ! finished "$task"; then
    echo "sprint-clean: $p kept ($task not finished: paused or unfinished lane)"; continue
  fi
  label="label=com.docker.compose.project=$p"
  ids=$(docker ps -aq --filter "$label")
  # shellcheck disable=SC2086
  [ -n "$ids" ] && run docker rm -f $ids
  vols=$(docker volume ls -q --filter "$label")
  # shellcheck disable=SC2086
  [ -n "$vols" ] && run docker volume rm -f $vols
  nets=$(docker network ls -q --filter "$label")
  # shellcheck disable=SC2086
  [ -n "$nets" ] && run docker network rm $nets
  imgs=$(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E "^$p-[a-z0-9_-]+:" || true)
  # shellcheck disable=SC2086
  [ -n "$imgs" ] && run docker image rm -f $imgs
  echo "sprint-clean: $p ($(wc -w <<<"$ids" | tr -d ' ') containers, $(wc -w <<<"$vols" | tr -d ' ') volumes, $(wc -w <<<"$imgs" | tr -d ' ') images)"
  n=$((n + 1))
done
# Unlabelled node_modules volumes of a lane's gateway: <lane project>-zalo-nm
for v in $(docker volume ls -q | grep -E "^spamkt-cook2-$s-[0-9]+[a-z0-9]*-zalo-nm$"); do
  task=$(task_of "$v")
  running "$task" && continue
  run docker volume rm -f "$v"; echo "sprint-clean: volume $v"
done
echo "sprint-clean: $S done, $n project(s)${DRY:+ (dry run, nothing removed)}"
