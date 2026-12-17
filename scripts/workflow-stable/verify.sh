#!/usr/bin/env bash
# Run a phase's checks in Docker, stop at the first red stage (.claude/skills/workflow-stable/SKILL.md §6.4).
#
#   scripts/workflow-stable/verify.sh <task> <code>
#   COOK2_TEST_CMD="make test-api" ...   # default: the phase's own tests (below); "none" skips tests
#   COOK2_TEST_FULL=1                    # the whole make test (test-sql included) instead; owner/debug only
#
# Heavy tests (whole make test, test-sql, test-migrate-gate) do NOT run per phase or per PR (owner decision
# 11/11/2026): they run once per task at task-gate.sh, together with the full CI. A phase runs migrate (catalog
# gate), gen, lint and the Vitest paths of what it changed (+ isolation and RBAC suites when sensitive source changed).
#
#   COOK2_SMOKE=auto|always|never      # make smoke-zalo; auto: when the phase touches a Zalo seam (below)
#   COOK2_E2E=auto|always|never        # make e2e-zalo (S2-22, Playwright); auto: when the diff touches the inbox or channel UI
#                                      # (`scripts/smoke-zalo.sh --e2e-paths`); runs after smoke-zalo, log <W>/e2e-<code>.log
#
# Stages: make up, make migrate, make gen, make fmt, make lint, tests (under the machine-wide heavy lock), then make smoke-zalo (S2-21d) when
# the diff from origin/<base> (committed, uncommitted or new files) touches a Zalo seam (the list:
# `scripts/smoke-zalo.sh --seams`): seams each side otherwise tests only with fakes. Full logs stay in <W>; only a short
# excerpt is printed and kept in <W>/verify-<code>.txt, ready to hand to Codex. A catalog gate failure in
# make migrate rebuilds this project's database once before it counts as red.
# Last line: VERIFY: pass | VERIFY: fail <stage>. Exit: 0 pass, 1 red, 2 the stack did not start or the network flaked
# (the light-mode steps retry a network flake twice first; phase.sh does not hand exit 2 to the implementer).
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
cook2_mark_running
TASK=${1:?usage: verify.sh <task> <code>}
CODE=${2:?code required}
W=$(cook2_dir "$TASK")
OUT="$W/verify-$CODE.txt"
TEST_CMD=${COOK2_TEST_CMD:-}
SMOKE=${COOK2_SMOKE:-auto}
E2E=${COOK2_E2E:-auto}
E2E_PATHS=$(sh scripts/smoke-zalo.sh --e2e-paths) # the path list lives in smoke-zalo.sh
ZALO_SEAMS=$(sh scripts/smoke-zalo.sh --seams) # the path list lives in smoke-zalo.sh

strip() { perl -pe 's/\e\[[0-9;?]*[a-zA-Z]//g'; }
red() { # $1 stage, $2 log, $3 exit code
  { echo "stage: $1 (full log $2)"
    strip < "$2" | grep -E -A6 'FAIL|ERROR|error TS|  error  |✖|not ok|Error:|\*\*\*' | cut -c1-300 | head -c 6000
  } > "$OUT"
  [ "$(wc -l < "$OUT")" -gt 1 ] || { strip < "$2" | tail -40 | cut -c1-300 >> "$OUT"; }
  head -30 "$OUT"
  if cook2_net_flake "$2"; then echo "VERIFY: fail $1 (network, not the code)"; exit 2; fi
  echo "VERIFY: fail $1"
  exit "$3"
}

