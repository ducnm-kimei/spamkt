#!/usr/bin/env bash
# Run ONE role of the wfcoc flow with the model scripts/wfcoc/router.py picks, and fall back across providers when a
# provider is out of usage/rate limited (owner 12/12/2026). The cheap OpenCode/DeepSeek-Flash coordinator calls this;
# it never picks a model itself.
#
#   dispatch.sh <role> (--prompt-file F | --prompt TEXT) [--log F] [--complexity cx] [--risk R]
#                      [--area ui|logic|unknown] [--fix-round N] [--dry-run]
#   dispatch.sh orchestrate --prompt-file .cook2/S6/prompt-orchestrate.md
#   dispatch.sh brainstorm --complexity medium --prompt-file ...
#   dispatch.sh review --risk R1 --prompt-file ...
#   dispatch.sh code --complexity medium --area ui --prompt-file ...      # normally phase-wfcoc.sh, not this
#
# Backends: claude -> `claude -p --model … --effort … --max-budget-usd …`; opencode-go -> opencode.sh exec --sandbox
# workspace-write with COOK2_OC_MODEL/COOK2_OC_PROVIDER (key read from the owner's OpenCode login, never on a command
# line). Every attempt is classified from TRUSTED evidence only (scripts/wfcoc/jev/availability.py): claude's own final result
# object on stdout, or the wrapper's out-of-band failure record (COOK2_OC_FAILURE_FILE); never the shared log, which holds model
# prose. Classes: success (exit 0, always), quota (exhaustion), transient (rate limit, 5xx, network), timeout (rc 124), execution
# (everything else). Only quota moves to the next candidate, unless the router said never_downgrade (pinned reviewers,
# the Opus escalation after 2 fix rounds): then exit 3 and the coordinator asks the owner. Every failure is first reported to the
# durable Jev state (a Store event, only when Jev is enabled; exit 70 when that report cannot be written: nothing switches on a
# fact that was not recorded). transient, timeout (ambiguous side effects: reconcile first) and execution are returned as is.
#
# Output: the backend log is appended to --log (default .cook2/<target>/wfcoc-<role>.log when COOK2_SPRINT is set, else a
# temp file); stdout gets one "wfcoc: ran <provider>/<model>, log <file>" line. Exit: 0 ok, 1 all candidates out of usage
# (also when facts already say so: nothing is started), 2 bad usage, 3 never_downgrade hit a quota (owner needed), 70 durable report
# failed (no switch), other = the backend's own code. review/review_pinned run in a
# throwaway git worktree at HEAD (a reviewer that edits or commits there cannot change the branch it reviews).
#
# Owner overrides (passed through to router.py): WFC_PROVIDER, WFC_MODEL, WFC_EFFORT, WFC_BUDGET_USD, WFC_TIMEOUT.
# Tests set WFC_CLAUDE_BIN and WFC_OPENCODE_SH to fakes (scripts/wfcoc/test_dispatch.sh).
set -uo pipefail
export COOK2_OC_HOLD_PINNED=1   # a pinned OpenCode run that hits an empty quota still holds the provider (the wfcoc leader reads it)
HERE=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}
export PYTHONPYCACHEPREFIX=/dev/null PYTHONDONTWRITEBYTECODE=1 PYTHONSAFEPATH=1   # no foreign bytecode or cwd-module imports in trusted helpers

die() { echo "dispatch.sh: $*" >&2; exit 2; }

ROLE=${1:-}
[ -n "$ROLE" ] || die "usage: dispatch.sh <role> --prompt-file F [options]"
shift
PROMPT=""; PROMPT_FILE=""; LOGF=""; DRY=""; ARTIFACTS=""; RECEIPTS=${WFC_RECEIPTS_DIR:-}; JEV_STATE=${WFC_JEV_STATE_DIR:-}
RARGS=(--role "$ROLE")
while [ $# -gt 0 ]; do
  case "$1" in
    --prompt-file) [ $# -ge 2 ] || die "$1 needs a value"; PROMPT_FILE=$2; shift 2 ;;
    --prompt)      [ $# -ge 2 ] || die "$1 needs a value"; PROMPT=$2; shift 2 ;;
    --log)         [ $# -ge 2 ] || die "$1 needs a value"; LOGF=$2; shift 2 ;;
    --artifacts)   [ $# -ge 2 ] || die "$1 needs a value"; ARTIFACTS=$2; shift 2 ;;
    --receipts)    [ $# -ge 2 ] || die "$1 needs a value"; RECEIPTS=$2; shift 2 ;;
    --task|--assessment|--scope-hash|--task-brief) [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=("$1" "$2"); shift 2 ;;
    --jev-state)   [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--state-dir "$2"); JEV_STATE=$2; shift 2 ;;
    --complexity)  [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--complexity "$2"); shift 2 ;;
    --risk)        [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--risk "$2"); shift 2 ;;
    --area)        [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--area "$2"); shift 2 ;;
    --fix-round)   [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--fix-round "$2"); shift 2 ;;
    --dry-run)     DRY=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done

