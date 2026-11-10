#!/usr/bin/env bash
# Local replacement for the GitHub Actions CI (owner decision 23/10/2026: no CI/CD on GitHub, tests run on
# the machine). Runs the old ci.yml backend + web steps on an exact commit, in a local clone with its own
# Compose project and ports, so it never touches the main dev stack or a cook2 worktree. A clone, not a git
# worktree: gen-check runs git inside the tools container, which only mounts the checkout directory.
#
#   scripts/cook-local-ci.sh <PR number | git ref>
#
# Writes <main checkout>/.cook/local-ci/<full sha>.json ({"sha","ok","mode","steps":{step:exit},"at"}) and the
# log next to it. cook-merge-check.sh accepts a PR only with ok=true for its CURRENT head, or for a commit with
# the identical tree. Exit 0 = every step passed, 1 = a step failed, 2 = infrastructure (fetch, clone, lock).
#
# Two tiers (owner decision 10/11/2026, same model as workshopman-crm #878): the full suite on every PR took
# 10-36 min and up to 18 h of machine time a day, so the PR gate runs a fast tier and the full suite runs once
# per task (scripts/cook2-helpers/task-gate.sh). Modes, from the files changed against origin/dev:
#   docs      only docs/ or *.md                    -> no step (nothing executable changed)
#   web-only  only apps/web/, docs/, *.md           -> gen-check, lint, web-test, web-check, web-build
#   fast      anything else (the PR gate)           -> gen-check, lint (typecheck), migrate (catalog gate),
#             Vitest on the test directories of the changed modules only (fast_tests below), plus the
#             tenant isolation and RBAC suites when apps/api, apps/zalo-gateway or packages/shared source
#             changed, web-check, and web-build when apps/web or packages/ changed
#   full      COOK_CI_TIER=full (task gate) or COOK_CI_FULL=1, or a change to FULL_PATHS below (DB, RLS,
#             permissions, platform, test bootstrap, dependencies, build/harness files): the whole list,
#             `make test` included (Vitest, test-sql, test-migrate-gate), and web-build
# A full result also satisfies a fast request; a fast result never satisfies a full one (cover table in ok_file).
# COOK_CI_PLAN=1 prints the decision (mode, steps) and exits without running anything.
#
# Load (owner decision 02/11/2026 and 10/11/2026): one CI run at a time per repository (.cook/ci.lock.d), and the
# test and web-build steps also hold a machine-wide heavy slot shared with the other repositories on this server
# (COOK_HEAVY_DIR, default ~/.local/state/cook-heavy, COOK_HEAVY_SLOTS slots, default 2), so two repositories
# never run more than two test suites at once. The Compose project spa-localci is reused between runs: its tools
# image stays, every volume (node_modules, database, Redis, object storage, Caddy, Zalo) is removed before and
# after each run. Its Postgres runs with
# fsync, synchronous_commit and full_page_writes off (throwaway data, far less disk IO).
set -uo pipefail
REF=${1:?usage: cook-local-ci.sh <PR number | git ref>}
BASE_BRANCH=dev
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
OUT="$ROOT/.cook/local-ci"; mkdir -p "$OUT"
LOG="$OUT/$SHA.log"

# <json> [mode]: ok=true and, with a mode, a run that covered at least that mode. Results written before the
# tiers have no mode (a full run when they list a test step) or mode "reused" (unknown: covers docs only).
ok_file() {
  python3 - "$@" <<'PY' 2>/dev/null
import json, sys
d = json.load(open(sys.argv[1]))
mode = d.get("mode")
if mode not in ("full", "fast", "web-only", "docs"):
    mode = "full" if "test" in (d.get("steps") or {}) else "docs"
cover = {"full": {"full"}, "fast": {"full", "fast"}, "web-only": {"full", "web-only"},
         "docs": {"full", "fast", "web-only", "docs"}}
want = sys.argv[2] if len(sys.argv) > 2 else None
print(mode)
sys.exit(0 if d.get("ok") is True and (want is None or mode in cover.get(want, ())) else 1)
PY
}