GEN="$W/gen-$CODE.log"
: > "$GEN"
# LIGHT mode (COOK2_VERIFY_LIGHT=1, phase.sh's default since 10/12/2026: a phase is reviewed and merged, no Docker check):
# the steps that WRITE files the PR must carry, then lint. No make up, no app image build, no tests.
#   make migrate  only when the diff touches a migration or the Drizzle schema: postgres alone, then the catalog gate.
#                 A migration that does not apply would break every lane's and gate's migrate once on dev, and a merged
#                 migration may not be edited (guard hook), so it is checked before review.
#   make gen      OpenAPI spec + TS clients (committed; the task gate's gen-check fails without them)
#   make fmt      Prettier (the task gate's lint checks the format)
#   make lint     ESLint, Prettier check and every workspace's typecheck (owner decision 10/12/2026, after #1672 merged a
#                 type error that reddened every gate on dev): tools container without services, hook tests skipped
#                 (-o hooks-test: host-side harness tests, run at the task gate)
if [ "${COOK2_VERIFY_LIGHT:-0}" = 1 ]; then
  base=$(git merge-base "origin/$COOK2_BASE" HEAD 2>/dev/null) || base=""
  changed=$( { [ -n "$base" ] && git diff --name-only "$base"; git ls-files --others --exclude-standard; } )
  if [ -z "$base" ] || printf '%s\n' "$changed" | grep -E '^apps/api/(db/|src/db/)' > /dev/null; then
    if ! cook2_net_retry "$GEN" append make migrate; then
      grep -q 'catalog-gate:' "$GEN" || red migrate "$GEN" 1
      echo "catalog gate red: rebuilding database of $COMPOSE_PROJECT_NAME once"
      docker compose down -v --remove-orphans >> "$GEN" 2>&1
      make migrate >> "$GEN" 2>&1 || red migrate "$GEN" 1
    fi
    echo "migrate: ok"
  fi
  cook2_net_retry "$GEN" append make gen || red gen "$GEN" 1
  # Prettier needs no service: the tools container without Postgres/Redis/MinIO (TOOLS_NODEPS), so nothing else starts.
  cook2_net_retry "$W/fmt-$CODE.log" trunc make fmt TOOLS='$(TOOLS_NODEPS)' || red fmt "$W/fmt-$CODE.log" 1
  cook2_net_retry "$W/lint-$CODE.log" trunc make -o hooks-test lint TOOLS='$(TOOLS_NODEPS)' || red lint "$W/lint-$CODE.log" 1
  echo "lint: ok"
  rm -f "$OUT"
  echo "VERIFY: pass (light: gen, fmt, lint$( [ -n "$base" ] && printf '%s\n' "$changed" | grep -qE '^apps/api/(db/|src/db/)' && echo ', migrate'))"
  exit 0
fi
make up >> "$GEN" 2>&1 || red up "$GEN" 2
if ! make migrate >> "$GEN" 2>&1; then
  # A migration edited before its PR merged leaves this stack's database out of step with the catalog
  # contract. That is not a code bug: rebuild the database once (never the owner's stack, see common.sh).
  grep -q 'catalog-gate:' "$GEN" || red migrate "$GEN" 1
  echo "catalog gate red: rebuilding database of $COMPOSE_PROJECT_NAME once"
  docker compose down -v --remove-orphans >> "$GEN" 2>&1
  make up >> "$GEN" 2>&1 || red up "$GEN" 2
  make migrate >> "$GEN" 2>&1 || red migrate "$GEN" 1
