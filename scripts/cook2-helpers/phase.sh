#!/usr/bin/env bash
# Run one cook2 phase with Codex, then the steps Codex cannot run in its sandbox (.claude/skills/cook2/SKILL.md §6.3).
#
#   scripts/cook2-helpers/phase.sh <task> <code> <branch> [base-ref]
#   scripts/cook2-helpers/phase.sh S2-03 S2-03a cook2/S2-03a-inbound-dedup
#   scripts/cook2-helpers/phase.sh S2-03 S2-03b cook2/S2-03b-... cook2/S2-03a-inbound-dedup   # stacked
#   COOK2_RESUME="fix: <log>" scripts/cook2-helpers/phase.sh S2-03 S2-03a cook2/S2-03a-...      # fix round
#
# 1. git fetch; switch to <branch> (reuse it if it exists locally or on origin, else create it from
#    origin/<base> or the given base ref). Never resets or rebases an existing branch.
# 2. Codex (through codex.sh: the cook4 API profile when the target has one, plain codex otherwise):
#    `codex exec --sandbox workspace-write` with <W>/prompt-<code>.md, stdin </dev/null, a hard
#    time limit COOK2_CODEX_TIMEOUT (2700 s). With COOK2_RESUME set, resumes the phase's Codex session with
#    that text instead. Not --ephemeral: a fix round must be able to resume the session.
#    Output: <W>/codex-<code>.log (appended), session id in <W>/codex-<code>.session.
# 3. verify.sh (make up, migrate, gen, fmt, lint, phase-scoped tests; the heavy make test runs at task-gate.sh). Red results go back to the same Codex session
#    automatically, up to COOK2_AUTO_FIX (3) rounds, stopping early when Codex changes nothing.
#    COOK2_TEST_CMD picks the tests ("none" skips them). COOK2_SKIP_CODEX=1 starts at this step.
# COOK2_RESUME rounds are limited to COOK2_MAX_FIX_ROUNDS (2), exit 3 after that, except with
# COOK2_RESUME_KIND=continue (after an interruption) or owner (the owner's `sửa #N`).
# Exit code: Codex's on failure (124 on timeout), 3 no rounds left, 4 checks still red, 0 Codex and checks ok.
#
# cook3 (.claude/skills/cook3/SKILL.md): the same steps with CLAUDE writing the code instead of Codex. Picked by
# COOK2_IMPLEMENTER=claude|codex, else by the target's flow file .cook2/<target>/flow (3 = claude, written by the
# runner for make cook3), else codex. Each Claude run (first attempt, COOK2_RESUME, automatic round) is a NEW
# `claude -p` process with its own context (no session to resume: a follow-up run is told the working tree already
# holds the earlier attempt). Model, effort, dollar cap and time limit come from scripts/cook3-helpers/models.json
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
PROMPT="$W/prompt-$CODE.md"
CLOG="$W/codex-$CODE.log"
[ -f "$PROMPT" ] || cook2_die "missing $PROMPT"
TIMEOUT=${COOK2_CODEX_TIMEOUT:-2700}
IMPL=${COOK2_IMPLEMENTER:-}
if [ -z "$IMPL" ]; then
  if [ "$(cat ".cook2/$COOK2_SPRINT/flow" 2>/dev/null)" = 3 ]; then IMPL=claude; else IMPL=codex; fi
fi
case "$IMPL" in codex|claude) ;; *) cook2_die "COOK2_IMPLEMENTER must be codex or claude, got '$IMPL'" ;; esac
[ "$IMPL" = claude ] && CLOG="$W/claude-$CODE.log"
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

