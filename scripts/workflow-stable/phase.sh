#!/usr/bin/env bash
# Run one workflow-stable phase: Claude writes the code in a separate `claude -p` process (.claude/skills/workflow-stable/SKILL.md §6.3).
# Three test levels (owner decision 10/12/2026): a PHASE (one PR) is written, reviewed and merged, with NO Docker check here
# (no make up, no app image build, no tests; only verify.sh's LIGHT mode: make gen and make fmt (files the PR must carry),
# make lint (ESLint, format, typecheck), and make migrate when a migration or the schema changed); the TASK gate (task-gate.sh, light: gen-check, lint incl. format and
# typecheck, migrate + catalog gate, the task's Vitest, web-check) runs once after the task's last PR and closes the task;
# the SPRINT gate (sprint-gate.sh) alone builds images and runs the full suite and the E2E.
#
#   scripts/workflow-stable/phase.sh <task> <code> <branch> [base-ref]
#   scripts/workflow-stable/phase.sh S2-03 S2-03a cook2/S2-03a-inbound-dedup
#   scripts/workflow-stable/phase.sh S2-03 S2-03b cook2/S2-03b-... cook2/S2-03a-inbound-dedup   # stacked
#   COOK2_RESUME="fix: <log>" scripts/workflow-stable/phase.sh S2-03 S2-03a cook2/S2-03a-...      # fix round
#
# 1. git fetch; switch to <branch> (reuse it if it exists locally or on origin, else create it from
#    origin/<base> or the given base ref). Never resets or rebases an existing branch.
# 2. One fresh `claude -p` run (the implementer) with <W>/prompt-<code>.md; with COOK2_RESUME set, a follow-up run told that the
#    working tree already holds the earlier attempt. Output: <W>/claude-<code>.log (appended), <W>/claude-<code>-<n>.json.
# 3. verify.sh in LIGHT mode (COOK2_VERIFY_LIGHT=1, the default since 10/12/2026: gen, fmt, lint, and migrate when a migration
#    or the schema changed), or the full per-phase check with COOK2_PHASE_VERIFY=1 (make up, migrate, gen, fmt, lint,
#    phase-scoped tests; COOK2_TEST_CMD picks the tests, "none" skips them). Red results go back to a new implementer run
#    automatically, up to COOK2_AUTO_FIX (3) rounds, stopping early when nothing changes. COOK2_SKIP_CODEX=1 starts at this step.
# COOK2_RESUME rounds are limited to COOK2_MAX_FIX_ROUNDS (2), exit 3 after that, except with
# COOK2_RESUME_KIND=continue (after an interruption) or owner (the owner's `sửa #N`).
# Exit code: the implementer's on failure (124 on timeout), 3 no rounds left, 4 checks still red (or the stack did not
# start), 75 another phase.sh of the same task is still running (nothing was started: wait for it), 0 implementer and checks ok.
#
# Implementer: Claude only. Each Claude run (first attempt, COOK2_RESUME, automatic round) is a NEW
# `claude -p` process with its own context (no session to resume: a follow-up run is told the working tree already
# holds the earlier attempt). Model, effort, dollar cap and time limit come from scripts/workflow-stable/models.json
# (model.py) with COOK3_COMPLEXITY (default: complexity in .cook2/<target>/state.json), COOK3_RISK (R0..R3,
# default R1) and the fix round (session rounds used + automatic round); COOK3_TIMEOUT overrides the time limit.
# Output: <W>/claude-<code>.log (reports, appended), <W>/claude-<code>-<n>.json (raw result with usage and cost),
# a metrics line with tokens and cost. "Do not commit/push/run Docker" is an instruction in the prompt, not
# enforced: the guard hook still applies, and the orchestrator reads the real diff and git log before shipping.
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
cook2_mark_running
TASK=${1:?usage: phase.sh <task> <code> <branch> [base-ref]}
CODE=${2:?code required}
BRANCH=${3:?branch required}
BASE_REF=${4:-origin/$COOK2_BASE}
W=$(cook2_dir "$TASK")
# one implementer per task at a time: a second call exits 75 without starting anything (common.sh cook2_single)
cook2_single "phase-$TASK" "phase $CODE, branch $BRANCH"
PROMPT="$W/prompt-$CODE.md"
CLOG="$W/codex-$CODE.log"
if [ -z "${WFC_JEV_CONTEXT_STATE:-}" ]; then
  [ -f "$PROMPT" ] || cook2_die "missing $PROMPT"
