#!/usr/bin/env bash
# wfcoc code writer: pick the implementer model of ONE phase with the deterministic router (complexity + file area +
# fix round) and run scripts/workflow-stable/phase.sh with it. A cheap DeepSeek-Flash coordinator calls this instead of
# phase.sh; phase.sh keeps its branch/verify/auto-fix behaviour unchanged.
#
#   scripts/wfcoc/phase-wfcoc.sh <task> <code> <branch> [base-ref]
#   scripts/wfcoc/phase-wfcoc.sh S6-11 S6-11a cook2/S6-11a-ui [base]
#   WFC_PLAN=1 scripts/wfcoc/phase-wfcoc.sh S6-11 S6-11a b        # print "provider backend model" the run would use
#   ... --print-base                                              # print the normalized base ref (dev/main -> origin/…)
# A bare `dev`/`main` base is mapped to `origin/dev`/`origin/main`: another worktree can hold the local branch stale
# (S15-21, 12/12/2026: the lane branched from an old `dev` and the test file did not exist there).
#
# Policy (scripts/wfcoc/policy.json): UI paths always DeepSeek Flash; low/medium logic DeepSeek Flash; high logic
# Sonnet; from the 2nd fix round Opus with no fallback. A provider out of usage/rate limited moves to the router's
# fallback unless it never downgrades; then exit 3 and the coordinator asks the owner. Exit codes are phase.sh's,
# plus 3 for "quota and this role never downgrades" and 70 for "the durable failure report could not be written, nothing switched"
# (phase.sh itself uses 4 for a failed verify). A failed run is classified from TRUSTED evidence only (scripts/wfcoc/jev/availability.py):
# claude's own result file (claude-<code>-<n>.json) or the wrapper's out-of-band failure record (COOK2_OC_FAILURE_FILE); never the
# phase log, which holds model prose. Only quota switches model. transient (rate limit, 5xx, network), timeout (rc 124: the tree may
# be half written, reconcile first) and everything else return phase.sh's own code. Every failure is reported to the durable Jev
# state (when enabled) BEFORE any switch; facts that already say every ordinary candidate is out of usage start nothing (exit 1).
set -uo pipefail
export COOK2_OC_HOLD_PINNED=1   # a pinned OpenCode run that hits an empty quota still holds the provider (the wfcoc leader reads it)
HERE=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
export PYTHONPYCACHEPREFIX=/dev/null PYTHONDONTWRITEBYTECODE=1 PYTHONSAFEPATH=1   # no foreign bytecode or cwd-module imports in trusted helpers
WFC_PLAN=${WFC_PLAN:-0}
WFC_PRINT_BASE=${WFC_PRINT_BASE:-0}
args=()
for a in "$@"; do
  case "$a" in
    --plan) WFC_PLAN=1 ;;
    --print-base) WFC_PRINT_BASE=1 ;;
    *) args+=("$a") ;;
  esac
done
set -- ${args[@]+"${args[@]}"}
TASK=${1:?usage: phase-wfcoc.sh <task> <code> <branch> [base-ref] [--plan] [--print-base]}
CODE=${2:?code required}
BRANCH=${3:?branch required}
BASE=${4:-}
# Never branch from a bare local ref: another worktree may hold `dev`/`main` stale (S15-21, 12/12/2026). phase.sh
# itself defaults to origin/$COOK2_BASE; map the shortcut names the coordinator sometimes passes.
case "$BASE" in
  ""|dev) BASE=origin/dev ;;
  main) BASE=origin/main ;;
esac
# Candidate-branch trial (WFC_TRIAL_BASE is exported by the trial runner from the validated grant): the explicit feature base is
# inherited instead of origin/dev, and no other base is accepted. Unset = production, unchanged.
if [ -n "${WFC_TRIAL_BASE:-}" ]; then
  case "$BASE" in origin/dev) BASE=origin/$WFC_TRIAL_BASE ;; esac
  [ "$BASE" = "origin/$WFC_TRIAL_BASE" ] || { echo "phase-wfcoc: a trial phase branches only from origin/$WFC_TRIAL_BASE, not $BASE" >&2; exit 2; }