run_codex() { # $1 resume text, empty for the first run
  local started sid provider
  started=$(cook2_now)
  if [ -n "$1" ]; then
    sid=$(cat "$W/codex-$CODE.session" 2>/dev/null)
    echo "== codex resume ${sid:---last} ($started)" >> "$CLOG"
    if [ -n "$sid" ]; then
      perl -e "alarm $TIMEOUT; exec @ARGV" "$COOK2_HELPERS/codex.sh" exec resume "$sid" "$1" < /dev/null >> "$CLOG" 2>&1
    else
      perl -e "alarm $TIMEOUT; exec @ARGV" "$COOK2_HELPERS/codex.sh" exec resume --last "$1" < /dev/null >> "$CLOG" 2>&1
    fi
  else
    echo "== codex exec ($started)" >> "$CLOG"
    # Codex (cook2-xc runs it on a third-party API key) must not touch git: the worktree's gitdir lies outside its
    # sandbox, so writes fail. phase.sh already switched the branch; Claude (ship.sh) commits and pushes.
    local nogit="GIT RULES (set by the cook2 helper): do not run any git command that writes or changes config or branch state (git add, commit, switch, checkout, restore, reset, stash, merge, rebase, push, pull, fetch, config) and do not run gh. Read-only git (git status, git diff, git log, git show) is fine. Only edit files in the working tree: the orchestrator (Claude) stages, commits and pushes after you finish. If a git command fails, do not work around it: ignore it and continue with the code.

"
    perl -e "alarm $TIMEOUT; exec @ARGV" "$COOK2_HELPERS/codex.sh" exec --sandbox workspace-write "$nogit$(cat "$PROMPT")" < /dev/null >> "$CLOG" 2>&1
  fi
  rc=$?
  [ "$rc" -eq 142 ] && rc=124   # SIGALRM from perl's alarm = time limit
  [ "$rc" -eq 78 ] && echo "codex: cook4 API profile refused, Codex not started (see $CLOG)"
  provider=$(grep -oE '^provider: [A-Za-z0-9_.-]+' "$CLOG" | tail -1 | awk '{print $2}')
  sid=$(grep -oE '^session id: ([0-9a-fA-F-]{36}|ses_[A-Za-z0-9]{8,})$' "$CLOG" | tail -1 | awk '{print $3}')   # Codex uuid or OpenCode ses_…, whole line only
  [ -n "$sid" ] && printf '%s\n' "$sid" > "$W/codex-$CODE.session"
  tokens=$(grep -iA1 'tokens used' "$CLOG" | tail -1 | tr -dc '0-9,' | tr -d ,)
  echo "codex: exit $rc, provider ${provider:-n/a}, tokens used ${tokens:-n/a}, session ${sid:-n/a}"
  [ "$rc" -eq 124 ] && echo "codex: TIME LIMIT ${TIMEOUT}s reached"
  cook2_metric "$TASK" "- $CODE codex ${2:-exec}: $started → $(cook2_now), exit $rc, provider ${provider:-n/a}, tokens ${tokens:-n/a}"
}
# cook3: one fresh `claude -p` run. $1 follow-up text (empty = first attempt), $2 label for the metrics line.
run_claude() {
  local started text n fix m e b t cx json usage COOK3_HELPERS
  started=$(cook2_now)
  COOK3_HELPERS="$COOK2_HELPERS/../cook3-helpers"
  cx=${COOK3_COMPLEXITY:-$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("complexity") or "")' ".cook2/$COOK2_SPRINT/state.json" 2>/dev/null)}
  cx=${cx:-medium}   # no complexity recorded yet: medium; a wrong value is refused by model.py below
  fix=$(( $(cat "$ROUNDS_FILE" 2>/dev/null || echo 0) + ${attempt:-0} ))
  if ! read -r m e b t < <(COOK3_COMPLEXITY=$cx COOK3_FIX_ROUND=$fix python3 "$COOK3_HELPERS/model.py" implement) || [ -z "${t:-}" ]; then
    echo "cook3: model.py refused the inputs (see above)"; rc=2; return
  fi
  t=${COOK3_TIMEOUT:-$t}
  text="You are the IMPLEMENTER of one phase (one PR) of a larger task, run by a non-interactive cook3 helper in the worktree $COOK2_ROOT. Read CLAUDE.md, then load the project skills the phase prompt names and follow them (test-driven-development for code; tenant-data, zalo-channel, db-migration when the prompt says so).
Spend tokens like a budget: read only the files the prompt and the plan point to, do not re-read a file you already have, do not scan the whole repo, do not start sub-agents, stop when the acceptance criteria are met.
Edit the working tree of THIS worktree only. Do NOT commit, push, use gh, merge, run Docker or any make target: right after you finish, the helper runs migrate, gen, fmt, lint and the phase's tests and sends any failure back to a new run. Do not edit process files (.claude/, docs/plan/workflow/, scripts/cook*), add secrets or call real services (Zalo only through FakeChannel); never use .skip or .only. Finish with a short report: files changed, what you ran with its real result, anything you could not do.
"
  if [ -z "$1" ]; then
    text="$text
$(cat "$PROMPT")"
  else
    text="$text
This is a FOLLOW-UP run of phase $CODE: the working tree already holds the earlier attempt (see git status and git diff; never start over). The phase prompt is $PROMPT: read only the parts you need. Do this:

$1"
  fi
  n=$(( $(ls "$W"/claude-"$CODE"-*.json 2>/dev/null | wc -l) + 1 ))
  json="$W/claude-$CODE-$n.json"
  echo "== claude -p #$n ${2:-exec} ($started): model $m, effort $e, budget \$$b, timeout ${t}s, complexity $cx, risk ${COOK3_RISK:-R1}, fix round $fix" >> "$CLOG"
  perl -e "alarm $t; exec @ARGV" claude -p "$text" --model "$m" --effort "$e" --max-budget-usd "$b" \
    --permission-mode bypassPermissions --no-session-persistence --output-format json < /dev/null > "$json" 2>> "$CLOG"
  rc=$?
  [ "$rc" -eq 142 ] && rc=124   # SIGALRM from perl's alarm = time limit
  usage=$(python3 "$COOK3_HELPERS/result.py" "$json" "$CLOG")
  echo "claude: exit $rc, model $m/$e, $usage"
  [ "$rc" -eq 124 ] && echo "claude: TIME LIMIT ${t}s reached"
  cook2_metric "$TASK" "- $CODE claude ${2:-exec}: $started → $(cook2_now), exit $rc, model $m/$e, budget \$$b, $usage"
}
run_impl() { if [ "$IMPL" = claude ]; then run_claude "$@"; else run_codex "$@"; fi; }
tree_sig() { { git status --porcelain; git diff; git ls-files -o --exclude-standard -z | xargs -0 cksum 2>/dev/null; } | cksum; }

if [ -n "${COOK2_SKIP_CODEX:-}" ]; then
  rc=0
else
  run_impl "${COOK2_RESUME:-}" "$( [ -n "${COOK2_RESUME:-}" ] && echo resume || echo exec )"
fi
codex_rc=$rc

# Codex cannot run Docker, so the checks run here and red results go straight back to it. Claude only
# gets involved once this loop gives up.
attempt=0
while [ "$codex_rc" -eq 0 ]; do
  "$COOK2_HELPERS/verify.sh" "$TASK" "$CODE"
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
echo "VERIFY: pass after $attempt automatic rounds"
