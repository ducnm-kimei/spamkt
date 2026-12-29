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
# Three levels (owner decision 12/11/2026; task level made LIGHT 24/11/2026, same model as workshopman-crm): PR = fast
# tests only; task (COOK_CI_TIER=task, task-gate.sh) = gen-check, lint, migrate (the catalog gate: RLS ENABLE/FORCE and
# grants per role, the structural tenant guard) and the Vitest FILES the task's OWN commits added or changed
# (not their directories; COOK_CI_FILES, from task-gate.sh; else the diff since COOK_CI_SINCE) + the root boundary scans + web-check. No
# test-sql, no isolation/RBAC suites at the task level: they run in make test at the sprint gate (COOK_CI_TIER=sprint,
# sprint-gate.sh) = the heavy suite (make test), build-images, the E2E smoke (make smoke-zalo) and the browser E2E
# (make e2e-zalo, make e2e-khach). Modes: task -> gen-check lint migrate test-task web-check; sprint -> full +
# build-images smoke-zalo e2e-zalo e2e-khach.
# History (10/11/2026, same model as workshopman-crm #878): the full suite on every PR took 10-36 min and up to
# 18 h of machine time a day, so the PR gate runs a fast tier; the full suite now runs once per sprint
# (scripts/workflow-stable/sprint-gate.sh), the task gate runs the light task tier. Modes, from the files changed against origin/dev:
#   docs      only docs/ or *.md (except docs tests parse, in FULL_PATHS) -> no step
#   web-only  only apps/web/, docs/, *.md           -> gen-check, lint, web-test, web-check
#   fast      anything else (the PR gate)           -> gen-check, lint (typecheck), migrate (catalog gate),
#             Vitest on the test directories of the changed modules only (fast_tests below), plus the
#             tenant isolation and RBAC suites when apps/api, apps/zalo-gateway or packages/shared source
#             changed, and web-check
#   full      COOK_CI_TIER=full|sprint (sprint gate) or COOK_CI_FULL=1, a change to FULL_PATHS below (DB, RLS,
#             permissions, crypto, realtime/push, test bootstrap, dependencies, build/harness files), code the fast
#             selection maps to no test, or a head whose full run already went red: the whole list,
#             `make test` included (Vitest, test-sql, test-migrate-gate)
# No gate runs a standalone `next build` (owner decision 09/12/2026, docs/plan/workflow/resource-diet.md): Next builds only
# inside the image build (build-images, sprint tier), and the sprint smoke runs those built images. `make web-build`
# stays for manual use.
# A full result also satisfies a fast request; a fast result never satisfies a full one (cover table in ok_file).
# COOK_CI_PLAN=1 prints the decision (mode, steps) and exits without running anything.
# COOK_CI_PARALLEL=1 (sprint tier only; set by scripts/workflow-stable/sprint-gate-run.sh parallel, owner request
# 02/12/2026, the CPU split of workshopman-crm): the test step runs as two lanes at once, each with its own Compose
# project (database, Redis, object storage) and CPU set (scripts/cpuset-guard.sh pins them):
#   lane 1 = project <PROJECT>-l1, CPUs 0,1,6,7: the API Vitest projects (@spamkt/api, @spamkt/api:serial: the
#            isolation and RBAC suites included) and the log scan of their teed logs;
#   lane 2 = project <PROJECT>, CPUs 2,3,4,8,9: every other Vitest project, test-sql, test-migrate-gate, then web-check,
#            build-images and smoke-zalo while lane 1 is still testing (each keeps its "make <step>: <rc>").
# Both lanes bind-mount the same clone: lane 1 reuses lane 2's node_modules volume and tools image (compose.l1.yaml),
# so it never runs its own `npm ci`, which would empty the clone's nested node_modules under lane 2's tests.
#
# Load (owner decisions 02/11/2026 and 11/11/2026): one CI run at a time per repository (.cook/ci.lock.d), and the
# steps of the sprint and full tiers also hold the machine-wide heavy lock shared with workshopman-crm (the task tier only
# the medium queue, owner decision 11/12/2026)
# (scripts/cook-heavy.sh: one flock on ${COOK_HEAVY_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/cook-heavy}/heavy.lock),
# so the two repositories never run two heavy test suites at once. The Compose project spa-localci-<checkout hash> is reused between runs: its tools
# image stays, every volume (node_modules, database, Redis, object storage, Caddy, Zalo) is removed before and
# after each run. Its Postgres runs with
# fsync, synchronous_commit and full_page_writes off (throwaway data, far less disk IO).
set -uo pipefail
REF=${1:?usage: cook-local-ci.sh <PR number | git ref>}
BASE_BRANCH=dev
# Candidate-branch trial (scripts/workflow-stable/trial-gate.sh only): the comparison branch and an ISOLATED result directory under
# <main>/.cook/trial-ci/. Unset = production, byte for byte: base dev, results in <main>/.cook/local-ci (the shared cache).
# Both or neither: a feature base without the isolated directory would write feature-based evidence into the production cache,
# and an isolated directory without the feature base would record dev-based evidence as a trial result.
if [ -n "${COOK_CI_BASE_BRANCH:-}${COOK_CI_OUT:-}" ] && { [ -z "${COOK_CI_BASE_BRANCH:-}" ] || [ -z "${COOK_CI_OUT:-}" ]; }; then
  echo "FAIL: COOK_CI_BASE_BRANCH and COOK_CI_OUT are set together (trial) or not at all"; exit 2