fi
SPRINT=${COOK2_SPRINT:-}
if [ -z "$SPRINT" ]; then
  if [ -d ".cook2/$TASK" ]; then
    SPRINT=$TASK
  else
    SPRINT=""
    for d in .cook2/S[0-9]*; do [ -d "$d/$TASK" ] && { SPRINT=${d#.cook2/}; break; }; done
  fi
fi
[ -n "$SPRINT" ] || { echo "phase-wfcoc: cannot tell the sprint (set COOK2_SPRINT)" >&2; exit 2; }
export COOK2_SPRINT="$SPRINT"
if [ "$TASK" = "$SPRINT" ]; then W=".cook2/$SPRINT"; else W=".cook2/$SPRINT/$TASK"; fi

state_complexity() {
  local f v
  for f in "$W/state.json" ".cook2/$SPRINT/state.json"; do
    [ -r "$f" ] || continue
    v=$("$PY" -c 'import json,sys; print(json.load(open(sys.argv[1])).get("complexity") or "")' "$f" 2>/dev/null)
    [ -n "$v" ] && { printf '%s' "$v"; return; }
  done
}
CX=${WFC_COMPLEXITY:-$(state_complexity)}
CX=${CX:-medium}
RISK=${WFC_RISK:-${COOK3_RISK:-R1}}
FIX=${WFC_FIX_ROUND:-$(cat "$W/fix-rounds-$CODE" 2>/dev/null || echo 0)}

AREA=${WFC_JEV_AREA:-logic}
PROMPT_FILE=${WFC_JEV_APPROVED_PROMPT:-$W/prompt-$CODE.md}
if [ -z "${WFC_JEV_AREA:-}" ] && [ -r "$PROMPT_FILE" ]; then
  PATHS=()
  while IFS= read -r p; do PATHS+=("$p"); done < <(grep -oE '(apps|packages|db)/[A-Za-z0-9_./-]+|[A-Za-z0-9_./-]+\.(tsx?|jsx?|css|scss|sass|sql)' "$PROMPT_FILE" | sort -u)
  if [ "${#PATHS[@]}" -gt 0 ]; then
    AREA=$("$PY" "$HERE/router.py" area --paths "${PATHS[@]}" 2>/dev/null) || AREA=logic
  fi
fi

if [ "$WFC_PRINT_BASE" = 1 ]; then
  echo "$BASE"
  exit 0
fi
RARGS=(--role code --complexity "$CX" --area "$AREA" --risk "$RISK" --fix-round "$FIX" --task "$TASK"
       --state-dir "${WFC_JEV_STATE_DIR:-$W/jev}")
[ -z "${WFC_JEV_ASSESSMENT:-}" ] || RARGS+=(--assessment "$WFC_JEV_ASSESSMENT")
[ -z "${WFC_JEV_SCOPE_HASH:-}" ] || RARGS+=(--scope-hash "$WFC_JEV_SCOPE_HASH")
JEV_BRIEF=${WFC_JEV_TASK_BRIEF:-$W/jev/task-brief.json}
[ ! -r "$JEV_BRIEF" ] || RARGS+=(--task-brief "$JEV_BRIEF")
[ "${WFC_PLAN:-0}" != 1 ] || RARGS+=(--no-assess true)
# The stored Jev key reaches the trusted resolve helper only (same rule as the runner -> controller); phase.sh model
# subprocesses below still receive neither TYPESAFE_API_KEY nor its file.
jev_key_file() {
  local file="${TYPESAFE_API_KEY_FILE:-}" root main
  if [ -z "$file" ] && [ -z "${TYPESAFE_API_KEY:-}" ]; then
    root=$(cd "$HERE/../.." 2>/dev/null && pwd) || root=""
    [ -z "$root" ] || [ ! -s "$root/.env.jev" ] || file="$root/.env.jev"
    if [ -z "$file" ] && [ -n "$root" ]; then
      main=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || main=""
      [ -z "$main" ] || main=${main%/.git}
      [ -z "$main" ] || [ ! -s "$main/.env.jev" ] || file="$main/.env.jev"
    fi
    [ -n "$file" ] || [ ! -s "$HOME/.config/spamkt/jev.env" ] || file="$HOME/.config/spamkt/jev.env"
  fi
  printf '%s' "$file"
}
resolve_route() {
  local keyfile; keyfile=$(jev_key_file)
  if [ -n "$keyfile" ]; then
    TYPESAFE_API_KEY_FILE="$keyfile" "$PY" "$HERE/jev-cli.py" resolve "$@"
  else
    "$PY" "$HERE/jev-cli.py" resolve "$@"
  fi
}
RES=$(resolve_route "${RARGS[@]}") || exit $?
ORDER=$(printf '%s' "$RES" | "$PY" -c 'import json,sys; r=json.load(sys.stdin); [print(x["provider"],x["backend"],x["model"]) for x in [r]+r.get("fallback",[])]') || exit $?
if [ "${WFC_PLAN:-0}" = 1 ]; then printf '%s\n' "$ORDER"; exit 0; fi
NEVER=$(printf '%s' "$RES" | "$PY" -c 'import json,sys; print(1 if json.load(sys.stdin).get("never_downgrade") else 0)')
read -r UNAVAIL SKIPPED < <(printf '%s' "$RES" | "$PY" -c 'import json,sys
a = json.load(sys.stdin).get("availability") or {}
print(1 if a.get("all_unavailable") else 0, ",".join("%s/%s" % (x["provider"], x["model"]) for x in a.get("skipped", [])) or "-")')
PINNED=0; [ -z "${WFC_PROVIDER:-}${WFC_MODEL:-}" ] || PINNED=1
unset WFC_LAST_ROUTE_UNTIL
if [ "$PINNED" = 0 ]; then
  WFC_LAST_ROUTE_UNTIL=$(printf '%s' "$RES" | "$PY" -I "$HERE/jev/availability.py" fallback-deadline) || exit 2
  export WFC_LAST_ROUTE_UNTIL
fi
JEV_DIR=${WFC_JEV_STATE_DIR:-$W/jev}
unset COOK2_OC_FAILURE_FILE   # only the file made below for this attempt is trusted

fields() { # $1 provider $2 model -> "effort budget timeout"
  printf '%s' "$RES" | "$PY" -c '
import json, sys
o = json.load(sys.stdin); p, m = sys.argv[1], sys.argv[2]
pick = o if (o["provider"] == p and o["model"] == m) else next(
    (f for f in o.get("fallback", []) if f["provider"] == p and f["model"] == m), {})
eff = pick.get("effort"); bud = pick.get("max_budget_usd"); tmo = pick.get("timeout_s")
print(eff if eff else "-", bud if bud is not None else "-", tmo if tmo else "-")' "$1" "$2"
}

CLASS=execution; REASON=-; HSTATUS=-; RESETAT=-
classify_attempt() { # $1 backend $2 rc $3 claude result file (may be empty) $4 failure record file (may be empty)
  local words
  # phase.sh's own rc 4 is a failed verify after the writer finished: never evidence about the provider
  if [ "$2" != 4 ] && words=$("$PY" -I "$HERE/jev/availability.py" classify --backend "$1" --rc "$2" ${3:+--stdout-file "$3"} ${4:+--failure-file "$4"} 2>/dev/null) \
      && read -r CLASS REASON HSTATUS RESETAT <<< "$words" && [ -n "$CLASS" ]; then return 0; fi
  REASON=-; HSTATUS=-; RESETAT=-
  case "$2" in 0) CLASS=success ;; 124) CLASS=timeout ;; *) CLASS=execution ;; esac
}
report_failure() { # $1 blocked: the durable fact first, before any switch; fails closed when Jev is enabled
  local reconcile=0; [ "$CLASS" != timeout ] || reconcile=1
  "$PY" -I "$HERE/jev/availability.py" record --state-dir "$JEV_DIR" --run-id "$RUN_ID" --attempt "$attempt" \
    --provider "$provider" --backend "$backend" --model "$model" --role code --class "$CLASS" \
    --reason "$([ "$REASON" = - ] || echo "$REASON")" --http-status "$([ "$HSTATUS" = - ] || echo "$HSTATUS")" \
    --reset-at "$([ "${RESETAT:--}" = - ] || echo "$RESETAT")" \
    --never-downgrade "$NEVER" --pinned "$PINNED" --blocked "$1" --reconcile "$reconcile" >/dev/null 2>&1
}