MB=$(git merge-base "origin/$BASE_BRANCH" "$SHA" 2>/dev/null || true)
CHANGED=""
[ -n "$MB" ] && CHANGED=$(git diff --name-only "$MB" "$SHA")
# A change here can break any test, or touches tenant isolation, permissions or the database: run the full
# suite on the PR itself (cook2 SKILL §6.4: DB, permissions and isolation need the whole make test).
FULL_PATHS='^(Makefile|compose[^/]*\.ya?ml|\.env\.example|deploy/|scripts/|\.claude/hooks/|\.github/|package(-lock)?\.json|(apps|packages)/[^/]+/package\.json|apps/api/db/|apps/api/src/platform/(db|tenant|crypto|security|outbox)/|apps/api/src/modules/(platform|rbac|auth)/|apps/api/test/(db/|isolation/|support/db-catalog)|packages/shared/src/(permissions|rbac|role-escalation|roles|system-role-templates)\.ts$)|(^|/)vitest\.config\.[cm]?ts$|(^|/)tsconfig[^/]*\.json$'
# Source whose bugs can leak another tenant's data or widen access: the isolation and RBAC suites run too.
SENSITIVE='^(apps/api/src/|apps/zalo-gateway/src/|packages/shared/src/)'

MODE=fast
# Here-strings, not pipes: with pipefail, grep -q closing early would SIGPIPE the writer and invert the test.
if [ -n "${COOK_CI_FULL:-}" ] || [ "${COOK_CI_TIER:-fast}" = full ] || [ -z "$CHANGED" ]; then
  MODE=full
elif ! grep -qvE '^docs/|\.md$' <<< "$CHANGED"; then
  MODE=docs
elif ! grep -qvE '^(apps/web/|docs/)|\.md$' <<< "$CHANGED"; then
  MODE=web-only
elif grep -qE "$FULL_PATHS" <<< "$CHANGED"; then
  MODE=full
fi

# Fast tier test selection, by directory like workshopman-crm selects changed Go packages: the API tests boot the
# whole AppModule, so Vitest's module graph (--changed) reaches almost every test file from any module change
# (302 of 353 files for #598). Read from the commit itself (git, before any clone), so COOK_CI_PLAN shows it.
# Cross-module breakage that this misses fails the typecheck in lint, or the full suite at the task gate.
#   changed *.test.ts(x)                      -> that file
#   apps/api/src/modules/<m>/, platform/<p>/  -> apps/api/test/<m>/ or <p>/ when that directory exists
#   apps/api/test/support/<x>.ts              -> every API test that imports it
#   apps/web/, apps/zalo-gateway/, packages/shared/ (non-test file) -> that workspace's own tests
#   SENSITIVE source                          -> plus the tenant isolation and RBAC suites
fast_tests() {
  local f d out=" "
  add() { [ -n "$1" ] && case "$out" in *" $1 "*) ;; *) out="$out$1 " ;; esac; }
  has_dir() { [ -n "$(git ls-tree -d --name-only "$SHA" "$1" 2>/dev/null)" ]; }
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.test.ts|*.test.tsx) git cat-file -e "$SHA:$f" 2>/dev/null && add "$f" ;;
    esac
    case "$f" in
      apps/api/src/modules/*/*|apps/api/src/platform/*/*)
        d=${f#apps/api/src/*/}; d=apps/api/test/${d%%/*}; has_dir "$d" && add "$d/" ;;
      apps/api/test/support/*.ts)
        for d in $(git grep -l -e "support/$(basename "$f" .ts)\.js'" -e "support/$(basename "$f" .ts)'" "$SHA" -- 'apps/api/test/*.test.ts' 2>/dev/null); do add "${d#"$SHA":}"; done ;;
      apps/web/*) [[ "$f" == *.test.ts* ]] || add apps/web/ ;;
      apps/zalo-gateway/*) [[ "$f" == *.test.ts* ]] || add apps/zalo-gateway/ ;;
      packages/shared/*) [[ "$f" == *.test.ts* ]] || add packages/shared/ ;;
    esac
  done <<< "$CHANGED"
  if grep -qE "$SENSITIVE" <<< "$CHANGED"; then add apps/api/test/isolation/; add apps/api/test/rbac/; fi
  # Drop files already covered by a selected directory (Vitest filters are path substrings).
  local keep=" " p q covered
  for p in $out; do
    covered=""
    for q in $out; do [[ "$q" == */ && "$p" != "$q" && "$p" == "$q"* ]] && covered=1; done
    [ -n "$covered" ] || keep="$keep$p "
  done
  keep=${keep# }; printf '%s' "${keep% }"
}
FAST_TESTS=""
[ "$MODE" = fast ] && FAST_TESTS=$(fast_tests)