[ -z "$DRY" ] || RARGS+=(--no-assess true)
case "$JEV_STATE" in ""|/*) ;; *) JEV_STATE=$PWD/$JEV_STATE ;; esac   # a review changes directory below
# The stored Jev key reaches the trusted resolve helper only (same rule as the runner -> controller); the model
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
case "$ROLE" in review|review_pinned) REVIEW=1 ;; *) REVIEW=0 ;; esac

if [ -z "$DRY" ]; then
  if [ -n "$PROMPT_FILE" ]; then
    [ -r "$PROMPT_FILE" ] || die "cannot read $PROMPT_FILE"
    PROMPT=$(cat "$PROMPT_FILE")
  fi
  [ -n "$PROMPT" ] || die "missing --prompt-file or --prompt"
fi
BASE_PROMPT=$PROMPT
OUT=""
USAGE_LOG=""; FAIL_LOG=""; CL_OUT=""
REVIEW_WT=""; ORIG_PWD=$PWD

if [ -z "$LOGF" ]; then
  if [ -n "${COOK2_SPRINT:-}" ] && [ -d ".cook2/$COOK2_SPRINT" ]; then
    LOGF=".cook2/$COOK2_SPRINT/wfcoc-$ROLE.log"
  else
    LOGF=$(mktemp "${TMPDIR:-/tmp}/wfcoc-$ROLE.XXXXXX")
  fi
fi
mkdir -p "$(dirname "$LOGF")" || die "cannot create the log directory for $LOGF"
LOGF="$(cd "$(dirname "$LOGF")" && pwd)/$(basename "$LOGF")"
# Token accounting is on by default for a real run inside a sprint (read it with scripts/wfcoc/usage-report.py <target>).
# Numbers only, never prompts or prose (jev/receipts.py); an explicit --receipts/WFC_RECEIPTS_DIR wins. Absolute here because
# a review changes directory below.
if [ -z "$RECEIPTS" ] && [ -z "$DRY" ] && [ -n "${COOK2_SPRINT:-}" ] && [ -d ".cook2/$COOK2_SPRINT" ]; then
  RECEIPTS="$PWD/.cook2/$COOK2_SPRINT/usage-receipts"
fi
# A leader passes --log .cook2/<target>/wfcoc-<role>.log without COOK2_SPRINT (S22-01, 17/12/2026: three real runs, no receipt):
# the log already says which target directory this run belongs to.
if [ -z "$RECEIPTS" ] && [ -z "$DRY" ]; then
  case "$LOGF" in */.cook2/*/*) RECEIPTS="$(dirname "$LOGF")/usage-receipts" ;; esac
fi
cleanup() {
  [ -z "${USAGE_LOG:-}" ] || rm -f "$USAGE_LOG"
  [ -z "${FAIL_LOG:-}" ] || rm -f "$FAIL_LOG"
  [ -z "${CL_OUT:-}" ] || rm -f "$CL_OUT"
  [ -z "${ANSWER:-}" ] || rm -f "$ANSWER"
  if [ -n "${OUT:-}" ]; then rm -rf "$OUT"; fi
  if [ -n "${REVIEW_WT:-}" ]; then
    git -C "$ORIG_PWD" worktree remove --force "$REVIEW_WT" >/dev/null 2>&1
    rm -rf "$(dirname "$REVIEW_WT")"
  fi
}
trap cleanup EXIT

fields() { # $1 provider $2 model -> "effort budget timeout" ("-" when not charged)
  printf '%s' "$RES" | "$PY" -c '
import json, sys
o = json.load(sys.stdin); p, m = sys.argv[1], sys.argv[2]
pick = o if (o["provider"] == p and o["model"] == m) else next(
    (f for f in o.get("fallback", []) if f["provider"] == p and f["model"] == m), {})
eff = pick.get("effort"); bud = pick.get("max_budget_usd"); tmo = pick.get("timeout_s")
print(eff if eff else "-", bud if bud is not None else "-", tmo if tmo else "-")' "$1" "$2"
}

oc_auth_key() { # $1 provider -> its API key from the owner's OpenCode login (auth.json or OpenCode 2 store), empty otherwise
  "$PY" -I "$HERE/../workflow-stable/oc-credential.py" key "$1" "${WFC_OC_AUTH:-$HOME/.local/share/opencode/auth.json}" 2>/dev/null
}

RUN_START=0
CLASS=execution; REASON=-; HSTATUS=-; RESETAT=-
classify_attempt() { # $1 backend $2 rc -> CLASS REASON HSTATUS RESETAT from trusted evidence only (never the shared log: it holds model prose)
  local words
  if words=$("$PY" -I "$HERE/jev/availability.py" classify --backend "$1" --rc "$2" ${CL_OUT:+--stdout-file "$CL_OUT"} ${FAIL_LOG:+--failure-file "$FAIL_LOG"} 2>/dev/null) \
      && read -r CLASS REASON HSTATUS RESETAT <<< "$words" && [ -n "$CLASS" ]; then return 0; fi
  REASON=-; HSTATUS=-; RESETAT=-
  case "$2" in 0) CLASS=success ;; 124) CLASS=timeout ;; *) CLASS=execution ;; esac   # the helper itself failed: no evidence, no switch
}
report_failure() { # $1 blocked (no further candidate): the durable fact first, before any switch; fails closed when Jev is enabled
  local failure_state="${WFC_JEV_WORKFLOW_STATE_DIR:-$JEV_STATE}"
  [ -n "$failure_state" ] || return 0
  local reconcile=0; [ "$CLASS" != timeout ] || reconcile=1
  "$PY" -I "$HERE/jev/availability.py" record --state-dir "$failure_state" --run-id "$RUN_ID" --attempt "$receipt_attempt" \
    --provider "$provider" --backend "$backend" --model "$model" --role "$ROLE" --class "$CLASS" \
    --reason "$([ "$REASON" = - ] || echo "$REASON")" --http-status "$([ "$HSTATUS" = - ] || echo "$HSTATUS")" \
    --reset-at "$([ "${RESETAT:--}" = - ] || echo "$RESETAT")" \
    --never-downgrade "$NEVER" --pinned "$PINNED" --blocked "$1" --reconcile "$reconcile" >/dev/null 2>> "$LOGF"
}

run_claude() { # $1 model $2 effort $3 budget $4 timeout
  local model=$1 effort=$2 budget=$3 tmo=$4 rc
  local -a args=(-p "$PROMPT" --model "$model" --permission-mode bypassPermissions --no-session-persistence --output-format json)
  [ "$effort" != "-" ] && args+=(--effort "$effort")
  [ "$budget" != "-" ] && args+=(--max-budget-usd "$budget")
  [[ "$tmo" =~ ^[0-9]+$ ]] || tmo=2700
  echo "wfcoc run: claude/$model effort=$effort budget=$budget timeout=${tmo}s" >> "$LOGF"
  # stdout (claude's own json result object: the trusted evidence) is kept apart from stderr, then appended to the log for receipts
  CL_OUT=$(mktemp "${TMPDIR:-/tmp}/wfcoc-claude.XXXXXX") || return 2
  env -u TYPESAFE_API_KEY -u TYPESAFE_API_KEY_FILE perl -e "alarm $tmo; exec @ARGV" "${WFC_CLAUDE_BIN:-claude}" "${args[@]}" </dev/null > "$CL_OUT" 2>> "$LOGF"
  rc=$?; [ "$rc" -eq 142 ] && rc=124
  cat "$CL_OUT" >> "$LOGF"
  return "$rc"
}

run_codex() { # $1 model $2 timeout: native JSONL is kept apart from human/tool prose
  local model=$1 tmo=$2 rc sandbox=workspace-write
  [[ "$tmo" =~ ^[0-9]+$ ]] || tmo=2700
  [ "$REVIEW" != 1 ] || sandbox=read-only
  CL_OUT=$(mktemp "${TMPDIR:-/tmp}/wfcoc-codex.XXXXXX") || return 2
  printf '%s' "$PROMPT" | env -u TYPESAFE_API_KEY -u TYPESAFE_API_KEY_FILE \
    perl -e "alarm $tmo; exec @ARGV" "$PY" -I "$HERE/codex-worker.py" "$model" "$sandbox" > "$CL_OUT" 2>> "$LOGF"
  rc=$?; [ "$rc" -eq 142 ] && rc=124
  cat "$CL_OUT" >> "$LOGF"
  if [ "$rc" = 0 ]; then
    "$PY" -I - "$CL_OUT" >> "$LOGF" <<'PYCODEX'
import json, sys
messages = []
for line in open(sys.argv[1]):
    try: event = json.loads(line)
    except ValueError: continue
    item = event.get('item', {})
    if event.get('type') == 'item.completed' and item.get('type') == 'agent_message':
        messages.append(item.get('text', ''))
print(json.dumps({'type': 'result', 'is_error': False, 'result': messages[-1] if messages else ''}))
PYCODEX
  fi
  return "$rc"
}

run_opencode() { # $1 provider $2 model $3 timeout
  local provider=$1 model=$2 tmo=$3 rc key envf
  [[ "$tmo" =~ ^[0-9]+$ ]] || tmo=2700
  key=$(oc_auth_key "$provider")
  echo "wfcoc run: opencode/$provider/$model timeout=${tmo}s" >> "$LOGF"
  (
    if [ "$provider" = xingchi ] && [ -z "$key" ]; then
      envf=${COOK2_OC_ENV:-$HOME/.codex-acc2/env}
      if [ -r "$envf" ]; then set -a; . "$envf"; set +a; fi
      unset COOK2_OC_KEY_ENV OC_PROVIDER_KEY
    fi
    unset TYPESAFE_API_KEY TYPESAFE_API_KEY_FILE
    # A prior Go or xingchi route must never lend its key to the OAuth-only OpenAI route.
    if [ "$provider" = openai ] && [ -z "$key" ]; then unset COOK2_OC_KEY_ENV OC_PROVIDER_KEY THIRDPARTY_API_KEY; fi
    export COOK2_OC_MODEL="$model" COOK2_OC_PROVIDER="$provider"
    unset COOK2_OC_USAGE_JSON COOK2_OC_USAGE_FILE COOK2_OC_FAILURE_FILE
    [ -z "$USAGE_LOG" ] || export COOK2_OC_USAGE_FILE="$USAGE_LOG"
    [ -z "$FAIL_LOG" ] || export COOK2_OC_FAILURE_FILE="$FAIL_LOG"
    export COOK2_OC_RESULT_FILE="$ANSWER"
    [ -n "$OUT" ] && export WFC_OUT="$OUT" COOK2_OC_ENV_PASS="WFC_OUT ${COOK2_OC_ENV_PASS:-}"
    if [ -n "$key" ]; then export OC_PROVIDER_KEY="$key" COOK2_OC_KEY_ENV=OC_PROVIDER_KEY; fi
    perl -e "alarm $tmo; exec @ARGV" "${WFC_OPENCODE_SH:-$HERE/../workflow-stable/opencode.sh}" \
      exec --sandbox workspace-write "$PROMPT" </dev/null >> "$LOGF" 2>&1
  )
  rc=$?; [ "$rc" -eq 142 ] && rc=124
  return "$rc"
}

prepare_prompt() { # OpenCode cannot write .cook2 inside the sandbox: write to a worktree dir, then copy to --artifacts
  PROMPT=$BASE_PROMPT
  OUT=""
  if [ -n "$ARTIFACTS" ] && [ "$REVIEW" != 1 ]; then
    OUT=".wfcoc/out-$ROLE-$$"; rm -rf "$OUT"; mkdir -p "$OUT" || die "cannot create $OUT"
    PROMPT="$PROMPT

WFC OUTPUT: write every deliverable file under $OUT (create it if needed); do not write .cook2 directly."
  fi
  if [ "$REVIEW" = 1 ]; then
    PROMPT="$PROMPT

REVIEW ONLY: do not modify the working tree, do not commit or push, do not run finish.sh or merge-pr.sh; output the review text only."
  fi
}
commit_artifacts() { # copy only deliverable files (never state.json/metrics/fix-rounds, never a symlink) into --artifacts
  if [ -n "$ARTIFACTS" ] && [ -n "$OUT" ] && [ -d "$OUT" ]; then
    mkdir -p "$ARTIFACTS" || die "cannot create $ARTIFACTS"
    for f in "$OUT"/*; do
      [ -L "$f" ] && continue
      [ -f "$f" ] || continue
      b=${f##*/}
      case "$b" in
        brainstorm.md|plan.md|prompt-*.md) cp -p "$f" "$ARTIFACTS/$b" || die "cannot copy $b" ;;
      esac
    done
  fi
  [ -n "$OUT" ] && rm -rf "$OUT"
}