fi
if [ -n "${COOK_CI_BASE_BRANCH:-}" ]; then
  [[ "$COOK_CI_BASE_BRANCH" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && "$COOK_CI_BASE_BRANCH" != *..* && "$COOK_CI_BASE_BRANCH" != dev \
     && "$COOK_CI_BASE_BRANCH" != main && "$COOK_CI_BASE_BRANCH" != cook2/* ]] || { echo "FAIL: COOK_CI_BASE_BRANCH is not a trial feature branch"; exit 2; }
  BASE_BRANCH=$COOK_CI_BASE_BRANCH
fi
ROOT=$(git rev-parse --show-toplevel) || exit 2
ROOT=$(git -C "$ROOT" worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}') # main checkout
# The resume ledger paths are the caller's: make them absolute before leaving its directory.
for v in COOK_CI_UNITS_FILE COOK_CI_UNITS_OUT; do [ -z "${!v:-}" ] || [[ ${!v} = /* ]] || export "$v=$PWD/${!v}"; done
cd "$ROOT" || exit 2
git fetch -q origin || { echo "FAIL: git fetch"; exit 2; }
if [[ "$REF" =~ ^[0-9]+$ ]]; then
  git fetch -q origin "pull/$REF/head" || { echo "FAIL: cannot fetch PR #$REF"; exit 2; }
  SHA=$(git rev-parse FETCH_HEAD)
else
  SHA=$(git rev-parse --verify "$REF^{commit}") || exit 2
fi
SHORT=${SHA:0:7}
OUT="$ROOT/.cook/local-ci"
if [ -n "${COOK_CI_OUT:-}" ]; then
  case "$COOK_CI_OUT" in "$ROOT"/.cook/trial-ci/*) ;; *) echo "FAIL: COOK_CI_OUT must be a directory below $ROOT/.cook/trial-ci/"; exit 2 ;; esac
  case "$COOK_CI_OUT" in *..*) echo "FAIL: COOK_CI_OUT must not contain '..'"; exit 2 ;; esac
  OUT=$COOK_CI_OUT
fi
mkdir -p "$OUT"
# COOK_CI_LOGTAG (task or sprint id, set by task-gate.sh and sprint-gate.sh): the log is <sha>-<tag>.log, so two gates on the
# same sha (S13-05 and S13-08, 18/12/2026) do not overwrite each other's evidence. Unset = <sha>.log, as before.
case "${COOK_CI_LOGTAG:-}" in *[!0-9A-Za-z._-]*) echo "FAIL: COOK_CI_LOGTAG may only hold letters, digits, . _ -"; exit 2 ;; esac
LOG="$OUT/$SHA${COOK_CI_LOGTAG:+-$COOK_CI_LOGTAG}.log"

# <json> [mode]: ok=true and, with a mode, a run that covered at least that mode. Results written before the
# tiers have no mode (a full run when they list a test step) or mode "reused" (unknown: covers docs only).
ok_file() {
  python3 - "$@" <<'PY' 2>/dev/null
import json, sys
d = json.load(open(sys.argv[1]))
mode = d.get("mode")
if mode not in ("full", "task", "fast", "web-only", "docs"):
    mode = "full" if "test" in (d.get("steps") or {}) else "docs"
cover = {"full": {"full"}, "task": {"full", "task"}, "fast": {"full", "task", "fast"}, "web-only": {"full", "web-only"},
         "docs": {"full", "fast", "web-only", "docs"}}
want = sys.argv[2] if len(sys.argv) > 2 else None
print(mode)
sys.exit(0 if d.get("ok") is True and (want is None or mode in cover.get(want, ())) else 1)
PY
}

MB=$(git merge-base "origin/$BASE_BRANCH" "$SHA" 2>/dev/null || true)
CHANGED=""
[ -n "$MB" ] && CHANGED=$(git diff --name-only "$MB" "$SHA")
# Task level: the files of the task's own commits (COOK_CI_FILES, newline-separated, from task-gate.sh), else the diff
# since the last green task gate, not against the merge base (the gate runs on dev itself).
if [ "${COOK_CI_TIER:-}" = task ] && [ -n "${COOK_CI_FILES:-}" ]; then
  CHANGED=$COOK_CI_FILES
elif [ "${COOK_CI_TIER:-}" = task ] && [ -n "${COOK_CI_SINCE:-}" ] && git cat-file -e "$COOK_CI_SINCE^{commit}" 2>/dev/null; then
  CHANGED=$(git diff --name-only "$COOK_CI_SINCE" "$SHA")
fi
# A change here can break any test, or touches tenant isolation, permissions, the database, crypto, realtime or
# push recipients: run the full suite on the PR itself (cook2 SKILL §6.4: DB, permissions, isolation and identity
# need the whole make test; CLAUDE.md invariants 1-3, 7). Also the docs that tests parse (permissions.md, ...).
FULL_PATHS='^(Makefile|compose[^/]*\.ya?ml|\.env\.example|deploy/|scripts/|\.claude/hooks/|\.github/|package(-lock)?\.json|(apps|packages)/[^/]+/package\.json|apps/api/db/|apps/api/src/db/|apps/api/src/app\.module\.ts$|apps/api/src/platform/(db|tenant|crypto|security|outbox)/|apps/api/src/modules/(platform|rbac|auth|user|realtime|push)/|apps/api/test/(db/|isolation/|support/db-catalog)|packages/shared/src/(crypto/|(permissions|rbac|role-escalation|roles|system-role-templates)\.ts$)|docs/plan/(permissions|erd|crypto-key-lifecycle)\.md$)|(^|/)vitest\.config\.[cm]?ts$|(^|/)tsconfig[^/]*\.json$'
# Source whose bugs can leak another tenant's data or widen access: the isolation and RBAC suites run too.
SENSITIVE='^(apps/api/src/|apps/zalo-gateway/src/|packages/shared/src/)'

MODE=fast
# Here-strings, not pipes: with pipefail, grep -q closing early would SIGPIPE the writer and invert the test.
# FULL_PATHS first: a web workspace's package.json/tsconfig or a parsed doc must not fall into web-only/docs.
if [ "${COOK_CI_TIER:-fast}" = task ]; then
  MODE=task
elif [ -n "${COOK_CI_FULL:-}" ] || [ "${COOK_CI_TIER:-fast}" = full ] || [ "${COOK_CI_TIER:-fast}" = sprint ] || [ -z "$CHANGED" ]; then
  MODE=full
elif grep -qE "$FULL_PATHS" <<< "$CHANGED"; then
  MODE=full
elif ! grep -qvE '^docs/|\.md$' <<< "$CHANGED"; then
  MODE=docs
elif ! grep -qvE '^(apps/web/|docs/)|\.md$' <<< "$CHANGED"; then
  MODE=web-only
fi
# A full run of this very head already went red: a later fast or web-only request runs full again, so a cheaper
# green never replaces (and hides) a known red full result. COOK_CI_FORCE=1 does not lift this.
if [ "$MODE" != full ] && [ "$MODE" != task ] && python3 -c 'import json,sys
d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("ok") is False and d.get("mode")=="full" else 1)' "$OUT/$SHA.json" 2>/dev/null; then
  MODE=full
fi

# Fast tier test selection, by directory like workshopman-crm selects changed Go packages: the API tests boot the
# whole AppModule, so Vitest's module graph (--changed) reaches almost every test file from any module change
# (302 of 353 files for #598). Read from the commit itself (git, before any clone), so COOK_CI_PLAN shows it.
# Cross-module breakage that this misses fails the typecheck in lint, or the full suite at the sprint gate.
# TASK tier (COOK_CI_TIER=task) does NOT use the directory mapping below: it selects only the test files the task's own
# commits added or changed, plus the root boundary scans (test/*.test.ts).
#   changed *.test.ts(x)                       -> that file
#   apps/api/src/modules/<m>/, platform/<p>/   -> apps/api/test/<m>/ when that directory exists, else the
#                                                 top-level apps/api/test/<m>*.test.ts files (push-*, config, ...)
#   apps/api/test/support/<x>.ts               -> every API test that imports it, through other support files too
#   another non-test file under apps/api/test/ -> its directory
#   apps/web/, apps/zalo-gateway/, packages/<p>/ (non-test file) -> that workspace's own tests
#   any source under apps/*/src or packages/*/src -> the root boundary tests (test/*.test.ts: send path, db,
#                                                 logging; static scans, seconds)
#   SENSITIVE source                           -> plus the tenant isolation and RBAC suites
# Code changed but nothing selected (apps/api/src/main.ts, ...): the PR runs full.
fast_tests() {
  local f d n out=" " queue="" seen=" "
  add() { [ -n "$1" ] && case "$out" in *" $1 "*) ;; *) out="$out$1 " ;; esac; }
  has_dir() { [ -n "$(git ls-tree -d --name-only "$SHA" "$1" 2>/dev/null)" ]; }
  map_api() { # $1 = module or platform directory name
    if has_dir "apps/api/test/$1"; then add "apps/api/test/$1/"
    elif git ls-tree --name-only "$SHA" apps/api/test/ | grep -qE "^apps/api/test/$1[^/]*\.test\.ts$"; then add "apps/api/test/$1"
    fi
  }
  # Task level: ONLY the test files the task's own commits added or changed, plus the root boundary scans. Selecting
  # by directory pulled in other tasks' tests that live in the same module directory (S13-05 went red on S13-08's
  # tests in apps/api/test/portal/ and apps/api/test/db/). Same-directory regressions are left to the sprint gate.
  if [ "$MODE" = task ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      case "$f" in *.test.ts|*.test.tsx) git cat-file -e "$SHA:$f" 2>/dev/null && add "$f" ;; esac
    done <<< "$CHANGED"
    for f in $(git ls-tree --name-only "$SHA" test/ 2>/dev/null | grep -E '\.test\.ts$'); do add "$f"; done
    out=${out# }; printf '%s' "${out% }"; return 0
  fi
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.test.ts|*.test.tsx) git cat-file -e "$SHA:$f" 2>/dev/null && add "$f"; continue ;;
    esac
    case "$f" in
      apps/api/src/modules/*/*|apps/api/src/platform/*/*) d=${f#apps/api/src/*/}; map_api "${d%%/*}" ;;
      apps/api/test/support/*.ts) queue="$queue $(basename "$f" .ts)" ;;
      apps/api/test/*/*.ts) add "$(dirname "$f")/" ;;
      apps/web/*|apps/zalo-gateway/*) d=${f#apps/}; add "apps/${d%%/*}/" ;;
      packages/*/*) d=${f#packages/}; add "packages/${d%%/*}/" ;;
    esac
  done <<< "$CHANGED"
  # Support helpers import each other as './x.js' and tests import them as '../support/x.js': follow both.
  while [ -n "${queue// /}" ]; do
    # shellcheck disable=SC2086  # queue is a space-separated list of helper names
    set -- $queue; n=$1; shift; queue="$*"
    case "$seen" in *" $n "*) continue ;; esac
    seen="$seen$n "
    for d in $(git grep -lE "(support/|\./)$n\.js'" "$SHA" -- 'apps/api/test/*.ts' 2>/dev/null); do
      d=${d#"$SHA":}
      case "$d" in
        *.test.ts) add "$d" ;;
        apps/api/test/support/*) queue="$queue $(basename "$d" .ts)" ;;
        *) add "$(dirname "$d")/" ;;
      esac
    done
  done
  # Nothing specific to the change (apps/api/src/main.ts, platform/http, ...): print nothing, the PR runs full.
  [ -n "${out// /}" ] || return 0
  if grep -qE '^(apps|packages)/[^/]+/src/' <<< "$CHANGED"; then
    for f in $(git ls-tree --name-only "$SHA" test/ 2>/dev/null | grep -E '\.test\.ts$'); do add "$f"; done
  fi
  # PR level only: the isolation and RBAC suites ride along with sensitive source (the task tier returned above).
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
if [ "$MODE" = task ]; then
  FAST_TESTS=$(fast_tests)
elif [ "$MODE" = fast ]; then
  FAST_TESTS=$(fast_tests)
  [ -n "$FAST_TESTS" ] || MODE=full
fi

case "$MODE" in
  docs) STEPS="" ;;
  web-only) STEPS="gen-check lint web-test web-check" ;;
  fast) STEPS="gen-check lint migrate test-fast web-check" ;;
  task) STEPS="gen-check lint migrate test-task web-check" ;;
  full) STEPS="gen-check lint migrate test web-check"
    # Sprint tier only (owner decision 10/12/2026: images and E2E run at the sprint gate and nowhere else): the production
    # images, the HTTP smoke on them, then the two browser E2E suites on the dev stack (on runtime images PR #1580 saw
    # the Playwright run flaky).
    [ "${COOK_CI_TIER:-}" = sprint ] && STEPS="$STEPS build-images smoke-zalo e2e-zalo e2e-khach"
    # Sprint tier, one test lane (the default since 09/12/2026): `test` becomes COOK_CI_SHARDS (default 3) Vitest shards plus the
    # tail (test-sql, test-migrate-gate), run in order and stop at the first red, so a re-run resumes at the red shard (UNITS below).
    # COOK_CI_SHARDS=0|1 or the two-lane mode (COOK_CI_PARALLEL) keeps the single `test` step. Shards share ONE database and run one
    # after the other: the serial projects need the database to themselves.
    SHARDS=${COOK_CI_SHARDS:-3}
    if [ "${COOK_CI_TIER:-}" = sprint ] && [ -z "${COOK_CI_PARALLEL:-}" ] && [[ "$SHARDS" =~ ^[0-9]+$ ]] && [ "$SHARDS" -ge 2 ]; then
      SHARD_STEPS=""; for ((i = 1; i <= SHARDS; i++)); do SHARD_STEPS="$SHARD_STEPS test-shard-$i"; done
      STEPS=${STEPS/ test / $SHARD_STEPS test-tail }
    fi ;;
esac
if [ -n "${COOK_CI_PLAN:-}" ]; then
  echo "mode=$MODE sha=$SHORT steps=${STEPS:-none}${FAST_TESTS:+ tests=$FAST_TESTS}"; exit 0
fi

# Same content already green: this commit, or another with the identical tree (stack tip merged into its parent,
# a merge commit, a re-push), with a mode that covers this one. COOK_CI_FORCE=1 runs anyway.
reuse() {
  [ -z "${COOK_CI_FORCE:-}" ] || return 1
  # The task tier selects its tests from the task's own files (COOK_CI_FILES): a green result of another task on the same
  # head (or tree) says nothing about this one. Always run it.
  [ "$MODE" != task ] || return 1
  ok_file "$OUT/$SHA.json" "$MODE" >/dev/null && { echo "OK local CI $SHORT (already green)"; return 0; }
  local tree s f m
  tree=$(git rev-parse --verify -q "$SHA^{tree}") || return 1
  # while-read, not for-in-$(ls): the main checkout path has a space ("/Volumes/World War/...").
  while IFS= read -r f; do
    s=$(basename "$f" .json)
    [ "$s" != "$SHA" ] || continue
    [ "$(git rev-parse --verify -q "$s^{tree}" 2>/dev/null)" = "$tree" ] || continue
    m=$(ok_file "$f" "$MODE") || continue
    printf '{"sha":"%s","ok":true,"mode":"%s","reused_from":"%s","at":"%s"}\n' "$SHA" "$m" "$s" "$(date -u +%FT%TZ)" > "$OUT/$SHA.json"
    echo "OK local CI $SHORT (reused: same content passed at ${s:0:7}, $m)"; return 0
  done < <(ls -t "$OUT"/*.json 2>/dev/null | head -300)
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

# One project per main checkout (the lock is per checkout): two clones of the repository on one Docker daemon never
# share containers or volumes. COOK_CI_NOLOCK=1 runs get a project and clone of their own commit, as before.
PROJECT=spa-localci-$(python3 -c 'import hashlib,sys;print(hashlib.sha1(sys.argv[1].encode()).hexdigest()[:6])' "$ROOT")
WT="$OUT/wt"
if [ -n "${COOK_CI_NOLOCK:-}" ]; then PROJECT="$PROJECT-$SHORT"; WT="$OUT/wt-$SHORT"; fi
OVERRIDE="$OUT/compose.ci.yaml"
# node_modules too: the workspaces' nested node_modules (apps/web/node_modules, ...) live in the clone, which is
# recreated, while the volume's install stamp would claim a complete install (seen: openapi-typescript missing).
DATA_VOLUMES="node_modules pgdata redisdata miniodata caddydata zalodata"
reset_stack() {
  local p v
  # Lane 1 of the parallel sprint test step first (COOK_CI_PARALLEL=1; nothing there otherwise): its containers mount
  # the main project's node_modules volume, which must be free before the main project's volumes go.
  for p in "$PROJECT-l1" "$PROJECT"; do
    [ -d "$WT" ] && (cd "$WT" && COMPOSE_PROJECT_NAME=$p docker compose -p "$p" --profile tools down --remove-orphans >/dev/null 2>&1)
    # A run killed before its trap (or whose clone is gone) leaves containers that would pin the volumes.
    docker ps -aq --filter "label=com.docker.compose.project=$p" | xargs -r docker rm -f >/dev/null 2>&1
    for v in $DATA_VOLUMES; do docker volume rm -f "${p}_$v" >/dev/null 2>&1; done
  done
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
    docker run --rm -v "$OUT":/out -e "W=/out/$(basename "$WT")" alpine:3 sh -c 'find "$W" -depth -mindepth 1 -delete; rmdir "$W"' >/dev/null 2>&1
    [ -e "$WT" ] || return 0
    sleep 5
  done
  echo "FAIL: cannot remove $WT"; return 1
}
# build-images and smoke-zalo (compose.e2e-runtime.yaml) tag runtime images per project, smoke-zalo --e2e also the
# dev-image worker-src (sprint tier): drop them, the tools image stays.
drop_runtime_images() { local i; for i in api web customer-web zalo-gateway; do docker rmi -f "$PROJECT-$i:runtime" >/dev/null 2>&1; done
  docker rmi -f "$PROJECT-worker-src" >/dev/null 2>&1; return 0; }
# CPU split of the sprint gate (scripts/cpuset-guard.sh, owner decision 02/12/2026): started below once this run holds
# the CI lock, stopped here on any exit, then every container it pinned (the cook2 lanes) gets every CPU back.
CPUSET_PID=""; CPUSET_SH="$OUT/cpuset-guard.sh"
cpuset_stop() {
  [ -n "$CPUSET_PID" ] || return 0
  kill -TERM -- "-$CPUSET_PID" 2>/dev/null || kill -TERM "$CPUSET_PID" 2>/dev/null
  wait "$CPUSET_PID" 2>/dev/null; CPUSET_PID=""
  bash "$CPUSET_SH" free >> "$OUT/cpuset.log" 2>&1
  echo "== cpuset: sprint gate over, CPUs freed" >> "$OUT/cpuset.log"
  return 0
}
cleanup() { cpuset_stop; reset_stack; drop_runtime_images; remove_clone; [ -n "${PRE:-}" ] && rm -rf "$PRE"; release_lock; }
trap cleanup EXIT
reset_stack; remove_clone || exit 2
# A local clone hardlinks the whole object store, so a fetched PR head and the merge base are there without a ref.
# Containers read bind-mounted files of the clone as other users (postgres init dir): a caller with umask 077 made them
# unreadable and postgres stayed unhealthy (S35 sprint gate, 29/12/2026).
umask 022
git clone -q --no-checkout "$ROOT" "$WT" && git -C "$WT" checkout -q --detach "$SHA" || { echo "FAIL: clone"; exit 2; }
cd "$WT" || exit 2
free_ports() { python3 -c 'import socket
ss=[socket.socket() for _ in range(10)]
[s.bind(("127.0.0.1",0)) for s in ss]
print(" ".join(str(s.getsockname()[1]) for s in ss))'; }
# Q1-Q5: lane 1 of the parallel sprint test step (its own project publishes its own ports).
read -r P1 P2 P3 P4 P5 Q1 Q2 Q3 Q4 Q5 < <(free_ports)
cp .env.example .env
# Outside the clone: gen-check fails on any untracked file the clone gains. The commit's own postgres command plus
# the no-durability flags (a flag the PR adds to compose.yaml stays in force).
pg_cmd=$(docker compose -p "$PROJECT" -f compose.yaml config --format json 2>/dev/null | python3 -c 'import json,sys
c=json.load(sys.stdin)["services"]["postgres"].get("command") or ["postgres"]
c=c if isinstance(c,list) else c.split()
print(json.dumps(c+["-c","fsync=off","-c","synchronous_commit=off","-c","full_page_writes=off"]))') \
  || { echo "FAIL: cannot read the postgres command from compose.yaml"; exit 2; }
printf '# Written by scripts/cook-local-ci.sh for the throwaway CI database only: no durability needed, far less disk IO.\nservices:\n  postgres:\n    command: %s\n' "$pg_cmd" > "$OVERRIDE"
sed -i.bak -e "s/^POSTGRES_HOST_PORT=.*/POSTGRES_HOST_PORT=$P1/" -e "s/^REDIS_HOST_PORT=.*/REDIS_HOST_PORT=$P2/" \
  -e "s/^S3_HOST_PORT=.*/S3_HOST_PORT=$P3/" -e "s/^HTTP_HOST_PORT=.*/HTTP_HOST_PORT=$P4/" \
  -e "s/^ZALO_HOST_PORT=.*/ZALO_HOST_PORT=$P5/" -e '/^COMPOSE_FILE=/d' -e '/^COMPOSE_PROJECT_NAME=/d' .env && rm -f .env.bak
