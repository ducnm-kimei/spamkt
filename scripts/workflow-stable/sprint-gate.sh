#!/usr/bin/env bash
# Sprint gate: the HEAVY level (owner decision 12/11/2026). Once per sprint, after its last task's task gate was green,
# on the current head of origin/$COOK2_BASE: gen-check, lint, migrate, the whole `make test` (Vitest, test-sql,
# test-migrate-gate), web-check, build-images (production images: the only `next build`, owner decision 09/12/2026),
# the end-to-end smoke (`make smoke-zalo`: the stack on those built images, no `next dev`, over real HTTP with the fake
# zca SDK) and the browser E2E (`make e2e-zalo`, `make e2e-khach`, on the dev stack).
# Levels (owner decision 10/12/2026): PR = review + merge, no Docker check; task = task-gate.sh (light: gen-check, lint,
# migrate + catalog gate, the task's Vitest, web-check), then the task is closed; sprint = this script, the only level
# that builds images and runs the full suite and the E2E. Exit codes and infra rules are the same as task-gate.sh.
#   scripts/workflow-stable/sprint-gate.sh <sprint>   # e.g. S3
# Green: removes the red mark, records .cook2/<sprint>/sprint-gate.json, exit 0.
# Red:   (CI exit 1 = a real failure) writes <main checkout>/.cook/sprint-red-<sprint>, first line = the failing sha, exit 1.
#        NO dev freeze (owner decision 07/12/2026, replaces the one of 12/11/2026): merges into dev go on through
#        the normal PR gate, so the fix merges like any PR (no full CI per PR); then run this gate again. The sprint
#        stays open (not closed, no task of the next sprint starts) until a green run whose head contains the failing
#        sha clears the mark (a flaky red cleared by a green re-run on the same head included).
# Infra (CI exit other than 0/1, or a red test step whose Vitest never printed its summary: Docker, memory,
#        timeout, a killed run): the gate did not run; no red mark, exit 2, run it again.
# Exit 3: green, but the red mark stays because this head does not contain the failing sha. The sprint must not be
#        closed and no task of the next sprint may start.
# Exit 75: the sprint gate of the same sprint is already running (this machine): nothing was run; wait for that pid.
# Resume (owner decision 18/12/2026): the heavy steps (the Vitest shards test-shard-1..3 and test-tail, build-images, smoke-zalo,
#        e2e-zalo, e2e-khach) that were green stay green: the next run, on a newer head, runs only the steps that were red or not
#        reached (it stops at the first red, so it resumes at that shard). gen-check, lint, migrate and web-check always rerun on the
#        new head. Ledger: <main checkout>/.cook/sprint-gate-units-<sprint> ("<step> <sha>"); a carried step is dropped when the
#        fix since its sha touched shared ground (GLOBAL_PATHS below) or the sha is not an ancestor. The sprint is green when every
#        step is green; sprint-gate.json lists what was carried and from which sha. COOK2_GATE_FRESH=1 ignores the ledger.
# cook-local-ci.sh comes from origin/$COOK2_BASE, never from this checkout. One run at a time (the CI lock); its test
# steps hold the machine-wide heavy lock shared with workshopman-crm (scripts/cook-heavy.sh; sprint gate only, 16/11/2026), labelled <task>.
set -uo pipefail
# The gate never runs Compose itself (local CI uses its own project spa-localci), so the owner may run it from
# the main checkout too.
export COOK2_ALLOW_MAIN_STACK=1
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
T=${1:?usage: sprint-gate.sh <sprint>}
[[ "$T" =~ ^S[0-9]+$ ]] || { echo "sprint-gate: sprint must look like S3, got '$T'" >&2; exit 2; }
W=.cook2/$T
mkdir -p "$W"
main=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
# One red mark and one "last green" per SPRINT (23/12/2026, parallel sprints): a red or green of sprint A must not close, block
# or clear sprint B. The pre-23/12 single files are adopted by the sprint their message names.
red="$main/.cook/sprint-red-$T"
[ -f "$main/.cook/sprint-red" ] && [ ! -f "$red" ] && sed -n 2p "$main/.cook/sprint-red" | grep -q "^sprint $T:" && mv "$main/.cook/sprint-red" "$red"
# The old dev freeze file (before 07/12/2026) becomes the red mark; it no longer blocks merges.
[ -f "$main/.cook/ci-freeze" ] && [ ! -f "$red" ] && [ ! -f "$main/.cook/sprint-red" ] && mv "$main/.cook/ci-freeze" "$red"
# ONE RUN PER SPRINT GATE AT A TIME, machine-wide (owner rule 11/12/2026; S15-03 ran two task gates on the same sha at once,
# 12:53 and 13:19, both writing one output file): a second call exits 75 at once, before any work; the caller waits for the
# running one (pid printed) and reads its result.
cook2_single "sprint-gate-$T" "sprint gate $T, log $(pwd)/$W/sprint-gate.log" "$main/.cook2/gate-locks"
git fetch -q origin "$COOK2_BASE" || { echo "sprint-gate: git fetch failed"; exit 2; }
sha=$(git rev-parse "origin/$COOK2_BASE")
GATES=$(mktemp -d); COOK2_EXIT_FILES+=("$GATES"); trap cook2_on_exit EXIT
git show "origin/$COOK2_BASE:scripts/cook-local-ci.sh" > "$GATES/cook-local-ci.sh" || { echo "sprint-gate: cannot read cook-local-ci.sh"; exit 2; }
# Docs and process only (owner decision 10/11/2026): when dev changed nothing but docs, *.md and the harness
# (.claude/, .github/, the cook/merge scripts) since the last green sprint gate, and the sprint is not red, there is no
# code to test: record it and skip the run. Without a recorded green gate (first run) the suite runs.
PROCESS_ONLY='^(docs/|\.claude/|\.github/|scripts/(cook[^/]*|workflow-stable/.*|merge-pr\.sh|release-digest\.sh)$)|\.md$'
last=$(cat "$main/.cook/sprint-gate-green-$T" 2>/dev/null)
if [ ! -f "$red" ] && [ -n "$last" ] && git merge-base --is-ancestor "$last" "$sha" 2>/dev/null; then
  changed=$(git diff --name-only "$last" "$sha")
  if ! grep -qvE "$PROCESS_ONLY" <<< "$changed"; then
    printf '{"task":"%s","sha":"%s","ok":true,"skipped":"docs/process only since %s","at":"%s"}\n' "$T" "$sha" "$last" "$(date -u +%FT%TZ)" > "$W/sprint-gate.json"
    echo "OK sprint gate $T ${sha:0:7} (docs/process only since the last green gate ${last:0:7}: no CI)"; exit 0
  fi