if [ -n "$DRY" ]; then
  while IFS= read -r line; do [ -n "$line" ] && echo "$line"; done <<< "$ORDER"
  exit 0
fi

# Reviewers run in a throwaway worktree at HEAD: an edit, a commit, or a write to an ignored file there is discarded
# with the worktree, so a review can never change the branch it reviews (the earlier dirty-tree signature was bypassable
# through commits and ignored files).
if [ "$REVIEW" = 1 ]; then
  REVIEW_WT=$(mktemp -d "${TMPDIR:-/tmp}/wfcoc-review.XXXXXX")/wt
  if ! git -C "$ORIG_PWD" worktree add --detach "$REVIEW_WT" HEAD >/dev/null 2>&1; then
    echo "wfcoc: cannot create an isolated review worktree; refusing" >&2
    exit 2
  fi
  cd "$REVIEW_WT" || { echo "wfcoc: cannot enter $REVIEW_WT" >&2; exit 2; }
fi

: > "$LOGF"
if [ "$UNAVAIL" = 1 ]; then   # facts already say every ordinary candidate is out of usage: start nothing, never re-pay an exhausted model
  if [ -n "${WFC_JEV_JOB_RUN:-}" ]; then
    echo "wfcoc: selected route is exhausted ($SKIPPED); returned to leader without starting a model" >&2
    exit 3
  fi
  echo "wfcoc: every candidate is reported out of usage (skipped: $SKIPPED); nothing started (log $LOGF)" >> "$LOGF"
  echo "wfcoc: every candidate reported out of usage (skipped: $SKIPPED); retry after the reported expiry (log $LOGF)" >&2
  exit 1