printf '\nCOMPOSE_PROJECT_NAME=%s\nCOMPOSE_FILE=compose.yaml:%s\n' "$PROJECT" "$OVERRIDE" >> .env
export COMPOSE_PROJECT_NAME=$PROJECT
export COMPOSE_FILE="compose.yaml:$OVERRIDE"
# CPU caps of compose.yaml (resource-diet.md) also for the direct `docker compose run tools` below and a run started by
# hand: min(6|3, engine CPUs), unless the caller set them (the Makefile exports the same values).
engine_cpus=$(docker info --format '{{.NCPU}}' 2>/dev/null | head -n1); [[ "$engine_cpus" =~ ^[0-9]+$ ]] || engine_cpus=0
cap_cpus() { if [ "$engine_cpus" -gt 0 ]; then [ "$engine_cpus" -lt "$1" ] && echo "$engine_cpus" || echo "$1"; else echo 0; fi; }
export TOOLS_CPUS=${TOOLS_CPUS:-$(cap_cpus 6)} WEB_CPUS=${WEB_CPUS:-$(cap_cpus 3)}

# Machine-wide heavy lock shared with workshopman-crm (scripts/cook-heavy.sh, owner decision 11/11/2026): one
# heavy test suite at a time on this server, across both repositories. The helper comes from origin/dev like the
# gates (this script runs from a temporary copy); before it lands there, the commit under test supplies it.
HEAVY_SH="$OUT/cook-heavy.sh"
if git -C "$ROOT" show "origin/$BASE_BRANCH:scripts/cook-heavy.sh" > "$HEAVY_SH" 2>/dev/null || cp scripts/cook-heavy.sh "$HEAVY_SH" 2>/dev/null; then
  # shellcheck source=cook-heavy.sh
  . "$HEAVY_SH"