fi
# Shared ground: a fix touching it can break a step that was green, so a carried step is not trusted across it.
GLOBAL_PATHS='^(Makefile|compose[^/]*\.ya?ml|\.env\.example|deploy/|package(-lock)?\.json|(apps|packages)/[^/]+/package\.json|apps/api/db/|packages/shared/|([^/]+/[^/]+/)?vitest\.config\.(ts|mts|mjs)|apps/web/test/setup\.ts|([^/]+/[^/]+/)?tsconfig[^/]*\.json|scripts/cook-local-ci\.sh|apps/api/test/(support|setup)/)'
units="$main/.cook/sprint-gate-units-$T"; units_out="$PWD/$W/sprint-gate-units.out"; units_carry="$PWD/$W/sprint-gate-units.carry"
# A gate killed mid-run (cook2-stop, a timeout) never copied its greens to the ledger: take them over first.
[ ! -s "$units_out" ] || { mkdir -p "$main/.cook"; cp "$units_out" "$units"; }
: > "$units_carry"; rm -f "$units_out"
# A fresh run judges every step again: an older ledger must not outlive a red step of this run.
[ -z "${COOK2_GATE_FRESH:-}" ] || rm -f "$units"
if [ -s "$units" ] && [ -z "${COOK2_GATE_FRESH:-}" ]; then
  while read -r u usha; do
    [ -n "$u" ] || continue
    git merge-base --is-ancestor "$usha" "$sha" 2>/dev/null || { echo "sprint gate $T: $u (green on ${usha:0:7}) is not on this head: runs again"; continue; }
    # Here-strings, not pipes: under pipefail grep -q closing early SIGPIPEs git and would turn a match into "no match".
    changed=$(git diff --name-only "$usha" "$sha") && moved=$(git diff --no-renames --diff-filter=AD --name-only "$usha" "$sha") \
      || { echo "sprint gate $T: $u (green on ${usha:0:7}): cannot diff, runs again"; continue; }
    if grep -qE "$GLOBAL_PATHS" <<< "$changed"; then
      echo "sprint gate $T: $u (green on ${usha:0:7}): shared files changed since, runs again"; continue
    fi
    # Vitest cuts the sorted file list into equal shards: an added, removed or renamed test file moves the boundaries, and
    # a carried shard would leave some files never run.
    if { [[ "$u" == test-shard-* ]] && grep -qE '\.(test|spec)\.[cm]?[jt]sx?$' <<< "$moved"; } \
       || { [ "$u" = test-tail ] && grep -qE '\.test\.sql$' <<< "$moved"; }; then
      echo "sprint gate $T: $u (green on ${usha:0:7}): test files added or removed since, runs again"; continue
    fi
    echo "$u $usha" >> "$units_carry"
  done < "$units"
  [ ! -s "$units_carry" ] || echo "sprint gate $T: resuming, not run again: $(awk '{printf "%s(%s) ", $1, substr($2,1,7)}' "$units_carry")"
