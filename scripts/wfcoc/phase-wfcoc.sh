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
# plus 3 for "quota and this role never downgrades".
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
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
RES=$("$PY" "$HERE/jev-cli.py" resolve "${RARGS[@]}") || exit $?
ORDER=$(printf '%s' "$RES" | "$PY" -c 'import json,sys; r=json.load(sys.stdin); [print(x["provider"],x["backend"],x["model"]) for x in [r]+r.get("fallback",[])]') || exit $?
if [ "${WFC_PLAN:-0}" = 1 ]; then printf '%s\n' "$ORDER"; exit 0; fi
NEVER=$(printf '%s' "$RES" | "$PY" -c 'import json,sys; print(1 if json.load(sys.stdin).get("never_downgrade") else 0)')

fields() { # $1 provider $2 model -> "effort budget timeout"
  printf '%s' "$RES" | "$PY" -c '
import json, sys
o = json.load(sys.stdin); p, m = sys.argv[1], sys.argv[2]
pick = o if (o["provider"] == p and o["model"] == m) else next(
    (f for f in o.get("fallback", []) if f["provider"] == p and f["model"] == m), {})
eff = pick.get("effort"); bud = pick.get("max_budget_usd"); tmo = pick.get("timeout_s")
print(eff if eff else "-", bud if bud is not None else "-", tmo if tmo else "-")' "$1" "$2"
}

quota_in_log() { # $1 file $2 line count before this run: only the current run's output
  [ -r "$1" ] || return 1
  tail -n +"$(( ${2:-0} + 1 ))" "$1" | grep -v '^[[:space:]]*$' | tail -n 8 \
    | grep -qiE 'usage limit|rate limit|insufficient quota|out of .*usage|hit your .*limit|try again at|quota exceeded|quota exhausted|429 Too Many Requests|API Error: 429|resource_exhausted'
}

run_phase() { # $1 provider $2 backend $3 model -> rc (phase.sh env set here)
  local provider=$1 backend=$2 model=$3 effort budget tmo
  read -r effort budget tmo < <(fields "$provider" "$model")
  if [ "$backend" = claude ]; then
    local envs=(COOK2_IMPLEMENTER=claude COOK3_MODEL="$model" COOK3_COMPLEXITY="$CX" COOK3_RISK="$RISK"
                COOK3_FIX_ROUND="$FIX" COOK3_TIMEOUT="$tmo")
    [ "$effort" != "-" ] && envs+=(COOK3_EFFORT="$effort")
    [ "$budget" != "-" ] && envs+=(COOK3_BUDGET_USD="$budget")
    env "${envs[@]}" bash "$HERE/../workflow-stable/phase.sh" "$TASK" "$CODE" "$BRANCH" "$BASE"
  else
    COOK2_IMPLEMENTER=opencode COOK2_OC_MODEL="$model" COOK2_OC_PROVIDER="$provider" \
      COOK3_COMPLEXITY="$CX" COOK3_RISK="$RISK" COOK3_FIX_ROUND="$FIX" COOK3_TIMEOUT="$tmo" \
      bash "$HERE/../workflow-stable/phase.sh" "$TASK" "$CODE" "$BRANCH" "$BASE"
  fi
}

first=1
while IFS= read -r line; do
  [ -n "$line" ] || continue
  read -r provider backend model <<< "$line"
  [ "$first" = 1 ] && echo "wfcoc code: $provider/$backend/$model (complexity $CX, area $AREA, fix $FIX)" >&2
  [ "$first" = 1 ] || echo "wfcoc code fallback: -> $provider/$backend/$model" >&2
  if [ "$backend" = claude ]; then log="$W/claude-$CODE.log"; else log="$W/opencode-$CODE.log"; fi
  if [ -f "$log" ]; then LOG_START=$(wc -l < "$log"); else LOG_START=0; fi
  if [ "$first" != 1 ]; then
    # the earlier model may have written part of the phase before hitting its limit: continue the tree, never start over
    [ -n "${COOK2_RESUME:-}" ] || export COOK2_RESUME="A previous model hit a usage limit; continue from the current working tree, do not start over."
    export COOK2_RESUME_KIND=continue
  fi
  run_phase "$provider" "$backend" "$model"; rc=$?
  [ "$rc" -eq 0 ] && exit 0
  [ "$rc" -eq 75 ] && exit 75                       # another phase.sh of this task is alive: wait for it
  if quota_in_log "$log" "$LOG_START"; then
    if [ "$NEVER" = 1 ]; then
      echo "wfcoc code: $provider/$model out of usage and this phase never downgrades; owner needed (log $log)" >&2
      exit 3
    fi
    first=0
    continue
  fi
  exit "$rc"
done <<< "$ORDER"
echo "wfcoc code: every candidate is out of usage/rate limited" >&2
exit 1