else
  echo "== cook-heavy.sh not found: heavy steps run without the machine-wide lock"
  cook_heavy() { shift; "$@"; }
fi
# Sprint tier only: pin the gate's containers (and the cook2 lanes meanwhile) to their CPU sets for this run. The helper
# comes from origin/dev like cook-heavy.sh, else from the commit under test. setsid: its own process group, so
# cpuset_stop ends its `docker events` pipeline too.
if [ "${COOK_CI_TIER:-}" = sprint ]; then
  if git -C "$ROOT" show "origin/$BASE_BRANCH:scripts/cpuset-guard.sh" > "$CPUSET_SH" 2>/dev/null || cp scripts/cpuset-guard.sh "$CPUSET_SH" 2>/dev/null; then
    echo "== cpuset: sprint gate $SHORT starts, CPUs split $(date '+%F %T')" >> "$OUT/cpuset.log"
    cpuset_mode=normal; [ -n "${COOK_CI_PARALLEL:-}" ] && cpuset_mode=parallel
    # $$: watch ends itself (and frees) if this run dies without its cleanup (SIGKILL).
    if command -v setsid >/dev/null 2>&1; then setsid bash "$CPUSET_SH" watch "$cpuset_mode" $$ >> "$OUT/cpuset.log" 2>&1 &
    else bash "$CPUSET_SH" watch "$cpuset_mode" $$ >> "$OUT/cpuset.log" 2>&1 & fi
    CPUSET_PID=$!
  else
    echo "== cpuset-guard.sh not found: the sprint gate runs without the CPU split"
  fi