fi
echo "sprint gate $T: heavy CI (make test, build-images, E2E smoke, browser E2E) on $COOK2_BASE ${sha:0:7}…"
COOK_CI_UNITS_FILE="$units_carry" COOK_CI_UNITS_OUT="$units_out" COOK_HEAVY_LABEL="$T" COOK_CI_LOGTAG="$T" COOK_CI_FORCE=1 COOK_CI_TIER=sprint bash "$GATES/cook-local-ci.sh" "$sha" > "$W/sprint-gate.log" 2>&1; rc=$?
# Keep what is green so far (also after an infra failure): the next run resumes there. Green overall: the ledger is removed below.
if [ $rc -ne 0 ] && [ -s "$units_out" ]; then mkdir -p "$main/.cook"; cp "$units_out" "$units" && rm -f "$units_out"; fi
# 1 = a step failed; 2 = fetch/clone/lock; anything else (130, 143: stopped by cook2-stop, a timeout) never ran
# to a verdict: treat as infrastructure.
if [ $rc -ne 0 ] && [ $rc -ne 1 ]; then
  tail -15 "$W/sprint-gate.log"; echo "sprint gate $T did not run (infrastructure error, no red mark): run it again"; exit 2
fi
if [ $rc -eq 0 ]; then
  failed=$(head -1 "$red" 2>/dev/null)
  if [ -n "$failed" ] && ! git merge-base --is-ancestor "$failed" "$sha" 2>/dev/null; then
    if git cat-file -e "$failed^{commit}" 2>/dev/null; then why="this head does not contain the failing ${failed:0:7}"
    else why="the failing sha ${failed:0:7} is unknown here: check by hand, then delete $red"; fi
    echo "GREEN sprint gate $T ${sha:0:7}, but the red mark stays: $why"; exit 3
  fi
  rm -f "$red" "$units"
  echo "$sha" > "$main/.cook/sprint-gate-green-$T"
  carried=$(awk -v s="$sha" '$2 != s {printf "%s\"%s\":\"%s\"", (n++ ? "," : ""), $1, substr($2,1,12)}' "$units_out" 2>/dev/null)
  printf '{"task":"%s","sha":"%s","ok":true,"carried":{%s},"at":"%s"}\n' "$T" "$sha" "$carried" "$(date -u +%FT%TZ)" > "$W/sprint-gate.json"
  rm -f "$units_out"
  echo "OK sprint gate $T ${sha:0:7}"; exit 0
