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
# line). A run whose tail says the provider is out of usage/rate limited moves to the next candidate unless the router
# said never_downgrade (R3 reviews, pinned reviewers, the Opus escalation after 2 fix rounds): then exit 3 and the
# coordinator asks the owner. Any other failure is returned as is, never retried.
#
# Output: the backend log is appended to --log (default .cook2/<target>/wfcoc-<role>.log when COOK2_SPRINT is set, else a
# temp file); stdout gets one "wfcoc: ran <provider>/<model>, log <file>" line. Exit: 0 ok, 1 all candidates out of usage,
# 2 bad usage, 3 never_downgrade hit a quota (owner needed), other = the backend's own code. review/review_pinned run in a
# throwaway git worktree at HEAD (a reviewer that edits or commits there cannot change the branch it reviews).
#
# Owner overrides (passed through to router.py): WFC_PROVIDER, WFC_MODEL, WFC_EFFORT, WFC_BUDGET_USD, WFC_TIMEOUT.
# Tests set WFC_CLAUDE_BIN and WFC_OPENCODE_SH to fakes (scripts/wfcoc/test_dispatch.sh).
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
PY=${PYTHON:-python3}

die() { echo "dispatch.sh: $*" >&2; exit 2; }

ROLE=${1:-}
[ -n "$ROLE" ] || die "usage: dispatch.sh <role> --prompt-file F [options]"
shift
PROMPT=""; PROMPT_FILE=""; LOGF=""; DRY=""; ARTIFACTS=""; RECEIPTS=${WFC_RECEIPTS_DIR:-}
RARGS=(--role "$ROLE")
while [ $# -gt 0 ]; do
  case "$1" in
    --prompt-file) [ $# -ge 2 ] || die "$1 needs a value"; PROMPT_FILE=$2; shift 2 ;;
    --prompt)      [ $# -ge 2 ] || die "$1 needs a value"; PROMPT=$2; shift 2 ;;
    --log)         [ $# -ge 2 ] || die "$1 needs a value"; LOGF=$2; shift 2 ;;
    --artifacts)   [ $# -ge 2 ] || die "$1 needs a value"; ARTIFACTS=$2; shift 2 ;;
    --receipts)    [ $# -ge 2 ] || die "$1 needs a value"; RECEIPTS=$2; shift 2 ;;
    --task|--assessment|--scope-hash|--task-brief) [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=("$1" "$2"); shift 2 ;;
    --jev-state)   [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--state-dir "$2"); shift 2 ;;
    --complexity)  [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--complexity "$2"); shift 2 ;;
    --risk)        [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--risk "$2"); shift 2 ;;
    --area)        [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--area "$2"); shift 2 ;;
    --fix-round)   [ $# -ge 2 ] || die "$1 needs a value"; RARGS+=(--fix-round "$2"); shift 2 ;;
    --dry-run)     DRY=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done