fi
if [[ "$REF" =~ ^[0-9]+$ ]]; then HEAVY_LABEL=${COOK_HEAVY_LABEL:-PR#$REF}; else HEAVY_LABEL=${COOK_HEAVY_LABEL:-ci-$SHORT}; fi
# Only the sprint and full tiers take the machine-wide lock (owner decision 11/12/2026: the task gate runs no heavy suite,
# only the Vitest of the task's own modules, so it never waits behind a sprint gate or workshopman-crm's suites). The task
# tier's test step goes through the medium queue instead (two machine-wide slots, waits while load1 is high), and a red
# whose every failure is a timeout stays an infra failure (task-gate.sh exit 2, run again). History: 19/11/2026 the task
# gate went under the lock after 5 s Vitest timeouts on S4-12; 11/12/2026 it waited 10+ min behind wcrm and was killed.
heavy() { case "${COOK_CI_TIER:-}" in sprint|full) cook_heavy "$HEAVY_LABEL" "$@" ;; task) medium "$@" ;; *) "$@" ;; esac; }
# Machine-wide "medium" queue shared with workshopman-crm (scripts/cook-medium.sh, owner decision 09/12/2026,
# docs/plan/workflow/resource-diet.md): the lighter steps (gen-check, lint, migrate, web-check, web-test) of every tier
# share two slots and wait while load1 is high. From origin/dev like cook-heavy.sh, else the commit under test, else direct.
MEDIUM_SH="$OUT/cook-medium.sh"
if git -C "$ROOT" show "origin/$BASE_BRANCH:scripts/cook-medium.sh" > "$MEDIUM_SH" 2>/dev/null || cp scripts/cook-medium.sh "$MEDIUM_SH" 2>/dev/null; then
  # shellcheck source=cook-medium.sh
  . "$MEDIUM_SH"
  # Inside the heavy lock (lane 2 of the two-lane sprint test step) a step never queues: it would hold the lock while it waits.
  medium() { if [ -n "${COOK_HEAVY_HELD:-}" ]; then "$@"; else COOK_HEAVY_WHO=${COOK_HEAVY_WHO:-$HEAVY_LABEL} cook_medium "$@"; fi; }
