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
# 2. Codex: `codex exec --sandbox workspace-write` with <W>/prompt-<code>.md, stdin </dev/null, a hard
#    time limit COOK2_CODEX_TIMEOUT (2700 s). With COOK2_RESUME set, resumes the phase's Codex session with
#    that text instead. Not --ephemeral: a fix round must be able to resume the session.
#    Output: <W>/codex-<code>.log (appended), session id in <W>/codex-<code>.session.
# 3. verify.sh (make up, migrate, gen, fmt, lint, phase-scoped tests; the heavy make test runs at task-gate.sh). Red results go back to the same Codex session
#    automatically, up to COOK2_AUTO_FIX (3) rounds, stopping early when Codex changes nothing.
#    COOK2_TEST_CMD picks the tests ("none" skips them). COOK2_SKIP_CODEX=1 starts at this step.
# COOK2_RESUME rounds are limited to COOK2_MAX_FIX_ROUNDS (2), exit 3 after that, except with
# COOK2_RESUME_KIND=continue (after an interruption) or owner (the owner's `sửa #N`).
# Exit code: Codex's on failure (124 on timeout), 3 no rounds left, 4 checks still red, 0 Codex and checks ok.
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
  local started sid
  started=$(cook2_now)
  if [ -n "$1" ]; then
    sid=$(cat "$W/codex-$CODE.session" 2>/dev/null)
    echo "== codex resume ${sid:---last} ($started)" >> "$CLOG"
    if [ -n "$sid" ]; then
      perl -e "alarm $TIMEOUT; exec @ARGV" codex exec resume "$sid" "$1" < /dev/null >> "$CLOG" 2>&1
    else
      perl -e "alarm $TIMEOUT; exec @ARGV" codex exec resume --last "$1" < /dev/null >> "$CLOG" 2>&1
    fi
  else
    echo "== codex exec ($started)" >> "$CLOG"
    perl -e "alarm $TIMEOUT; exec @ARGV" codex exec --sandbox workspace-write "$(cat "$PROMPT")" < /dev/null >> "$CLOG" 2>&1
  fi
  rc=$?
  [ "$rc" -eq 142 ] && rc=124   # SIGALRM from perl's alarm = time limit
  sid=$(grep -oiE 'session id: [0-9a-f-]{36}' "$CLOG" | tail -1 | awk '{print $3}')
  [ -n "$sid" ] && printf '%s\n' "$sid" > "$W/codex-$CODE.session"
  tokens=$(grep -iA1 'tokens used' "$CLOG" | tail -1 | tr -dc '0-9,' | tr -d ,)
  echo "codex: exit $rc, tokens used ${tokens:-n/a}, session ${sid:-n/a}"
  [ "$rc" -eq 124 ] && echo "codex: TIME LIMIT ${TIMEOUT}s reached"
  cook2_metric "$TASK" "- $CODE codex ${2:-exec}: $started → $(cook2_now), exit $rc, tokens ${tokens:-n/a}"
}
tree_sig() { { git status --porcelain; git diff; git ls-files -o --exclude-standard -z | xargs -0 cksum 2>/dev/null; } | cksum; }

if [ -n "${COOK2_SKIP_CODEX:-}" ]; then
  rc=0
else
  run_codex "${COOK2_RESUME:-}" "$( [ -n "${COOK2_RESUME:-}" ] && echo resume || echo exec )"
fi
codex_rc=$rc

# Codex cannot run Docker, so the checks run here and red results go straight back to it. Claude only
# gets involved once this loop gives up.
attempt=0
while [ "$codex_rc" -eq 0 ]; do
  "$COOK2_HELPERS/verify.sh" "$TASK" "$CODE"
  vrc=$?
  [ "$vrc" -eq 0 ] && break
  [ "$vrc" -eq 1 ] || { echo "cook2: stack problem, not sent to Codex"; break; }
  [ "$attempt" -lt "$AUTO_FIX" ] || { echo "cook2: $AUTO_FIX automatic fix rounds used"; break; }
  attempt=$((attempt + 1))
  before=$(tree_sig)
  run_codex "Automatic check failed (excerpt below). Fix what this phase caused, in this phase's scope only. If the failure is not caused by this phase's change, change nothing and say so. Report what you did.

$(cat "$W/verify-$CODE.txt")" "auto-fix $attempt"
  codex_rc=$rc
  if [ "$(tree_sig)" = "$before" ]; then echo "cook2: Codex changed nothing, stopping automatic fixes"; break; fi
done
echo "== git status"
git status --short | head -40
[ "$codex_rc" -eq 0 ] || exit "$codex_rc"
[ "${vrc:-1}" -eq 0 ] || { echo "VERIFY: fail after $attempt automatic rounds; excerpt in $W/verify-$CODE.txt"; exit 4; }
echo "VERIFY: pass after $attempt automatic rounds"