fi
[ "$SKIPPED" = - ] || echo "wfcoc: skipped $SKIPPED (reported out of usage)" >> "$LOGF"
first=1
receipt_attempt=0
receipt_run=""
RUN_ID=$("$PY" -c 'import uuid; print(uuid.uuid4().hex)') || exit 2
[ -z "$RECEIPTS" ] || receipt_run=$RUN_ID
TOTAL=$(printf '%s\n' "$ORDER" | grep -c .)
while IFS= read -r line; do
  [ -n "$line" ] || continue
  read -r provider backend model <<< "$line"
  if [ "$provider" = xingchi ] && [ "${WFC_LAST_ROUTE_UNTIL:-0}" -ne 0 ] && [ "$(date +%s)" -ge "$WFC_LAST_ROUTE_UNTIL" ]; then
    echo "wfcoc: an earlier model's quota hold expired; resolve the route before retrying" | tee -a "$LOGF" >&2
    exit 75
  fi
  read -r effort budget tmo < <(fields "$provider" "$model")
  [ "$first" = 1 ] || echo "wfcoc fallback: -> $provider/$backend/$model" >> "$LOGF"
  RUN_START=$(wc -l < "$LOGF" 2>/dev/null || echo 0)
  receipt_started=$(date +%s)
  receipt_attempt=$((receipt_attempt + 1))
  [ -z "$USAGE_LOG" ] || rm -f "$USAGE_LOG"
  [ -z "$FAIL_LOG" ] || rm -f "$FAIL_LOG"
  [ -z "$CL_OUT" ] || rm -f "$CL_OUT"
  USAGE_LOG=""; FAIL_LOG=""; CL_OUT=""
  if [ -n "$RECEIPTS" ] && [ "$backend" = opencode ]; then
    USAGE_LOG=$(mktemp "${TMPDIR:-/tmp}/wfcoc-usage.XXXXXX") || exit 2
  fi
  [ "$backend" != opencode ] || FAIL_LOG=$(mktemp "${TMPDIR:-/tmp}/wfcoc-failure.XXXXXX") || exit 2
  [ -z "${ANSWER:-}" ] || rm -f "$ANSWER"
  ANSWER=""
  [ "$backend" != opencode ] || ANSWER=$(mktemp "${TMPDIR:-/tmp}/wfcoc-answer.XXXXXX") || exit 2
  prepare_prompt "$backend"
  if [ "$backend" = claude ]; then
    run_claude "$model" "$effort" "$budget" "$tmo"; rc=$?
  elif [ "$backend" = codex ]; then
    run_codex "$model" "$tmo"; rc=$?
  else
    run_opencode "$provider" "$model" "$tmo"; rc=$?
  fi
  classify_attempt "$backend" "$rc"
  if [ -n "$RECEIPTS" ]; then
    usage_args=()
    [ -z "$USAGE_LOG" ] || usage_args=(--native-usage-log "$USAGE_LOG")
    "$PY" "$HERE/jev/receipts.py" --directory "$RECEIPTS" --log "$LOGF" \
      --start-line "$RUN_START" --started-at "$receipt_started" --attempt "$receipt_attempt" \
      --provider "$provider" --backend "$backend" --model "$model" --role "$ROLE" \
      --run-id "$receipt_run" --exit-code "$rc" --failure-class "$CLASS" \
      "${usage_args[@]}" \
      || echo "wfcoc: receipt unavailable; model outcome unchanged (log $LOGF)" >&2
  fi
  if [ "$CLASS" = success ]; then   # exit 0 is success whatever the log says; a telemetry failure never repeats work
    commit_artifacts
    # OpenCode prints prose; the Jev parsers read one typed result line, the same shape `claude -p` emits.
    [ -z "$ANSWER" ] || [ ! -s "$ANSWER" ] || "$PY" -I -c 'import json,sys