fi
# Implementer: claude (default) or opencode (make workflow-stable-oc: OpenCode on a third-party API key writes the code, Claude
# still orchestrates, plans, verifies and reviews). COOK2_IMPLEMENTER, else the target's file .cook2/<target>/implementer
# (written by the runner, inherited by lanes), else claude.
IMPL=${COOK2_IMPLEMENTER:-$(cat ".cook2/$COOK2_SPRINT/implementer" 2>/dev/null)}
# a target of the retired cook4 flow (flow = 4) keeps the API-key implementer, now OpenCode
[ -z "$IMPL" ] && [ "$(cat ".cook2/$COOK2_SPRINT/flow" 2>/dev/null)" = 4 ] && IMPL=opencode
IMPL=${IMPL:-claude}
case "$IMPL" in claude|opencode|codex) ;; *) cook2_die "COOK2_IMPLEMENTER must be claude, opencode or codex, got '$IMPL'" ;; esac
CLOG="$W/$IMPL-$CODE.log"
echo "implementer: $IMPL"

git fetch -q origin || cook2_die "git fetch failed"
if [ "$(git branch --show-current)" != "$BRANCH" ]; then
  [ -z "$(git status --porcelain --untracked-files=no)" ] || cook2_die "uncommitted changes on $(git branch --show-current); commit or move them first"
  if git show-ref -q --verify "refs/heads/$BRANCH"; then
    git switch -q "$BRANCH" || cook2_die "cannot switch to $BRANCH"
  elif git show-ref -q --verify "refs/remotes/origin/$BRANCH"; then
    git switch -q -c "$BRANCH" --track "origin/$BRANCH" || cook2_die "cannot track origin/$BRANCH"
  else
    git switch -q -c "$BRANCH" "$BASE_REF" || cook2_die "cannot create $BRANCH from $BASE_REF"
  fi
fi
echo "branch: $BRANCH ($(git rev-parse --short HEAD))"

# Controller-owned attempts pin approved context against the checked-out tree.
# Ordinary workflow-stable/wfcoc keeps its existing prompt path.
if [ -n "${WFC_JEV_CONTEXT_STATE:-}" ]; then
  PROMPT=$(python3 "$COOK2_ROOT/scripts/wfcoc/jev-job.py" --pin-context \
    --root "$COOK2_ROOT" --state-dir "$WFC_JEV_CONTEXT_STATE" \
    --job-id "${WFC_JEV_CONTEXT_JOB:?}" --run-id "${WFC_JEV_CONTEXT_RUN:?}") \
    || cook2_die "Jev context preflight failed; no writer started"
fi

# Fix rounds asked for by the session are limited; continuing after an interruption and the owner's own
# requests are not rounds (COOK2_RESUME_KIND=continue|owner). Automatic rounds below are counted separately.
MAX_ROUNDS=${COOK2_MAX_FIX_ROUNDS:-2}
AUTO_FIX=${COOK2_AUTO_FIX:-3}
ROUNDS_FILE="$W/fix-rounds-$CODE"
if [ -n "${COOK2_RESUME:-}" ] && [ -z "${COOK2_RESUME_KIND:-}" ]; then
  rounds=$(cat "$ROUNDS_FILE" 2>/dev/null || echo 0)
  if [ "$rounds" -ge "$MAX_ROUNDS" ]; then
    echo "cook2: $CODE used its $MAX_ROUNDS fix rounds; mark it blocked and ask the owner (ask-owner.sh)" >&2
    exit 3
  fi
  printf '%s\n' "$((rounds + 1))" > "$ROUNDS_FILE"
fi