else
  medium() { "$@"; }
fi
# Fast tier tests: the selection of fast_tests above, on the same migrated test database as make test.
test_fast() {
  # An empty filter list would make Vitest run EVERY test: a light task tier with nothing selected runs none.
  [ -n "${FAST_TESTS// /}" ] || { echo "no test selected for $MODE: vitest skipped"; return 0; }
  make test-db || return 1
  echo "vitest run $FAST_TESTS"
  # shellcheck disable=SC2086  # one path filter per word on purpose
  docker compose run --rm --build tools npx vitest run --passWithNoTests $FAST_TESTS
}
# One Vitest shard n/SHARDS of every project on the migrated test database, then the log scan of the lines its tests teed
# (skipped when this shard teed nothing: a shard may hold no API test; make test's own scan still guards the whole suite
# through the shards that did tee).
test_shard() {
  local n=$1
  make test-db || return 1
  docker compose run --rm --build tools sh -c "rm -rf .test-tmp/test-logs-$n && TEST_LOG_DIR=/repo/.test-tmp/test-logs-$n npx vitest run --shard=$n/$SHARDS && { [ -z \"\$(ls -A .test-tmp/test-logs-$n 2>/dev/null)\" ] || node apps/api/test/support/log-scan.mjs .test-tmp/test-logs-$n; }"
}
test_tail() { make test-sql && make test-migrate-gate; }
# make -f Makefile -f <extra>: the web-test rule is supplied from outside the clone, so a PR branch
# that predates the Makefile target still runs it (the later rule wins; same recipe once merged).
WEBTEST_MK="$OUT/web-test.mk"
printf 'web-test:\n\t$(TOOLS_NODEPS) npm test -w apps/web\n' > "$WEBTEST_MK"
# Parallel sprint test step (COOK_CI_PARALLEL=1, see the header). A later step lane 2 already ran leaves PRE/rc.<step> and
# PRE/<step>.log; the step loop below reports their result instead of running them again. Per run ($$): a
# COOK_CI_NOLOCK run beside this one never removes it.
PRE="$OUT/par-$$"; rm -rf "$PRE"
PAR_STEPS="web-check build-images smoke-zalo"
L1_OVERRIDE="$OUT/compose.l1.yaml"
lane1() { # own project, database, Redis, object storage and ports; lane 2's tools image and node_modules volume
  printf '# Written by scripts/cook-local-ci.sh: lane 1 of the parallel sprint test step reuses the main CI project'"'"'s\n# tools image and installed node_modules (one npm ci for the shared clone).\nservices:\n  tools:\n    image: %s-tools\n  migrate:\n    image: %s-tools\nvolumes:\n  node_modules:\n    name: %s_node_modules\n    external: true\n' \
    "$PROJECT" "$PROJECT" "$PROJECT" > "$L1_OVERRIDE"
  export COMPOSE_PROJECT_NAME="$PROJECT-l1" COMPOSE_FILE="$COMPOSE_FILE:$L1_OVERRIDE" TOOLS_BUILD=
  export POSTGRES_HOST_PORT=$Q1 REDIS_HOST_PORT=$Q2 S3_HOST_PORT=$Q3 HTTP_HOST_PORT=$Q4 ZALO_HOST_PORT=$Q5
  make test-db || return 1
  # Logs outside .test-tmp: lane 2's test-sql removes the whole .test-tmp while lane 1 is still writing.
  docker compose run --rm tools sh -c 'rm -rf .test-logs-l1 && TEST_LOG_DIR=/repo/.test-logs-l1 npx vitest run --project @spamkt/api --project @spamkt/api:serial && node apps/api/test/support/log-scan.mjs .test-logs-l1'
}
lane2() { # the main project: every other Vitest project, test-sql, test-migrate-gate, then the later sprint steps
  local s rc
  make test-db || return 1
  docker compose run --rm --build tools npx vitest run --project '!@spamkt/api' --project '!@spamkt/api:serial' || return 1
  make test-sql || return 1
  make test-migrate-gate || return 1
  echo "== lane 2 tests green: running the later steps beside lane 1"
  for s in $PAR_STEPS; do
    case " $STEPS " in *" $s "*) ;; *) continue ;; esac
    step_once "$s" > "$PRE/$s.log" 2>&1; rc=$?; echo "$rc" > "$PRE/rc.$s"
    echo "== lane 2: make $s: $rc"
    [ "$rc" -eq 0 ] || break
  done
  return 0
}
test_par() {
  mkdir -p "$PRE"
  local p1 p2 rc1 rc2 n rc what
  ( lane1 ) > "$PRE/lane1.log" 2>&1 & p1=$!
  ( lane2 ) > "$PRE/lane2.log" 2>&1 & p2=$!
  wait "$p1"; rc1=$?; wait "$p2"; rc2=$?
  for n in 1 2; do
    if [ "$n" = 1 ]; then rc=$rc1; what="API Vitest, project $PROJECT-l1"; else rc=$rc2; what="other Vitest, test-sql, test-migrate-gate, project $PROJECT"; fi
    echo "=== test lane $n ($what) exit $rc ==="
    cat "$PRE/lane$n.log"
    # sprint-gate.sh reads a red test step without a Vitest summary as infrastructure. The other lane's summary is in
    # the same log, so a lane that stopped before its own summary says so (sprint-gate.sh looks for this line).
    if [ "$rc" -ne 0 ] && ! grep -q 'Test Files ' "$PRE/lane$n.log"; then echo "== test lane $n stopped before Vitest finished"; fi
  done
  [ "$rc1" -eq 0 ] && [ "$rc2" -eq 0 ]
}
step() {
  case "$1" in
    test) if [ -n "${COOK_CI_PARALLEL:-}" ] && [ "${COOK_CI_TIER:-}" = sprint ]; then heavy test_par
          else heavy make -f Makefile -f "$WEBTEST_MK" test; fi ;;
    *) step_once "$1" ;;
  esac
}
step_once() {
  case "$1" in
    test) heavy make -f Makefile -f "$WEBTEST_MK" test ;;
    test-fast|test-task) heavy test_fast ;;
    test-shard-*) heavy test_shard "${1#test-shard-}" ;;
    test-tail) heavy test_tail ;;
    test-sql|build-images) heavy make "$1" ;;
    # The sprint smoke runs on the runtime images build-images just tagged (no `next dev`, owner decision 09/12/2026).
    smoke-zalo) SMOKE_STACK=runtime heavy make smoke-zalo ;;
    # Browser E2E (sprint tier): Zalo inbox flow and the public customer app, each on the dev stack it starts itself.
    e2e-zalo) SMOKE_STACK=dev heavy make e2e-zalo ;;
    e2e-khach) heavy make e2e-khach ;;
    web-build) heavy make -f Makefile -f "$WEBTEST_MK" web-build ;;
    *) medium make -f Makefile -f "$WEBTEST_MK" "$1" ;;
  esac
}
NET_ERR='ECONNRESET|ETIMEDOUT|EIDLETIMEOUT|EAI_AGAIN|network aborted|TLS handshake timeout|i/o timeout|failed to do request|dependency install failed'
# Resume ledger (sprint tier; written/read by sprint-gate.sh): COOK_CI_UNITS_FILE holds "<step> <sha>" lines of heavy steps that were
# green on an earlier head and stay valid (sprint-gate.sh decides); they are not run again and keep their original sha.
# COOK_CI_UNITS_OUT receives the steps that are green after this run. gen-check, lint, migrate and web-check always run on this head.
CARRYABLE=' test-shard-1 test-shard-2 test-shard-3 test-shard-4 test-shard-5 test-shard-6 test-tail build-images smoke-zalo e2e-zalo e2e-khach '
CARRY=""   # "<step>=<sha>" words (no associative array: macOS ships bash 3.2)
if [ -n "${COOK_CI_UNITS_FILE:-}" ] && [ -r "$COOK_CI_UNITS_FILE" ]; then
  while read -r u usha; do [[ "$CARRYABLE" == *" $u "* && "$usha" =~ ^[0-9a-f]{40}$ ]] && CARRY="$CARRY $u=$usha"; done < "$COOK_CI_UNITS_FILE"
