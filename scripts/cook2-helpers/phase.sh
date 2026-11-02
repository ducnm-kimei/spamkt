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
# 3. make up, make migrate, make gen (log <W>/gen-<code>.log, important lines printed), make fmt,
#    make lint (first error lines printed), short git status.
# Exit code: Codex's exit code (124 on timeout); the Docker steps only print, they never hide Codex's result.
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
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

started=$(date -Is)
if [ -n "${COOK2_RESUME:-}" ]; then
  sid=$(cat "$W/codex-$CODE.session" 2>/dev/null)
  echo "== codex resume ${sid:---last} ($started)" >> "$CLOG"
  if [ -n "$sid" ]; then
    perl -e "alarm $TIMEOUT; exec @ARGV" codex exec resume "$sid" "$COOK2_RESUME" < /dev/null >> "$CLOG" 2>&1
  else
    perl -e "alarm $TIMEOUT; exec @ARGV" codex exec resume --last "$COOK2_RESUME" < /dev/null >> "$CLOG" 2>&1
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
cook2_metric "$TASK" "- $CODE codex $( [ -n "${COOK2_RESUME:-}" ] && echo resume || echo exec ): $started → $(date -Is), exit $rc, tokens ${tokens:-n/a}"

GEN="$W/gen-$CODE.log"
{
  echo "== make up"; make up
  echo "== make migrate"; make migrate
  echo "== make gen"; make gen
} > "$GEN" 2>&1
echo "docker steps: log $GEN"
grep -iE 'ambiguous|duplicate|error|fail' "$GEN" | grep -viE 'no errors|0 errors|errorlevel' | head -15
make fmt > "$W/fmt-$CODE.log" 2>&1 || echo "make fmt failed: see $W/fmt-$CODE.log"
if make lint > "$W/lint-$CODE.log" 2>&1; then
  echo "lint: ok"
else
  echo "lint: FAIL (full log $W/lint-$CODE.log)"
  grep -E 'error|Error|✖|warning' "$W/lint-$CODE.log" | head -12
fi
echo "== git status"
git status --short | head -40
exit "$rc"
