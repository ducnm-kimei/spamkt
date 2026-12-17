# Shared setup for the cook2 helpers (.claude/skills/workflow-stable/SKILL.md). Sourced, never run on its own.
#
# Sets and exports:
#   COOK2_ROOT      top of the current worktree (the cook2 control worktree when run by /cook2)
#   COOK2_HELPERS   this directory
#   COOK2_SPRINT    the cook2 target (S2 or S2-03): env, else the control worktree name (spamkt-cook2-s2),
#                   else the most recently updated .cook2/<target>/state.json
#   COOK2_BASE      integration branch: always dev (an inherited value is ignored)
#   COOK2_CMP_BASE / COOK2_GATE_SRC / COOK2_TRIAL  comparison base, trusted gate source ref, and 1 only inside a validated candidate-branch
#                   trial (cook2_trial_init; env set by the Jev executor, see scripts/wfcoc/jev/trial.py). Production: dev, origin/dev, empty.
#   COMPOSE_PROJECT_NAME  env, else .env, else the worktree directory name in lower case. Every make /
#                   docker compose call of cook2 runs under it, so the owner's main stack is never touched.
# Helpers:
#   cook2_dir <task>   working directory of a task: .cook2/<target>/<task> in sprint mode, .cook2/<target>
#                      when the target is the task itself
#   cook2_die <msg>    print and exit 1
#   cook2_now          UTC timestamp (date -Is does not exist on macOS)
#   cook2_mark_running this script counts as work in progress for the runner until it exits
#   cook2_single <name> [what] [dir]  only one live process holds <name> (per target, or per <dir>); a second one exits 75 at once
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
  if [[ "$wt" =~ -(cook2|wfcoc-jev)-(s[0-9]+(-[0-9]+)?)$ ]]; then
    COOK2_SPRINT=$(printf '%s' "${BASH_REMATCH[2]}" | tr '[:lower:]' '[:upper:]')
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
# Comparison base and trusted gate source. Production: dev and origin/dev. A candidate-branch trial (cook2_trial_init, below)
# moves ONLY these two: the PR/diff base becomes the trial feature branch and the gate/classifier source the pinned tooling commit.
COOK2_CMP_BASE=$COOK2_BASE
COOK2_GATE_SRC="origin/$COOK2_BASE"
COOK2_TRIAL=""

# The main checkout's stack is "spamkt": a helper must never run against it.
if [ "$COMPOSE_PROJECT_NAME" = "spamkt" ] && [ -z "${COOK2_ALLOW_MAIN_STACK:-}" ]; then
  echo "cook2: COMPOSE_PROJECT_NAME=spamkt is the owner's main stack; run inside the cook2 worktree" >&2
  exit 1
fi
export COOK2_ROOT COOK2_HELPERS COOK2_SPRINT COOK2_BASE COMPOSE_PROJECT_NAME
export PYTHONPYCACHEPREFIX=/dev/null PYTHONDONTWRITEBYTECODE=1 PYTHONSAFEPATH=1   # no foreign bytecode or cwd-module imports in trusted helpers