fi
carried_sha() { local w; for w in $CARRY; do [ "${w%%=*}" = "$1" ] && { echo "${w#*=}"; return 0; }; done; return 1; }
units_record() { # $1 step, $2 sha it is green on
  [ -n "${COOK_CI_UNITS_OUT:-}" ] || return 0
  [[ "$CARRYABLE" == *" $1 "* ]] || return 0
  { grep -v "^$1 " "$COOK_CI_UNITS_OUT" 2>/dev/null; echo "$1 $2"; } > "$COOK_CI_UNITS_OUT.tmp" && mv "$COOK_CI_UNITS_OUT.tmp" "$COOK_CI_UNITS_OUT"
}
[ -z "${COOK_CI_UNITS_OUT:-}" ] || : > "$COOK_CI_UNITS_OUT"
steps_json=""
ok=true
: > "$LOG"
echo "== mode $MODE ($SHORT): $STEPS" >> "$LOG"
for s in $STEPS; do
  echo "== make $s ($SHORT, $MODE) $(date -u +%T)" >> "$LOG"
  # Already run in lane 2 of the parallel test step: its result stands, like a run here (the network retry below
  # still applies to it).
  if csha=$(carried_sha "$s"); then
    echo "== carried green from ${csha:0:7} (not run again)" >> "$LOG"; rc=0
    units_record "$s" "$csha"; echo "carried $s from ${csha:0:7}"
    steps_json+="\"$s\":0,"; echo "make $s: 0"; continue
  elif [ -f "$PRE/rc.$s" ]; then
    echo "== (ran in test lane 2, beside lane 1)" >> "$LOG"; cat "$PRE/$s.log" >> "$LOG"; rc=$(cat "$PRE/rc.$s")
  else
    step "$s" >> "$LOG" 2>&1; rc=$?
  fi
  # A network blip while npm/docker downloads is not a code failure: retry that step (twice, after a pause).
  # Test steps are never retried: a red test is a result, not a blip.
  for wait in 30 120; do
    case "$s" in test|test-fast|test-task|test-sql|test-shard-*|test-tail|smoke-zalo|e2e-zalo|e2e-khach|web-test) break ;; esac
    [ $rc -ne 0 ] && tail -60 "$LOG" | grep -qE "$NET_ERR" || break
    echo "== retry make $s in ${wait}s after network error" >> "$LOG"; sleep "$wait"
    step "$s" >> "$LOG" 2>&1; rc=$?
  done
  steps_json+="\"$s\":$rc,"
  echo "make $s: $rc"
  [ $rc -ne 0 ] || units_record "$s" "$SHA"
  [ $rc -eq 0 ] || { ok=false; break; }
done
echo "== end $(date -u +%T)" >> "$LOG"

printf '{"sha":"%s","ok":%s,"mode":"%s","steps":{%s},"at":"%s"}\n' "$SHA" "$ok" "$MODE" "${steps_json%,}" "$(date -u +%FT%TZ)" > "$OUT/$SHA.json"
grep -E "Test Files|Tests  " "$LOG" | tail -2
if $ok; then echo "OK local CI $SHORT ($MODE)"; exit 0; fi
echo "FAIL local CI $SHORT ($MODE, log: $LOG)"; exit 1