# The implementer's instructions (Claude or OpenCode): $1 follow-up text, empty for the first attempt.
impl_text() {
  local text IMPL_CHECKS
  if [ "${COOK2_PHASE_VERIFY:-0}" = 1 ]; then
    IMPL_CHECKS="Right after you finish, the helper runs migrate, gen, fmt, lint and the phase's tests and sends any failure back to a new run."
  else
    IMPL_CHECKS="No test runs before review: right after you finish, the helper runs gen, fmt and lint (ESLint, format, every workspace's typecheck; plus migrate when a migration changed) and sends any failure back to a new run; the PR then goes to an independent review and merge, and the task's tests run only at the task gate after the task's last PR. Write the tests the prompt asks for even though nothing runs them now."
  fi
  text="You are the IMPLEMENTER of one phase (one PR) of a larger task, run by a non-interactive cook3 helper in the worktree $COOK2_ROOT. Read CLAUDE.md, then load the project skills the phase prompt names and follow them (test-driven-development for code; tenant-data, zalo-channel, db-migration when the prompt says so).
Spend tokens like a budget: read only the files the prompt and the plan point to, do not re-read a file you already have, do not scan the whole repo, do not start sub-agents, stop when the acceptance criteria are met.
Edit the working tree of THIS worktree only. Do NOT commit, push, use gh, merge, run Docker or any make target. $IMPL_CHECKS Do not edit process files (.claude/, docs/plan/workflow/, scripts/cook*), add secrets or call real services (Zalo only through FakeChannel); never use .skip or .only. Finish with a short report: files changed, what you checked and how, anything you could not do.
"
  if [ -z "$1" ]; then
    text="$text
$(cat "$PROMPT")"
  else
    text="$text
This is a FOLLOW-UP run of phase $CODE: the working tree already holds the earlier attempt (see git status and git diff; never start over). The phase prompt is $PROMPT: read only the parts you need. Do this:

$1"
  fi
  printf '%s' "$text"
}
# One fresh `claude -p` run. $1 follow-up text (empty = first attempt), $2 label for the metrics line.
run_claude() {
  local started text n fix m e b t cx json usage COOK3_HELPERS
  started=$(cook2_now)
  COOK3_HELPERS="$COOK2_HELPERS"
  cx=${COOK3_COMPLEXITY:-$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("complexity") or "")' ".cook2/$COOK2_SPRINT/state.json" 2>/dev/null)}
  cx=${cx:-medium}   # no complexity recorded yet: medium; a wrong value is refused by model.py below
  fix=$(( $(cat "$ROUNDS_FILE" 2>/dev/null || echo 0) + ${attempt:-0} ))
  if ! read -r m e b t < <(COOK3_COMPLEXITY=$cx COOK3_FIX_ROUND=$fix python3 "$COOK3_HELPERS/model.py" implement) || [ -z "${t:-}" ]; then
    echo "cook3: model.py refused the inputs (see above)"; rc=2; return
  fi
  t=${COOK3_TIMEOUT:-$t}
  text=$(impl_text "$1")
  n=$(( $(ls "$W"/claude-"$CODE"-*.json 2>/dev/null | wc -l) + 1 ))
  json="$W/claude-$CODE-$n.json"
  echo "== claude -p #$n ${2:-exec} ($started): model $m, effort $e, budget \$$b, timeout ${t}s, complexity $cx, risk ${COOK3_RISK:-R1}, fix round $fix" >> "$CLOG"
  env -u TYPESAFE_API_KEY -u TYPESAFE_API_KEY_FILE perl -e "alarm $t; exec @ARGV" claude -p "$text" --model "$m" --effort "$e" --max-budget-usd "$b" \
    --permission-mode bypassPermissions --no-session-persistence --output-format json < /dev/null > "$json" 2>> "$CLOG"
  rc=$?
  [ "$rc" -eq 142 ] && rc=124   # SIGALRM from perl's alarm = time limit
  usage=$(python3 "$COOK3_HELPERS/result.py" "$json" "$CLOG")
  echo "claude: exit $rc, model $m/$e, $usage"
  [ "$rc" -eq 124 ] && echo "claude: TIME LIMIT ${t}s reached"
  cook2_metric "$TASK" "- $CODE claude ${2:-exec}: $started → $(cook2_now), exit $rc, model $m/$e, budget \$$b, $usage"
}
# One OpenCode run. $1 follow-up text (empty = first attempt), $2 label. The model follows the Claude tier model.py picks for
# this phase (complexity, risk, fix round), mapped by models.json "opencode" (owner 09/12/2026: sonnet -> DeepSeek Flash,
# opus -> GLM 5.3 on the owner's OpenCode Go login); COOK2_OC_MODEL (+ COOK2_OC_PROVIDER) overrides it (owner only).
# The provider's key is read from the owner's OpenCode login (auth.json, outside the repo) or env file into this process
# only and handed to the sandboxed run (opencode.sh) in a variable, never on a command line.
oc_auth_key() { # $1 provider -> its API key from the owner's OpenCode login (type "api" only; an OAuth login is not a key)
  python3 -I -c 'import json,sys
try: e = json.load(open(sys.argv[1])).get(sys.argv[2]) or {}
except (OSError, ValueError): e = {}
print(e.get("key") or "" if e.get("type") == "api" else "")' "${COOK2_OC_AUTH:-$HOME/.local/share/opencode/auth.json}" "$1"
}
run_opencode() {
  local started text m e b t cx fix model provider sid ocs envf out tokens
  started=$(cook2_now)
  cx=${COOK3_COMPLEXITY:-$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("complexity") or "")' ".cook2/$COOK2_SPRINT/state.json" 2>/dev/null)}
  cx=${cx:-medium}
  fix=$(( $(cat "$ROUNDS_FILE" 2>/dev/null || echo 0) + ${attempt:-0} ))
  if ! read -r m e b t < <(COOK3_COMPLEXITY=$cx COOK3_FIX_ROUND=$fix python3 "$COOK2_HELPERS/model.py" implement) || [ -z "${t:-}" ]; then
    echo "opencode: model.py refused the inputs (see above)"; rc=2; return
  fi
  t=${COOK3_TIMEOUT:-$t}
  # an owner override: the environment, else the one the runner recorded (.cook2/<sprint>/oc-model: model, provider)
  model=${COOK2_OC_MODEL:-$(sed -n 1p ".cook2/$COOK2_SPRINT/oc-model" 2>/dev/null)}
  provider=${COOK2_OC_PROVIDER:-$(sed -n 2p ".cook2/$COOK2_SPRINT/oc-model" 2>/dev/null)}
  # a pin without a provider (a one-line oc-model of before 09/12/2026) keeps the old order: openai, then xingchi
  if [ -n "$model" ]; then
    :
  elif ! read -r provider model < <(python3 "$COOK2_HELPERS/model.py" oc "$m") || [ -z "${model:-}" ]; then
    echo "opencode: models.json has no OpenCode model for tier $m (see above)"; rc=2; return
  fi
  envf=${COOK2_OC_ENV:-$HOME/.codex-acc2/env}
  ocs=${COOK2_OC_SCRIPT:-$COOK2_HELPERS/opencode.sh}
  text=$(impl_text "$1")
  sid=$(cat "$W/opencode-$CODE.session" 2>/dev/null)
  echo "== opencode ${2:-exec} ($started): model ${provider:+$provider/}$model (tier $m), timeout ${t}s, complexity $cx, risk ${COOK3_RISK:-R1}, fix round $fix" >> "$CLOG"
  out=$(
    if [ -r "$envf" ]; then set -a; . "$envf"; set +a; fi
    unset TYPESAFE_API_KEY TYPESAFE_API_KEY_FILE
    export COOK2_OC_MODEL="$model"
    if [ -n "$provider" ]; then
      export COOK2_OC_PROVIDER="$provider"
      OC_PROVIDER_KEY=$(oc_auth_key "$provider")
      if [ -n "$OC_PROVIDER_KEY" ]; then export OC_PROVIDER_KEY COOK2_OC_KEY_ENV=OC_PROVIDER_KEY; fi
    fi
    case "${provider:-xingchi}" in
      openai|xingchi) ;;
      *) [ -n "${OC_PROVIDER_KEY:-}" ] || { echo "opencode.sh: no $provider login in ${COOK2_OC_AUTH:-$HOME/.local/share/opencode/auth.json} (opencode auth login)"; exit 78; } ;;
    esac
    if [ -n "$1" ] && [ -n "$sid" ]; then
      perl -e "alarm $t; exec @ARGV" "$ocs" exec resume "$sid" "$text" < /dev/null 2>&1
    elif [ -n "$1" ]; then
      # no session id of THIS phase yet (the implementer changed mid-phase): a fresh run, never --last (it could join another phase)
      perl -e "alarm $t; exec @ARGV" "$ocs" exec --sandbox workspace-write "$text" < /dev/null 2>&1
    else
      perl -e "alarm $t; exec @ARGV" "$ocs" exec --sandbox workspace-write "$text" < /dev/null 2>&1
    fi
  )
  rc=$?
  printf '%s\n' "$out" >> "$CLOG"
  [ "$rc" -eq 142 ] && rc=124   # SIGALRM from perl's alarm = time limit
  [ "$rc" -eq 78 ] && echo "opencode: refused, not started (see $CLOG)"
  sid=$(grep -oE '^session id: ses_[A-Za-z0-9]{8,}$' "$CLOG" | tail -1 | awk '{print $3}')
  [ -n "$sid" ] && printf '%s\n' "$sid" > "$W/opencode-$CODE.session"
  tokens=$(grep -iA1 'tokens used' "$CLOG" | tail -1 | tr -dc '0-9')
  echo "opencode: exit $rc, model ${provider:+$provider/}$model, tokens ${tokens:-n/a}, session ${sid:-n/a}"
  [ "$rc" -eq 124 ] && echo "opencode: TIME LIMIT ${t}s reached"
  cook2_metric "$TASK" "- $CODE opencode ${2:-exec}: $started → $(cook2_now), exit $rc, model ${provider:+$provider/}$model, tokens ${tokens:-n/a}"
}
run_codex() {
  local text t=${COOK3_TIMEOUT:-2700}
  [[ "$t" =~ ^[0-9]+$ ]] || cook2_die "invalid Codex time limit"
  text=$(impl_text "$1")
  local output=${WFC_CODEX_RESULT_FILE:?missing Codex attempt file}
  printf '%s' "$text" | perl -e "alarm $t; exec @ARGV" python3 -I "${WFC_CODEX_HELPER:?missing pinned Codex helper}" \
    "${COOK3_MODEL:?missing Codex model}" workspace-write > "$output" 2>> "$CLOG"
  rc=$?
  [ "$rc" -ne 142 ] || rc=124
  cat "$output" >> "$CLOG"
}
run_impl() {
  case "$IMPL" in
    opencode) run_opencode "$@" ;;
    codex) run_codex "$@" ;;
    claude) run_claude "$@" ;;
  esac
}
tree_sig() { { git status --porcelain; git diff; git ls-files -o --exclude-standard -z | xargs -0 cksum 2>/dev/null; } | cksum; }