# Validated trial context (S11-01/S11-02 on a feature branch). Only the fixed Jev executor sets COOK2_TRIAL_GRANT/BASE/TOOLING; they
# are re-validated here against the owner-private grant, the registered workflow and live git (scripts/wfcoc/jev-trial.py context),
# so a partial or forged set refuses instead of falling back to dev. Without COOK2_TRIAL_GRANT nothing changes.
# Sets COOK2_TRIAL=1, COOK2_CMP_BASE=<feature branch>, COOK2_GATE_SRC=<tooling sha>, COOK2_TRIAL_CONTEXT=<json>.
# $1 (optional, but every publishing helper passes it): the ACTUAL target argv of the helper (ship.sh/finish.sh <task>). It is checked
# on its own, independent of the enclosing COOK2_SPRINT (a legacy sprint coordinator exports COOK2_SPRINT=S11 and then calls
# `ship.sh S11-01`), and a validated trial context is bound to exactly its own target, never to another task.
cook2_trial_init() {
  local target=${1:-} any="${COOK2_TRIAL_GRANT:-}${COOK2_TRIAL_BASE:-}${COOK2_TRIAL_TOOLING:-}"
  if [ -z "$any" ]; then
    # A registered trial reaching a dev publication helper WITHOUT the executor's validated context is the legacy coordinator
    # falling through (Jev off/inactive/rolled back): refuse instead of defaulting to dev.
    [ -z "$target" ] || cook2_trial_forbid "$(basename "$0") (dev publication)" "$target"
    cook2_trial_forbid "$(basename "$0") (dev publication)"
    return 0
  fi
  [ -n "${COOK2_TRIAL_GRANT:-}" ] && [ -n "${COOK2_TRIAL_BASE:-}" ] && [ -n "${COOK2_TRIAL_TOOLING:-}" ] \
    || cook2_die "trial context is partial (needs COOK2_TRIAL_GRANT, COOK2_TRIAL_BASE and COOK2_TRIAL_TOOLING): refusing"
  [[ "$COOK2_TRIAL_TOOLING" =~ ^[0-9a-f]{40}$ ]] || cook2_die "trial tooling must be a full commit sha"
  [[ "$COOK2_TRIAL_BASE" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] && [[ "$COOK2_TRIAL_BASE" != *..* ]] \
    && [[ "$COOK2_TRIAL_BASE" != dev && "$COOK2_TRIAL_BASE" != main && "$COOK2_TRIAL_BASE" != cook2/* ]] \
    || cook2_die "trial base '$COOK2_TRIAL_BASE' is not a feature branch (never dev, main or a phase branch)"
  [ -n "$COOK2_SPRINT" ] || cook2_die "trial context needs COOK2_SPRINT"
  [ -z "$target" ] || [ "$target" = "$COOK2_SPRINT" ] \
    || cook2_die "trial context is bound to $COOK2_SPRINT; $(basename "$0") was asked for $target: refusing (a trial context never publishes another task)"
  COOK2_TRIAL_CONTEXT=$(python3 "$COOK2_ROOT/scripts/wfcoc/jev-trial.py" context --root "$COOK2_ROOT" --target "$COOK2_SPRINT" \
    --grant "$COOK2_TRIAL_GRANT" --base "$COOK2_TRIAL_BASE" --tooling "$COOK2_TRIAL_TOOLING") \
    || cook2_die "trial context refused (grant, target, base, tooling or accepted tip); nothing was changed"
  COOK2_TRIAL=1; COOK2_CMP_BASE=$COOK2_TRIAL_BASE; COOK2_GATE_SRC=$COOK2_TRIAL_TOOLING
  export COOK2_TRIAL COOK2_CMP_BASE COOK2_GATE_SRC COOK2_TRIAL_CONTEXT
}

cook2_die() {
  echo "cook2: $*" >&2
  exit 1
}

# True when <target> (default: this run's) is a registered candidate-branch trial, seen in this worktree or in the target's cook2
# control worktree: the sticky <target>/trial/config.json or a trial publication registration. Independent of every COOK2_TRIAL_*
# variable and of the Jev mode, so a legacy fallback cannot make a trial look like an ordinary target.
cook2_trial_registered() {
  local t=${1:-$COOK2_SPRINT} d
  [ -n "$t" ] || return 1
  for d in "$COOK2_ROOT" "$(cook2_wt "$t")" "$(wfcoc_jev_wt "$t")"; do
    [ -n "$d" ] || continue
    cook2_trial_marker "$d" "$t" && return 0
  done
  return 1
}
# Refuse, for a registered trial, a helper that publishes to or marks done on dev. $1 what, $2 target (default COOK2_SPRINT).
cook2_trial_forbid() {
  if cook2_trial_registered "${2:-}"; then
    cook2_die "$1 refused: ${2:-$COOK2_SPRINT} is a registered candidate-branch trial; it never publishes to dev or marks dev done (use the validated trial path, or revoke the trial deliberately)"
  fi
  return 0
}

cook2_now() { date -u +%FT%TZ; }

# shellcheck source=scripts/cook2-lib.sh
. "$COOK2_HELPERS/../cook2-lib.sh"   # cook_lock / cook_unlock
# Files and lock dirs removed when the helper exits (cook2_mark_running, cook2_single share one EXIT trap).
COOK2_EXIT_FILES=()
cook2_on_exit() { [ "${#COOK2_EXIT_FILES[@]}" -gt 0 ] && rm -rf "${COOK2_EXIT_FILES[@]}"; return 0; }
cook2_mark_running() {
  COOK2_RUNNING_FILE="$COOK2_ROOT/.cook2/$COOK2_SPRINT/running/$$"
  mkdir -p "$(dirname "$COOK2_RUNNING_FILE")" && : > "$COOK2_RUNNING_FILE"
  COOK2_EXIT_FILES+=("$COOK2_RUNNING_FILE"); trap cook2_on_exit EXIT
}
# ONE TASK-LEVEL RUN AT A TIME (owner rule 11/12/2026): a second phase.sh for the same task (a retried tool call, a new session
# after a rotation while the old run still works, two sessions) would start a second implementer on the same worktree and pay
# twice. The second caller gets exit 75 at once and must wait for the running one (its pid and phase are printed).
cook2_single() { # $1 lock name, $2 what (shown to a second caller), $3 lock directory (default: this target's, per worktree)
  local d="${3:-$COOK2_ROOT/.cook2/$COOK2_SPRINT}/lock-$1" pid rc
  pid=$(cook_lock "$d"); rc=$?
  case $rc in
    0) ;;
    1) echo "cook2: $1 đang chạy (pid ${pid:-?}: $(cat "$d.what" 2>/dev/null)). KHÔNG chạy lần hai: chờ tiến trình đó xong (kill -0 ${pid:-?}) rồi đọc kết quả của nó." >&2
       exit 75 ;;
    *) echo "cook2: không tạo được khóa $d" >&2; exit 2 ;;
  esac
  printf '%s %s\n' "${2:-}" "$(cook2_now)" > "$d.what"
  COOK2_EXIT_FILES+=("$d" "$d.what"); trap cook2_on_exit EXIT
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

# A check that failed only because the network flaked (Docker Hub or the npm registry did not answer in time) is not a
# code failure: it must not open a paid fix round. 14/12/2026, S13-01b: `make lint` died with "TLS handshake timeout" on
# registry-1.docker.io and an automatic Sonnet round was spent only to answer "I changed nothing". A heap OOM is NOT
# listed: it can be caused by the code (a type that explodes tsc), so it stays a normal red.
cook2_net_flake() { # $1 log -> 0 when the log shows a network flake
  perl -pe 's/\e\[[0-9;?]*[a-zA-Z]//g' < "$1" | grep -qE \
    'TLS handshake timeout|failed to resolve source metadata|registry-1\.docker\.io.*(timeout|EOF|refused|reset)|i/o timeout|connection reset by peer|no such host|Temporary failure in name resolution|EAI_AGAIN|ETIMEDOUT|ECONNRESET|dial tcp .*: (connect|i/o)'
}
# cook2_net_retry <log> <append|trunc> <cmd...>: run the command; when it fails and its output shows a network flake, run it
# again (COOK2_NET_RETRIES, default 2, COOK2_NET_RETRY_SLEEP seconds apart, default 20). The log gets the last attempt.
cook2_net_retry() {
  local log=$1 mode=$2 tries=${COOK2_NET_RETRIES:-2} n=0 tmp rc
  shift 2
  while :; do
    tmp=$(mktemp)
    "$@" > "$tmp" 2>&1; rc=$?
    if [ "$mode" = append ]; then cat "$tmp" >> "$log"; else cat "$tmp" > "$log"; fi
    if [ "$rc" -eq 0 ] || ! cook2_net_flake "$tmp" || [ "$n" -ge "$tries" ]; then rm -f "$tmp"; return "$rc"; fi
    rm -f "$tmp"; n=$((n + 1))
    echo "verify: network flake in '$*', retry $n/$tries in ${COOK2_NET_RETRY_SLEEP:-20}s" >&2
    sleep "${COOK2_NET_RETRY_SLEEP:-20}"
  done
}