case "$MODE" in
  docs) STEPS="" ;;
  web-only) STEPS="gen-check lint web-test web-check web-build" ;;
  fast)
    STEPS="gen-check lint migrate test-fast web-check"
    grep -qE '^(apps/web/|packages/)' <<< "$CHANGED" && STEPS="$STEPS web-build" ;;
  full) STEPS="gen-check lint migrate test web-check web-build" ;;
esac
if [ -n "${COOK_CI_PLAN:-}" ]; then
  echo "mode=$MODE sha=$SHORT steps=${STEPS:-none}${FAST_TESTS:+ tests=$FAST_TESTS}"; exit 0
fi

# Same content already green: this commit, or another with the identical tree (stack tip merged into its parent,
# a merge commit, a re-push), with a mode that covers this one. COOK_CI_FORCE=1 runs anyway.
reuse() {
  [ -z "${COOK_CI_FORCE:-}" ] || return 1
  ok_file "$OUT/$SHA.json" "$MODE" >/dev/null && { echo "OK local CI $SHORT (already green)"; return 0; }
  local tree s f m
  tree=$(git rev-parse --verify -q "$SHA^{tree}") || return 1
  for f in $(ls -t "$OUT"/*.json 2>/dev/null | head -300); do
    s=$(basename "$f" .json)
    [ "$s" != "$SHA" ] || continue
    [ "$(git rev-parse --verify -q "$s^{tree}" 2>/dev/null)" = "$tree" ] || continue
    m=$(ok_file "$f" "$MODE") || continue
    printf '{"sha":"%s","ok":true,"mode":"%s","reused_from":"%s","at":"%s"}\n' "$SHA" "$m" "$s" "$(date -u +%FT%TZ)" > "$OUT/$SHA.json"
    echo "OK local CI $SHORT (reused: same content passed at ${s:0:7}, $m)"; return 0
  done
  return 1
}
reuse && exit 0

if [ "$MODE" = docs ]; then
  printf '{"sha":"%s","ok":true,"mode":"docs","steps":{},"at":"%s"}\n' "$SHA" "$(date -u +%FT%TZ)" > "$OUT/$SHA.json"
  echo "OK local CI $SHORT (docs: nothing to run)"; exit 0
fi

# One CI run at a time per repository (agents and the coordinator alike): two stacks at once made the
# timing-sensitive tests red for no reason (owner decision 02/11/2026). A directory is the lock (mkdir is atomic,
# also on macOS); it holds the owner's PID, and a lock whose PID is gone is stale and taken over. Waits up to 6 h.
# COOK_CI_NOLOCK=1 skips the lock.
LOCKD="$ROOT/.cook/ci.lock.d"
acquire_lock() {
  [ -n "${COOK_CI_NOLOCK:-}" ] && return 0
  local waited=0 holder
  until mkdir "$LOCKD" 2>/dev/null; do
    holder=$(cat "$LOCKD/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$LOCKD"; continue; fi
    if [ "$waited" -ge 21600 ]; then echo "FAIL: another local CI run holds the lock (pid ${holder:-?}) for over 6 h"; exit 2; fi
    [ "$waited" -ne 0 ] || echo "waiting for the CI lock held by pid ${holder:-?} ..."
    sleep 10; waited=$((waited + 10))
  done
  echo $$ > "$LOCKD/pid"
}
release_lock() { [ -d "$LOCKD" ] && [ "$(cat "$LOCKD/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCKD"; return 0; }
acquire_lock
# cook2 starts local CI in the background as soon as the PR opens and finish.sh asks again later: the run that
# held the lock may have just made this commit green.
if reuse; then release_lock; exit 0; fi

PROJECT=spa-localci
WT="$OUT/wt"
OVERRIDE="$OUT/compose.ci.yaml"
# node_modules too: the workspaces' nested node_modules (apps/web/node_modules, ...) live in the clone, which is
# recreated, while the volume's install stamp would claim a complete install (seen: openapi-typescript missing).
DATA_VOLUMES="node_modules pgdata redisdata miniodata caddydata zalodata"
reset_stack() {
  [ -d "$WT" ] && (cd "$WT" && COMPOSE_PROJECT_NAME=$PROJECT docker compose -p "$PROJECT" --profile tools down --remove-orphans >/dev/null 2>&1)
  # A run killed before its trap (or whose clone is gone) leaves containers that would pin the volumes.
  docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker rm -f >/dev/null 2>&1
  local v
  for v in $DATA_VOLUMES; do docker volume rm -f "${PROJECT}_$v" >/dev/null 2>&1; done
  return 0
}
# Containers run as root and leave root-owned files (caches, generated code) in the clone. On the APFS volume of
# this server one rm pass can report "Directory not empty" and leave entries behind, mostly files written seconds
# earlier (web-build's .next): retry for up to ~30 s, deleting as root.
remove_clone() {
  [ -e "$WT" ] || return 0
  local i
  for i in 1 2 3 4 5 6; do
    rm -rf "$WT" 2>/dev/null
    [ -e "$WT" ] || return 0
    docker run --rm -v "$OUT":/out alpine:3 sh -c 'find /out/wt -depth -mindepth 1 -delete; rmdir /out/wt' >/dev/null 2>&1
    [ -e "$WT" ] || return 0
    sleep 5
  done
  echo "FAIL: cannot remove $WT"; return 1
}
cleanup() { reset_stack; remove_clone; release_lock; }
trap cleanup EXIT
reset_stack; remove_clone || exit 2
# A local clone hardlinks the whole object store, so a fetched PR head and the merge base are there without a ref.
git clone -q --no-checkout "$ROOT" "$WT" && git -C "$WT" checkout -q --detach "$SHA" || { echo "FAIL: clone"; exit 2; }
cd "$WT" || exit 2
free_ports() { python3 -c 'import socket
ss=[socket.socket() for _ in range(5)]
[s.bind(("127.0.0.1",0)) for s in ss]
print(" ".join(str(s.getsockname()[1]) for s in ss))'; }
read -r P1 P2 P3 P4 P5 < <(free_ports)
# Outside the clone: gen-check fails on any untracked file the clone gains.
cat > "$OVERRIDE" <<'YAML'
# Written by scripts/cook-local-ci.sh for the throwaway CI database only: no durability needed, far less disk IO.
services:
  postgres:
    command: [postgres, -c, app.environment=development, -c, fsync=off, -c, synchronous_commit=off, -c, full_page_writes=off]
YAML
cp .env.example .env
sed -i.bak -e "s/^POSTGRES_HOST_PORT=.*/POSTGRES_HOST_PORT=$P1/" -e "s/^REDIS_HOST_PORT=.*/REDIS_HOST_PORT=$P2/" \
  -e "s/^S3_HOST_PORT=.*/S3_HOST_PORT=$P3/" -e "s/^HTTP_HOST_PORT=.*/HTTP_HOST_PORT=$P4/" \
  -e "s/^ZALO_HOST_PORT=.*/ZALO_HOST_PORT=$P5/" -e '/^COMPOSE_FILE=/d' -e '/^COMPOSE_PROJECT_NAME=/d' .env && rm -f .env.bak
printf '\nCOMPOSE_PROJECT_NAME=%s\nCOMPOSE_FILE=compose.yaml:%s\n' "$PROJECT" "$OVERRIDE" >> .env
export COMPOSE_PROJECT_NAME=$PROJECT
export COMPOSE_FILE="compose.yaml:$OVERRIDE"

# Machine-wide heavy slot, shared by every repository on this server that uses the same directory. flock is
# Linux only: without it (macOS dev machine) the step runs without a slot, the per-repository lock still holds.
heavy() {
  command -v flock >/dev/null 2>&1 || { "$@"; return; }
  local dir=${COOK_HEAVY_DIR:-$HOME/.local/state/cook-heavy} slots=${COOK_HEAVY_SLOTS:-2} i fd rc waited=0
  mkdir -p "$dir"
  while :; do
    for i in $(seq 1 "$slots"); do
      exec {fd}>"$dir/heavy-$i.lock"
      if flock -n "$fd"; then "$@"; rc=$?; exec {fd}>&-; return $rc; fi
      exec {fd}>&-
    done
    [ "$waited" -ne 0 ] || echo "== waiting for a machine-wide heavy slot ($dir, $slots slots)"
    sleep 30; waited=$((waited + 30))
  done
}
# Fast tier tests: the test files whose module graph reaches a changed file, then the isolation and RBAC suites
# when tenant-sensitive source changed. make test-db first: the same migrated test database as make test.
test_fast() {
  [ -n "$FAST_TESTS" ] || { echo "no test selected for the changed files: nothing to run"; return 0; }
  make test-db || return 1
  echo "vitest run $FAST_TESTS"
  # shellcheck disable=SC2086  # one path filter per word on purpose
  docker compose run --rm --build tools npx vitest run --passWithNoTests $FAST_TESTS
}
# make -f Makefile -f <extra>: the web-test rule is supplied from outside the clone, so a PR branch
# that predates the Makefile target still runs it (the later rule wins; same recipe once merged).
WEBTEST_MK="$OUT/web-test.mk"
printf 'web-test:\n\t$(TOOLS_NODEPS) npm test -w apps/web\n' > "$WEBTEST_MK"
step() {
  case "$1" in
    test) heavy make -f Makefile -f "$WEBTEST_MK" test ;;
    test-fast) heavy test_fast ;;
    web-build) heavy make -f Makefile -f "$WEBTEST_MK" web-build ;;
    *) make -f Makefile -f "$WEBTEST_MK" "$1" ;;
  esac
}
NET_ERR='ECONNRESET|ETIMEDOUT|EIDLETIMEOUT|EAI_AGAIN|network aborted|TLS handshake timeout|i/o timeout|failed to do request|dependency install failed'
steps_json=""
ok=true
: > "$LOG"
echo "== mode $MODE ($SHORT): $STEPS" >> "$LOG"
for s in $STEPS; do
  echo "== make $s ($SHORT, $MODE) $(date -u +%T)" >> "$LOG"
  step "$s" >> "$LOG" 2>&1; rc=$?
  # A network blip while npm/docker downloads is not a code failure: retry that step (twice, after a pause).
  # Test steps are never retried: a red test is a result, not a blip.
  for wait in 30 120; do
    case "$s" in test|test-fast|web-test) break ;; esac
    [ $rc -ne 0 ] && tail -60 "$LOG" | grep -qE "$NET_ERR" || break
    echo "== retry make $s in ${wait}s after network error" >> "$LOG"; sleep "$wait"
    step "$s" >> "$LOG" 2>&1; rc=$?
  done
  steps_json+="\"$s\":$rc,"
  echo "make $s: $rc"
  [ $rc -eq 0 ] || { ok=false; break; }
done
echo "== end $(date -u +%T)" >> "$LOG"

printf '{"sha":"%s","ok":%s,"mode":"%s","steps":{%s},"at":"%s"}\n' "$SHA" "$ok" "$MODE" "${steps_json%,}" "$(date -u +%FT%TZ)" > "$OUT/$SHA.json"
grep -E "Test Files|Tests  " "$LOG" | tail -2
if $ok; then echo "OK local CI $SHORT ($MODE)"; exit 0; fi
echo "FAIL local CI $SHORT ($MODE, log: $LOG)"; exit 1