if [ -n "${COOK2_SKIP_CODEX:-}" ]; then
  rc=0
else
  run_impl "${COOK2_RESUME:-}" "$( [ -n "${COOK2_RESUME:-}" ] && echo resume || echo exec )"
fi
codex_rc=$rc

# Since 10/12/2026 a phase is reviewed and merged without a Docker check (no make up, no app image build): verify.sh runs in
# LIGHT mode (gen, fmt, lint, migrate when a migration changed), the task gate runs the task's tests, the sprint gate the
# full suite, the images and the E2E. COOK2_PHASE_VERIFY=1 brings the old per-phase check back. The implementer cannot run
# Docker, so these run here and red results go straight back to it.
LIGHT=1; [ "${COOK2_PHASE_VERIFY:-0}" = 1 ] && LIGHT=0
attempt=0
while [ "$codex_rc" -eq 0 ]; do
  COOK2_VERIFY_LIGHT=$LIGHT "$COOK2_HELPERS/verify.sh" "$TASK" "$CODE"
  vrc=$?
  [ "$vrc" -eq 0 ] && break
  [ "$vrc" -eq 1 ] || { echo "cook2: stack problem, not sent to $IMPL"; break; }
  [ "$attempt" -lt "$AUTO_FIX" ] || { echo "cook2: $AUTO_FIX automatic fix rounds used"; break; }
  attempt=$((attempt + 1))
  before=$(tree_sig)
  run_impl "Automatic check failed (excerpt below). Fix what this phase caused, in this phase's scope only. If the failure is not caused by this phase's change, change nothing and say so. Report what you did.

$(cat "$W/verify-$CODE.txt")" "auto-fix $attempt"
  codex_rc=$rc
  if [ "$(tree_sig)" = "$before" ]; then echo "cook2: $IMPL changed nothing, stopping automatic fixes"; break; fi
done
echo "== git status"
git status --short | head -40
[ "$codex_rc" -eq 0 ] || exit "$codex_rc"

[ "${vrc:-1}" -eq 0 ] || { echo "VERIFY: fail after $attempt automatic rounds; excerpt in $W/verify-$CODE.txt"; exit 4; }
echo "VERIFY: pass after $attempt automatic rounds$( [ "$LIGHT" = 1 ] && echo " (light: gen, fmt, lint, migrate when needed; tests at the task gate, build and E2E at the sprint gate)")"