print(json.dumps({"type": "result", "is_error": False, "result": open(sys.argv[1]).read()}))' "$ANSWER" >> "$LOGF"
    echo "wfcoc: ran $provider/$model, log $LOGF"
    exit 0
  fi
  [ -n "$OUT" ] && rm -rf "$OUT"; OUT=""
  blocked=0; [ "$CLASS" = quota ] && { [ "$NEVER" = 1 ] || [ "$receipt_attempt" -ge "$TOTAL" ]; } && blocked=1
  if ! report_failure "$blocked"; then
    echo "wfcoc: cannot record the $CLASS failure of $provider/$model durably; not switching (log $LOGF)" | tee -a "$LOGF" >&2
    exit 70
  fi
  case "$CLASS" in
    quota)
      echo "wfcoc: $provider/$model is out of usage" >> "$LOGF"
      if [ -n "${WFC_JEV_JOB_RUN:-}" ]; then
        echo "wfcoc: quota returned to leader for a Jev model recommendation" >&2
        exit 3
      fi
      if [ "$NEVER" = 1 ]; then
        echo "wfcoc: never_downgrade for this role; owner must act (log $LOGF)" >> "$LOGF"
        echo "wfcoc: $provider/$model out of usage and this role never downgrades; owner needed (log $LOGF)" >&2
        exit 3
      fi
      first=0
      continue ;;
    transient)
      echo "wfcoc: $provider/$model transient provider error (${REASON}, exit $rc): not exhaustion, no fallback; retry later (log $LOGF)" | tee -a "$LOGF" >&2
      exit "$rc" ;;
    timeout)
      echo "wfcoc: $provider/$model hit the time limit; the run may have changed files: reconcile before any retry, no fallback (log $LOGF)" | tee -a "$LOGF" >&2
      exit "$rc" ;;
  esac
  echo "wfcoc: run failed (exit $rc) on $provider/$model, not a quota error: no fallback" >> "$LOGF"
  exit "$rc"
done <<< "$ORDER"
echo "wfcoc: every candidate is out of usage (log $LOGF)" >> "$LOGF"
exit 1