fi
# Red make test whose Vitest never reached its summary line: the suite did not run to the end (Docker, memory,
# timeout), not a regression: no red mark, run the gate again. A Vitest failure, or a red test-sql /
# test-migrate-gate after a green Vitest, is a result. Lint, gen-check, migrate and web failures are deterministic.
# A failing make target exits 2, so the step line is "make test: <non-zero>". grep on the file itself, not a pipe:
# under pipefail grep -q closing early could SIGPIPE the writer and invert the test. The summary line is
# " Test Files  ..." with colour codes around it but not inside the two words.
# Parallel test step (sprint-gate-run.sh parallel, COOK_CI_PARALLEL=1): the log holds two lanes, each closed by
# "=== test lane <n> (...) exit <rc> ===", and a red lane without its own summary adds "== test lane <n> stopped before
# Vitest finished". Infra only when EVERY red lane stopped that way: a lane with real failures beside a stopped one is a result.
ci_log="$main/.cook/local-ci/$sha-$T.log"
# A Vitest shard (test-shard-N) is judged like make test; test-tail (test-sql, test-migrate-gate) has no Vitest summary of its own.
if grep -qE '^make (test|test-shard-[0-9]+): [1-9][0-9]*$' "$W/sprint-gate.log"; then
  red_lanes=$(grep -cE '^=== test lane [0-9]+ .* exit [1-9][0-9]* ===$' "$ci_log" 2>/dev/null); red_lanes=${red_lanes:-0}
  stopped=$(grep -cE '^== test lane [0-9]+ stopped before Vitest finished$' "$ci_log" 2>/dev/null); stopped=${stopped:-0}
  if [ "$red_lanes" -gt 0 ] && [ "$stopped" -eq "$red_lanes" ]; then
    tail -15 "$W/sprint-gate.log"; echo "sprint gate $T: $stopped test lane(s) stopped before Vitest finished (infra): no red mark, run it again"; exit 2
  fi
  if [ "$red_lanes" -eq 0 ] && ! grep -q 'Test Files ' "$ci_log" 2>/dev/null; then
    tail -15 "$W/sprint-gate.log"; echo "sprint gate $T: make test stopped before Vitest finished (infra): no red mark, run it again"; exit 2
  fi
fi
# build-images (docker pulls/builds), smoke-zalo and the browser E2E (stack start-up) fail on Docker, port or network trouble as
# often as on code: a first red there is not a result; run the gate again, and treat a repeat as a real failure.
if grep -qE '^make (build-images|smoke-zalo|e2e-zalo|e2e-khach): [1-9][0-9]*$' "$W/sprint-gate.log"; then
  # First red on this head: possibly infra, no red mark. A second red on the same head is a real failure.
  mkdir -p "$main/.cook"; seen="$main/.cook/sprint-gate-red-$T-${sha:0:12}"
  if [ ! -f "$seen" ]; then
    : > "$seen"; tail -15 "$W/sprint-gate.log"
    echo "sprint gate $T: build-images/smoke-zalo/e2e red (possible infra): no red mark, run it again; a second red on this head marks the sprint red"; exit 2
  fi
fi
mkdir -p "$main/.cook"
printf '%s\nsprint %s: CI nặng đỏ trên %s %s (log: %s)\ntier=sprint\n' "$sha" "$T" "$COOK2_BASE" "${sha:0:7}" "$ci_log" > "$red"
printf '{"task":"%s","sha":"%s","ok":false,"at":"%s"}\n' "$T" "$sha" "$(date -u +%FT%TZ)" > "$W/sprint-gate.json"
tail -30 "$W/sprint-gate.log"; echo "FAIL sprint gate $T: sprint đỏ, chưa đóng (xem $red); $COOK2_BASE KHÔNG đóng băng: merge PR sửa qua cổng PR thường rồi chạy lại cổng sprint"; exit 1
