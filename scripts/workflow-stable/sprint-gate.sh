#!/usr/bin/env bash
# Sprint gate: the HEAVY level (owner decision 12/11/2026). Once per sprint, after its last task's task gate was green,
# on the current head of origin/$COOK2_BASE: gen-check, lint, migrate, the whole `make test` (Vitest, test-sql,
# test-migrate-gate), web-check, web-build, build-images (production images) and the end-to-end smoke
# (`make smoke-zalo`: full stack over real HTTP with the fake zca SDK; there is no Playwright suite yet).
# Levels: PR = fast tests only; task = task-gate.sh (fast tests + SQL tenant-isolation/security checks);
# sprint = this script. Exit codes, freeze and infra rules are the same as task-gate.sh.
#   scripts/workflow-stable/sprint-gate.sh <sprint>   # e.g. S3
# Green: removes the freeze, records .cook2/<sprint>/sprint-gate.json, exit 0.
# Red:   (CI exit 1 = a real failure) writes <main checkout>/.cook/ci-freeze, first line = the failing sha;
#        cook-merge-check.sh then refuses every merge except the fix (--auto R3 or --owner, COOK_CI_FIX_FREEZE=1,
#        containing the failing commit and green on the full suite itself), exit 1. A green run clears the freeze only when its head contains the failing sha
#        (a flaky red cleared by a green re-run on the same head included).
# Infra (CI exit other than 0/1, or a red test step whose Vitest never printed its summary: Docker, memory,
#        timeout, a killed run): the gate did not run; no freeze, exit 2, run it again.
# Exit 3: green, but the freeze stays because this head does not contain the failing sha. The sprint must not be
#        closed and no task of the next sprint may start.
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
git fetch -q origin "$COOK2_BASE" || { echo "sprint-gate: git fetch failed"; exit 2; }
sha=$(git rev-parse "origin/$COOK2_BASE")
GATES=$(mktemp -d); trap 'rm -rf "$GATES"' EXIT
git show "origin/$COOK2_BASE:scripts/cook-local-ci.sh" > "$GATES/cook-local-ci.sh" || { echo "sprint-gate: cannot read cook-local-ci.sh"; exit 2; }
# Docs and process only (owner decision 10/11/2026): when dev changed nothing but docs, *.md and the harness
# (.claude/, .github/, the cook/merge scripts) since the last green sprint gate, and dev is not frozen, there is no
# code to test: record it and skip the run. Without a recorded green gate (first run) the suite runs.
PROCESS_ONLY='^(docs/|\.claude/|\.github/|scripts/(cook[^/]*|workflow-stable/.*|merge-pr\.sh|release-digest\.sh)$)|\.md$'
last=$(cat "$main/.cook/sprint-gate-green" 2>/dev/null)
if [ ! -f "$main/.cook/ci-freeze" ] && [ -n "$last" ] && git merge-base --is-ancestor "$last" "$sha" 2>/dev/null; then
  changed=$(git diff --name-only "$last" "$sha")
  if ! grep -qvE "$PROCESS_ONLY" <<< "$changed"; then
    printf '{"task":"%s","sha":"%s","ok":true,"skipped":"docs/process only since %s","at":"%s"}\n' "$T" "$sha" "$last" "$(date -u +%FT%TZ)" > "$W/sprint-gate.json"
    echo "OK sprint gate $T ${sha:0:7} (docs/process only since the last green gate ${last:0:7}: no CI)"; exit 0
  fi
fi
echo "sprint gate $T: heavy CI (make test, build-images, E2E smoke) on $COOK2_BASE ${sha:0:7}…"
COOK_HEAVY_LABEL="$T" COOK_CI_FORCE=1 COOK_CI_TIER=sprint bash "$GATES/cook-local-ci.sh" "$sha" > "$W/sprint-gate.log" 2>&1; rc=$?
# 1 = a step failed; 2 = fetch/clone/lock; anything else (130, 143: stopped by cook2-stop, a timeout) never ran
# to a verdict: treat as infrastructure.
if [ $rc -ne 0 ] && [ $rc -ne 1 ]; then
  tail -15 "$W/sprint-gate.log"; echo "sprint gate $T did not run (infrastructure error, no freeze): run it again"; exit 2