run_phase() { # $1 provider $2 backend $3 model -> rc (phase.sh env set here)
  local provider=$1 backend=$2 model=$3 effort budget tmo
  read -r effort budget tmo < <(fields "$provider" "$model")
  if [ "$backend" = claude ]; then
    local envs=(COOK2_IMPLEMENTER=claude COOK3_MODEL="$model" COOK3_COMPLEXITY="$CX" COOK3_RISK="$RISK"
                COOK3_FIX_ROUND="$FIX" COOK3_TIMEOUT="$tmo")
    [ "$effort" != "-" ] && envs+=(COOK3_EFFORT="$effort")
    [ "$budget" != "-" ] && envs+=(COOK3_BUDGET_USD="$budget")
    env -u TYPESAFE_API_KEY -u TYPESAFE_API_KEY_FILE "${envs[@]}" bash "$HERE/../workflow-stable/phase.sh" "$TASK" "$CODE" "$BRANCH" "$BASE"
  elif [ "$backend" = codex ]; then
    if [ -z "$CODEX_HELPER" ]; then
      CODEX_HELPER=$(mktemp "${TMPDIR:-/tmp}/wfcoc-codex-worker.XXXXXX") || return 2
      cp "$HERE/codex-worker.py" "$CODEX_HELPER" || return 2
    fi
    env -u TYPESAFE_API_KEY -u TYPESAFE_API_KEY_FILE \
      WFC_CODEX_HELPER="$CODEX_HELPER" WFC_CODEX_RESULT_FILE="$FAIL_LOG" COOK2_IMPLEMENTER=codex COOK3_MODEL="$model" COOK3_TIMEOUT="$tmo" \
      bash "$HERE/../workflow-stable/phase.sh" "$TASK" "$CODE" "$BRANCH" "$BASE"
  else
    env -u TYPESAFE_API_KEY -u TYPESAFE_API_KEY_FILE \
      COOK2_OC_FAILURE_FILE="$FAIL_LOG" COOK2_IMPLEMENTER=opencode COOK2_OC_MODEL="$model" COOK2_OC_PROVIDER="$provider" \
      COOK3_COMPLEXITY="$CX" COOK3_RISK="$RISK" COOK3_FIX_ROUND="$FIX" COOK3_TIMEOUT="$tmo" \
      bash "$HERE/../workflow-stable/phase.sh" "$TASK" "$CODE" "$BRANCH" "$BASE"
  fi
}

