#!/usr/bin/env bash
# Local replacement for the GitHub Actions CI (owner decision 23/10/2026: no CI/CD on GitHub, tests run on
# the machine). Runs the same steps as the old ci.yml backend + web jobs on an exact commit, in a throwaway
# local clone with its own Compose project and ports, so it never touches the main dev stack. A clone, not a
# git worktree: gen-check runs git inside the tools container, which only mounts the checkout directory.
#
#   scripts/cook-local-ci.sh <PR number | git ref>
#
# Writes .cook/local-ci/<full sha>.json ({"sha", "ok", "steps": {step: exit}, "at"}) and the full log next
# to it. cook-merge-check.sh accepts a PR only when this file exists for the PR's CURRENT head with ok=true.
# Exit 0 = every step passed.
set -uo pipefail
REF=${1:?usage: cook-local-ci.sh <PR number | git ref>}
ROOT=$(git rev-parse --show-toplevel) || exit 2
ROOT=$(git -C "$ROOT" worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}') # main checkout
cd "$ROOT" || exit 2
git fetch -q origin || { echo "FAIL: git fetch"; exit 2; }
if [[ "$REF" =~ ^[0-9]+$ ]]; then
  git fetch -q origin "pull/$REF/head" || { echo "FAIL: cannot fetch PR #$REF"; exit 2; }
  SHA=$(git rev-parse FETCH_HEAD)
else
  SHA=$(git rev-parse --verify "$REF^{commit}") || exit 2
fi
SHORT=${SHA:0:7}
# Web-only mode (owner decision 01/11/2026): when every file changed against dev lies under apps/web/,
# docs/ or is a top-level *.md, the API, database and migration steps cannot be affected, so they are
# skipped: gen-check (the committed OpenAPI client must still match), lint, the web workspace's own
# tests (no database), web-check, web-build. A PR stacked on one that changes the API, or one that
# touches anything else (lockfile, compose.yaml, packages/, scripts/, Makefile), runs the full list.
# COOK_CI_FULL=1 forces the full list. Decided here, in the main checkout, where origin/dev is the
# GitHub remote branch (inside the throwaway clone "origin" is this checkout).
MODE=full
if [ -z "${COOK_CI_FULL:-}" ]; then
  MERGE_BASE=$(git merge-base origin/dev "$SHA" 2>/dev/null || true)
  CHANGED=""
  [ -n "$MERGE_BASE" ] && CHANGED=$(git diff --name-only "$MERGE_BASE" "$SHA")
  if [ -n "$CHANGED" ] && ! printf '%s\n' "$CHANGED" | grep -qvE '^(apps/web/|docs/|[^/]+\.md$)'; then
    MODE=web-only
  fi
fi
OUT="$ROOT/.cook/local-ci"; mkdir -p "$OUT"
LOG="$OUT/$SHA.log"
WT="$ROOT/.claude/worktrees/local-ci-$SHORT"
PROJECT="spa-localci-$SHORT"
# Ports derived from the SHA so two runs on different commits do not collide (range 20000-59999).
BASE=$(( 2000 + 16#${SHA:0:4} % 3800 ))

cleanup() {
  (cd "$WT" 2>/dev/null && COMPOSE_PROJECT_NAME=$PROJECT docker compose -p "$PROJECT" down -v --remove-orphans >/dev/null 2>&1)
  rm -rf "$WT"
}
trap cleanup EXIT
rm -rf "$WT"
# A local clone hardlinks the whole object store, so a fetched PR head is there even without a ref.
git clone -q --no-checkout "$ROOT" "$WT" && git -C "$WT" checkout -q --detach "$SHA" || { echo "FAIL: clone"; exit 2; }
cd "$WT" || exit 2
cp .env.example .env
sed -i.bak -e "s/^POSTGRES_HOST_PORT=.*/POSTGRES_HOST_PORT=${BASE}1/" -e "s/^REDIS_HOST_PORT=.*/REDIS_HOST_PORT=${BASE}2/" \
  -e "s/^S3_HOST_PORT=.*/S3_HOST_PORT=${BASE}3/" -e "s/^HTTP_HOST_PORT=.*/HTTP_HOST_PORT=${BASE}4/" .env && rm -f .env.bak
grep -q '^COMPOSE_PROJECT_NAME=' .env && sed -i.bak "s/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=$PROJECT/" .env && rm -f .env.bak \
  || echo "COMPOSE_PROJECT_NAME=$PROJECT" >> .env
export COMPOSE_PROJECT_NAME=$PROJECT

# Same order as the old ci.yml: backend (gen-check, lint, migrate, test) then web (web-check, web-build).
STEPS="gen-check lint migrate test web-check web-build"
[ "$MODE" = web-only ] && STEPS="gen-check lint web-test web-check web-build"
# make -f Makefile -f <extra>: the web-test rule is supplied from outside the clone, so a PR branch
# that predates the Makefile target still runs it (the later rule wins; same recipe once merged).
WEBTEST_MK="$OUT/web-test-$SHORT.mk"
printf 'web-test:\n\t$(TOOLS_NODEPS) npm test -w apps/web\n' > "$WEBTEST_MK"
run_make() { make -f Makefile -f "$WEBTEST_MK" "$1"; }
NET_ERR='ECONNRESET|ETIMEDOUT|EIDLETIMEOUT|EAI_AGAIN|network aborted|TLS handshake timeout|i/o timeout|failed to do request|dependency install failed'
steps_json=""
ok=true
: > "$LOG"
for s in $STEPS; do
  echo "== make $s ($SHORT)" >> "$LOG"
  run_make "$s" >> "$LOG" 2>&1; rc=$?
  # A network blip while npm/docker downloads is not a code failure: retry that step (twice, after a pause).
  for wait in 30 120; do
    [ $rc -ne 0 ] && tail -60 "$LOG" | grep -qE "$NET_ERR" || break
    echo "== retry make $s in ${wait}s after network error" >> "$LOG"; sleep "$wait"
    run_make "$s" >> "$LOG" 2>&1; rc=$?
  done
  steps_json+="\"$s\":$rc,"
  echo "make $s: $rc"
  [ $rc -eq 0 ] || { ok=false; break; }
done

printf '{"sha":"%s","ok":%s,"mode":"%s","steps":{%s},"at":"%s"}\n' "$SHA" "$ok" "$MODE" "${steps_json%,}" "$(date -u +%FT%TZ)" > "$OUT/$SHA.json"
grep -E "Test Files|Tests  " "$LOG" | tail -2
if $ok; then echo "OK local CI $SHORT ($MODE)"; exit 0; fi
echo "FAIL local CI $SHORT (log: $LOG)"; exit 1