fi
if [ $rc -eq 0 ]; then
  failed=$(head -1 "$main/.cook/ci-freeze" 2>/dev/null)
  if [ -n "$failed" ] && ! git merge-base --is-ancestor "$failed" "$sha" 2>/dev/null; then
    if git cat-file -e "$failed^{commit}" 2>/dev/null; then why="this head does not contain the failing ${failed:0:7}"
    else why="the failing sha ${failed:0:7} is unknown here: check by hand, then delete $main/.cook/ci-freeze"; fi
    echo "GREEN sprint gate $T ${sha:0:7}, but the freeze stays: $why"; exit 3
  fi
  rm -f "$main/.cook/ci-freeze"
  echo "$sha" > "$main/.cook/sprint-gate-green"
  printf '{"task":"%s","sha":"%s","ok":true,"at":"%s"}\n' "$T" "$sha" "$(date -u +%FT%TZ)" > "$W/sprint-gate.json"
  echo "OK sprint gate $T ${sha:0:7}"; exit 0
fi
# Red make test whose Vitest never reached its summary line: the suite did not run to the end (Docker, memory,
# timeout), not a regression: no freeze, run the gate again. A Vitest failure, or a red test-sql /
# test-migrate-gate after a green Vitest, is a result. Lint, gen-check, migrate and web failures are deterministic.
# A failing make target exits 2, so the step line is "make test: <non-zero>". grep on the file itself, not a pipe:
# under pipefail grep -q closing early could SIGPIPE the writer and invert the test. The summary line is
# " Test Files  ..." with colour codes around it but not inside the two words.
# Parallel test step (sprint-gate-run.sh parallel, COOK_CI_PARALLEL=1): the log holds two lanes, each closed by
# "=== test lane <n> (...) exit <rc> ===", and a red lane without its own summary adds "== test lane <n> stopped before
# Vitest finished". Infra only when EVERY red lane stopped that way: a lane with real failures beside a stopped one is a result.
ci_log="$main/.cook/local-ci/$sha.log"
if grep -qE '^make test: [1-9][0-9]*$' "$W/sprint-gate.log"; then
  red_lanes=$(grep -cE '^=== test lane [0-9]+ .* exit [1-9][0-9]* ===$' "$ci_log" 2>/dev/null); red_lanes=${red_lanes:-0}
  stopped=$(grep -cE '^== test lane [0-9]+ stopped before Vitest finished$' "$ci_log" 2>/dev/null); stopped=${stopped:-0}
  if [ "$red_lanes" -gt 0 ] && [ "$stopped" -eq "$red_lanes" ]; then
    tail -15 "$W/sprint-gate.log"; echo "sprint gate $T: $stopped test lane(s) stopped before Vitest finished (infra): no freeze, run it again"; exit 2
  fi
  if [ "$red_lanes" -eq 0 ] && ! grep -q 'Test Files ' "$ci_log" 2>/dev/null; then
    tail -15 "$W/sprint-gate.log"; echo "sprint gate $T: make test stopped before Vitest finished (infra): no freeze, run it again"; exit 2
  fi
fi
# build-images (docker pulls/builds) and smoke-zalo (stack start-up) fail on Docker, port or network trouble as
# often as on code: a red there does not freeze dev; run the gate again, and treat a repeat as a real failure.
if grep -qE '^make (build-images|smoke-zalo): [1-9][0-9]*$' "$W/sprint-gate.log"; then
  # First red on this head: possibly infra, no freeze. A second red on the same head is a real failure: freeze.
  mkdir -p "$main/.cook"; seen="$main/.cook/sprint-gate-red-${sha:0:12}"
  if [ ! -f "$seen" ]; then
    : > "$seen"; tail -15 "$W/sprint-gate.log"
    echo "sprint gate $T: build-images/smoke-zalo red (possible infra): no freeze, run it again; a second red on this head freezes dev"; exit 2
  fi
fi
mkdir -p "$main/.cook"
printf '%s\nsprint %s: CI nặng đỏ trên %s %s (log: %s)\ntier=sprint\n' "$sha" "$T" "$COOK2_BASE" "${sha:0:7}" "$ci_log" > "$main/.cook/ci-freeze"
printf '{"task":"%s","sha":"%s","ok":false,"at":"%s"}\n' "$T" "$sha" "$(date -u +%FT%TZ)" > "$W/sprint-gate.json"
tail -30 "$W/sprint-gate.log"; echo "FAIL sprint gate $T: $COOK2_BASE bị đóng băng (xem $main/.cook/ci-freeze)"; exit 1