fi
make gen >> "$GEN" 2>&1 || red gen "$GEN" 1
make fmt > "$W/fmt-$CODE.log" 2>&1 || red fmt "$W/fmt-$CODE.log" 1
make lint > "$W/lint-$CODE.log" 2>&1 || red lint "$W/lint-$CODE.log" 1
echo "lint: ok"
phase_tests() { # paths of the tests this diff reaches; same mapping as fast_tests in cook-local-ci.sh
  local base changed f d t out=" "
  add() { [ -n "$1" ] && case "$out" in *" $1 "*) ;; *) out="$out$1 " ;; esac; }
  base=$(git merge-base "origin/$COOK2_BASE" HEAD 2>/dev/null) || base=""
  changed=$(git diff --name-only "$base"; git ls-files --others --exclude-standard)
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.test.ts|*.test.tsx) [ -f "$f" ] && add "$f" ;;
      apps/api/src/modules/*/*|apps/api/src/platform/*/*)
        d=${f#apps/api/src/*/}; d=${d%%/*}
        if [ -d "apps/api/test/$d" ]; then add "apps/api/test/$d/"
        else for t in apps/api/test/"$d"*.test.ts; do [ -f "$t" ] && add "$t"; done; fi ;;
      apps/api/test/*/*.ts) add "$(dirname "$f")/" ;;
      apps/web/*|apps/zalo-gateway/*) d=${f#apps/}; add "apps/${d%%/*}/" ;;
      packages/*/*) d=${f#packages/}; add "packages/${d%%/*}/" ;;
    esac
  done <<< "$changed"
  if printf '%s\n' "$changed" | grep -qE '^(apps|packages)/[^/]+/src/'; then
    for f in test/*.test.ts; do [ -f "$f" ] && add "$f"; done
  fi
  if printf '%s\n' "$changed" | grep -qE '^(apps/api/src/|apps/api/db/|apps/api/test/support/|apps/zalo-gateway/src/|packages/shared/src/|docs/plan/(permissions|erd)\.md)'; then
    add apps/api/test/isolation/; add apps/api/test/rbac/
  fi
  # Nothing mapped, or the diff is unknown: the cheap safety suites instead of no test at all.
  if [ -z "$base" ] || [ -z "${out// /}" ]; then add apps/api/test/isolation/; add apps/api/test/rbac/; fi
  printf '%s' "${out# }"
}
if [ -z "$TEST_CMD" ]; then
  if [ -n "${COOK2_TEST_FULL:-}" ]; then TEST_CMD="make test"
  else
    paths=$(phase_tests)
    TEST_CMD="make test-paths P=\"${paths% }\""
  fi
fi
if [ "$TEST_CMD" != none ]; then
  # Phase tests (make test-paths) do NOT take the machine-wide heavy lock shared with workshopman-crm (owner
  # decision 16/11/2026: that lock is for the sprint gate only). Only the whole `make test` (COOK2_TEST_FULL=1) holds
  # it, and it takes it itself through the Makefile.
  echo "tests: $TEST_CMD"
  eval "$TEST_CMD" > "$W/test-$CODE.log" 2>&1 || red test "$W/test-$CODE.log" 1
  strip < "$W/test-$CODE.log" | grep -E 'Test Files|^ *Tests ' | tail -4
fi
if [ "$SMOKE" = auto ]; then
  base=$(git merge-base "origin/$COOK2_BASE" HEAD 2>/dev/null) || base=""
  if [ -z "$base" ]; then SMOKE=always # unknown diff: run it rather than skip it
  else
    # Listed first, then matched: grep -q closing the pipe early would SIGPIPE git under pipefail.
    changed=$(git diff --name-only "$base"; git ls-files --others --exclude-standard)
    if printf '%s\n' "$changed" | grep -E "$ZALO_SEAMS" > /dev/null; then SMOKE=always; fi
  fi
fi
if [ "$SMOKE" = always ]; then
  make smoke-zalo > "$W/smoke-$CODE.log" 2>&1 || red smoke-zalo "$W/smoke-$CODE.log" 1
  echo "smoke-zalo: ok"
fi
if [ "$E2E" = auto ]; then
  base=$(git merge-base "origin/$COOK2_BASE" HEAD 2>/dev/null) || base=""
  if [ -z "$base" ]; then E2E=always
  else
    changed=$(git diff --name-only "$base"; git ls-files --others --exclude-standard)
    if printf '%s\n' "$changed" | grep -E "$E2E_PATHS" > /dev/null; then E2E=always; fi
  fi
fi
if [ "$E2E" = always ]; then
  make e2e-zalo > "$W/e2e-$CODE.log" 2>&1 || red e2e-zalo "$W/e2e-$CODE.log" 1
  echo "e2e-zalo: ok"
fi
rm -f "$OUT"
echo "VERIFY: pass"