if [ "$UNAVAIL" = 1 ]; then   # facts already say every ordinary candidate is out of usage: start nothing, never re-pay an exhausted model
  if [ -n "${WFC_JEV_JOB_RUN:-}" ]; then
    echo "wfcoc code: selected route is exhausted ($SKIPPED); returned to leader without starting a model" >&2
    exit 3
  fi
  echo "wfcoc code: every candidate reported out of usage (skipped: $SKIPPED); retry after the reported expiry" >&2
  exit 1
fi
[ "$SKIPPED" = - ] || echo "wfcoc code: skipped $SKIPPED (reported out of usage)" >&2
RUN_ID=$("$PY" -c 'import uuid; print(uuid.uuid4().hex)') || exit 2
TOTAL=$(printf '%s\n' "$ORDER" | grep -c .)
FAIL_LOG=""
CODEX_HELPER=""
trap '[ -z "${FAIL_LOG:-}" ] || rm -f "$FAIL_LOG"; [ -z "$CODEX_HELPER" ] || rm -f "$CODEX_HELPER"' EXIT
first=1; attempt=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  read -r provider backend model <<< "$line"
  if [ "$provider" = xingchi ] && [ "${WFC_LAST_ROUTE_UNTIL:-0}" -ne 0 ] && [ "$(date +%s)" -ge "$WFC_LAST_ROUTE_UNTIL" ]; then
    echo "wfcoc code: an earlier model's quota hold expired; resolve the route before retrying" >&2
    exit 75
  fi
  attempt=$((attempt + 1))
  [ "$first" = 1 ] && echo "wfcoc code: $provider/$backend/$model (complexity $CX, area $AREA, fix $FIX)" >&2
  [ "$first" = 1 ] || echo "wfcoc code fallback: -> $provider/$backend/$model" >&2
  [ -z "$FAIL_LOG" ] || rm -f "$FAIL_LOG"
  FAIL_LOG=$(mktemp "${TMPDIR:-/tmp}/wfcoc-failure.XXXXXX") || exit 2
  before=$(ls "$W"/claude-"$CODE"-*.json 2>/dev/null | LC_ALL=C sort)
  if [ "$first" != 1 ]; then
    # the earlier model may have written part of the phase before hitting its limit: continue the tree, never start over
    [ -n "${COOK2_RESUME:-}" ] || export COOK2_RESUME="A previous model hit a usage limit; continue from the current working tree, do not start over."
    export COOK2_RESUME_KIND=continue
  fi
  run_phase "$provider" "$backend" "$model"; rc=$?
  [ "$rc" -eq 0 ] && exit 0
  [ "$rc" -eq 75 ] && exit 75                       # another phase.sh of this task is alive: wait for it
  result=""
  if [ "$backend" = claude ]; then   # claude's own raw result of THIS attempt: the newest claude-<code>-<n>.json that did not exist before
    result=$(LC_ALL=C comm -13 <(printf '%s\n' "$before") <(ls "$W"/claude-"$CODE"-*.json 2>/dev/null | LC_ALL=C sort) | sort -V | tail -n 1)
  fi
  [ "$backend" != codex ] || result="$FAIL_LOG"
  classify_attempt "$backend" "$rc" "$result" "$([ "$backend" = opencode ] && echo "$FAIL_LOG")"
  blocked=0; [ "$CLASS" = quota ] && { [ "$NEVER" = 1 ] || [ "$attempt" -ge "$TOTAL" ]; } && blocked=1
  if ! report_failure "$blocked"; then
    echo "wfcoc code: cannot record the $CLASS failure of $provider/$model durably; not switching" >&2
    exit 70
  fi
  case "$CLASS" in
    quota)
      if [ -n "${WFC_JEV_JOB_RUN:-}" ]; then
        echo "wfcoc code: quota returned to leader for a Jev model recommendation" >&2
        exit 3
      fi
      if [ "$NEVER" = 1 ]; then
        echo "wfcoc code: $provider/$model out of usage and this phase never downgrades; owner needed" >&2
        exit 3
      fi
      first=0
      continue ;;
    transient) echo "wfcoc code: $provider/$model transient provider error (${REASON}): not exhaustion, no fallback; retry later" >&2 ;;
    timeout) echo "wfcoc code: $provider/$model hit the time limit; the tree may be half written: reconcile before any retry, no fallback" >&2 ;;
  esac
  exit "$rc"
done <<< "$ORDER"
echo "wfcoc code: every candidate is out of usage/rate limited" >&2
exit 1