[ -z "$DRY" ] || RARGS+=(--no-assess true)
RES=$("$PY" "$HERE/jev-cli.py" resolve "${RARGS[@]}") || exit $?
ORDER=$(printf '%s' "$RES" | "$PY" -c 'import json,sys; r=json.load(sys.stdin); [print(x["provider"],x["backend"],x["model"]) for x in [r]+r.get("fallback",[])]') || exit $?
NEVER=$(printf '%s' "$RES" | "$PY" -c 'import json,sys; print(1 if json.load(sys.stdin).get("never_downgrade") else 0)')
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
USAGE_LOG=""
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
cleanup() {
  [ -z "${USAGE_LOG:-}" ] || rm -f "$USAGE_LOG"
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

oc_auth_key() { # $1 provider -> its API key from the owner's OpenCode login (type "api" only), empty otherwise
  "$PY" -I -c 'import json,sys
try: e = json.load(open(sys.argv[1])).get(sys.argv[2]) or {}
except (OSError, ValueError): e = {}
print(e.get("key") or "" if e.get("type") == "api" else "")' "${WFC_OC_AUTH:-$HOME/.local/share/opencode/auth.json}" "$1"
}

RUN_START=0
is_quota() { # only the current candidate's output (RUN_START is the log length before it ran); quota/429 only, not 5xx
  tail -n +"$((RUN_START + 1))" "$LOGF" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 8 \
    | grep -qiE 'usage limit|rate limit|insufficient quota|out of .*usage|hit your .*limit|try again at|quota exceeded|quota exhausted|429 Too Many Requests|API Error: 429|resource_exhausted'
}

run_claude() { # $1 model $2 effort $3 budget $4 timeout
  local model=$1 effort=$2 budget=$3 tmo=$4 rc
  local -a args=(-p "$PROMPT" --model "$model" --permission-mode bypassPermissions --no-session-persistence --output-format json)
  [ "$effort" != "-" ] && args+=(--effort "$effort")
  [ "$budget" != "-" ] && args+=(--max-budget-usd "$budget")
  [[ "$tmo" =~ ^[0-9]+$ ]] || tmo=2700
  echo "wfcoc run: claude/$model effort=$effort budget=$budget timeout=${tmo}s" >> "$LOGF"
  env -u TYPESAFE_API_KEY perl -e "alarm $tmo; exec @ARGV" "${WFC_CLAUDE_BIN:-claude}" "${args[@]}" </dev/null >> "$LOGF" 2>&1
  rc=$?; [ "$rc" -eq 142 ] && rc=124
  return "$rc"
}

run_opencode() { # $1 provider $2 model $3 timeout
  local provider=$1 model=$2 tmo=$3 rc key
  [[ "$tmo" =~ ^[0-9]+$ ]] || tmo=2700
  key=$(oc_auth_key "$provider")
  echo "wfcoc run: opencode/$provider/$model timeout=${tmo}s" >> "$LOGF"
  (
    unset TYPESAFE_API_KEY
    export COOK2_OC_MODEL="$model" COOK2_OC_PROVIDER="$provider"
    unset COOK2_OC_USAGE_JSON COOK2_OC_USAGE_FILE
    [ -z "$USAGE_LOG" ] || export COOK2_OC_USAGE_FILE="$USAGE_LOG"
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
first=1
receipt_attempt=0
receipt_run=""
[ -z "$RECEIPTS" ] || receipt_run=$("$PY" -c 'import uuid; print(uuid.uuid4().hex)') || exit 2
while IFS= read -r line; do
  [ -n "$line" ] || continue
  read -r provider backend model <<< "$line"
  read -r effort budget tmo < <(fields "$provider" "$model")
  [ "$first" = 1 ] || echo "wfcoc fallback: -> $provider/$backend/$model" >> "$LOGF"
  RUN_START=$(wc -l < "$LOGF" 2>/dev/null || echo 0)
  receipt_started=$(date +%s)
  receipt_attempt=$((receipt_attempt + 1))
  [ -z "$USAGE_LOG" ] || rm -f "$USAGE_LOG"
  USAGE_LOG=""
  if [ -n "$RECEIPTS" ] && [ "$backend" = opencode ]; then
    USAGE_LOG=$(mktemp "${TMPDIR:-/tmp}/wfcoc-usage.XXXXXX") || exit 2
  fi
  prepare_prompt "$backend"
  if [ "$backend" = claude ]; then
    run_claude "$model" "$effort" "$budget" "$tmo"; rc=$?
  else
    run_opencode "$provider" "$model" "$tmo"; rc=$?
  fi
  if [ -n "$RECEIPTS" ]; then
    receipt_quota=0; is_quota && receipt_quota=1
    usage_args=()
    [ -z "$USAGE_LOG" ] || usage_args=(--native-usage-log "$USAGE_LOG")
    "$PY" "$HERE/jev/receipts.py" --directory "$RECEIPTS" --log "$LOGF" \
      --start-line "$RUN_START" --started-at "$receipt_started" --attempt "$receipt_attempt" \
      --provider "$provider" --backend "$backend" --model "$model" --role "$ROLE" \
      --run-id "$receipt_run" --exit-code "$rc" --quota "$receipt_quota" \
      "${usage_args[@]}" \
      || echo "wfcoc: receipt unavailable; model outcome unchanged (log $LOGF)" >&2
  fi
  if [ "$rc" -eq 0 ] && ! is_quota; then
    commit_artifacts
    echo "wfcoc: ran $provider/$model, log $LOGF"
    exit 0
  fi
  [ -n "$OUT" ] && rm -rf "$OUT"; OUT=""
  if is_quota; then
    echo "wfcoc: $provider/$model is out of usage/rate limited" >> "$LOGF"
    if [ "$NEVER" = 1 ]; then
      echo "wfcoc: never_downgrade for this role; owner must act (log $LOGF)" >> "$LOGF"
      echo "wfcoc: $provider/$model out of usage and this role never downgrades; owner needed (log $LOGF)" >&2
      exit 3
    fi
    first=0
    continue
  fi
  echo "wfcoc: run failed (exit $rc) on $provider/$model, not a quota error: no fallback" >> "$LOGF"
  exit "$rc"
done <<< "$ORDER"
echo "wfcoc: every candidate is out of usage/rate limited (log $LOGF)" >> "$LOGF"
exit 1
