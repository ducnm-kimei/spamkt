#!/usr/bin/env bash
# Task gate (owner decision 12/11/2026: the heavy suite moved to the sprint gate, sprint-gate.sh): gen-check, lint, migrate
# (catalog gate), fast Vitest (the task's changed modules + tenant isolation + RBAC suites) and test-sql (RLS, tenant
# isolation, permissions, catalog), web-check on the current head of origin/$COOK2_BASE, once per task after its last PR merged. The PR
# gate runs no local CI since 10/11/2026 (agent-workflow.md "Lớp 3"), so this is the only full run.
#   scripts/cook2-helpers/task-gate.sh <task>       # e.g. S3-07
# Green: removes the freeze, records <task dir>/task-gate.json, exit 0.
# Red:   (CI exit 1 = a real failure) writes <main checkout>/.cook/ci-freeze, first line = the failing sha;
#        cook-merge-check.sh then refuses every merge except the fix (--auto R3 or --owner, COOK_CI_FIX_FREEZE=1,
#        containing the failing commit and green on the full suite itself), exit 1. A green run clears the freeze only when its head contains the failing sha
#        (a flaky red cleared by a green re-run on the same head included).
# Infra (CI exit other than 0/1, or a red test step whose Vitest never printed its summary: Docker, memory,
#        timeout, a killed run): the gate did not run; no freeze, exit 2, run it again.
# Exit 3: green, but the freeze stays because this head does not contain the failing sha. The task must not be
#        marked done and no dependent task may start.
# cook-local-ci.sh comes from origin/$COOK2_BASE, never from this checkout. One run at a time (the CI lock); its test
# test steps hold the machine-wide heavy lock shared with workshopman-crm (scripts/cook-heavy.sh; task and sprint gates, 19/11/2026), labelled <task>.
set -uo pipefail
# The gate never runs Compose itself (local CI uses its own project spa-localci), so the owner may run it from
# the main checkout too.
export COOK2_ALLOW_MAIN_STACK=1
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
T=${1:?usage: task-gate.sh <task>}
[[ "$T" =~ ^S[0-9]+-[0-9A-Za-z]+$ ]] || { echo "task-gate: task must look like S3-07, got '$T'" >&2; exit 2; }
if [ -n "$COOK2_SPRINT" ]; then W=$(cook2_dir "$T"); else W=.cook2/${T%%-*}/$T; fi
mkdir -p "$W"
main=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
git fetch -q origin "$COOK2_BASE" || { echo "task-gate: git fetch failed"; exit 2; }
sha=$(git rev-parse "origin/$COOK2_BASE")
GATES=$(mktemp -d); trap 'rm -rf "$GATES"' EXIT
git show "origin/$COOK2_BASE:scripts/cook-local-ci.sh" > "$GATES/cook-local-ci.sh" || { echo "task-gate: cannot read cook-local-ci.sh"; exit 2; }
# Docs and process only (owner decision 10/11/2026): when dev changed nothing but docs, *.md and the harness
# (.claude/, .github/, the cook/merge scripts) since the last green task gate, and dev is not frozen, there is no
# code to test: record it and skip the run. Without a recorded green gate (first run) the suite runs.
PROCESS_ONLY='^(docs/|\.claude/|\.github/|scripts/(cook[^/]*|cook2-helpers/.*|merge-pr\.sh|release-digest\.sh)$)|\.md$'
last=$(cat "$main/.cook/task-gate-green" 2>/dev/null)
if [ ! -f "$main/.cook/ci-freeze" ] && [ -n "$last" ] && git merge-base --is-ancestor "$last" "$sha" 2>/dev/null; then
  changed=$(git diff --name-only "$last" "$sha")
  if ! grep -qvE "$PROCESS_ONLY" <<< "$changed"; then
    printf '{"task":"%s","sha":"%s","ok":true,"skipped":"docs/process only since %s","at":"%s"}\n' "$T" "$sha" "$last" "$(date -u +%FT%TZ)" > "$W/task-gate.json"
    echo "OK task gate $T ${sha:0:7} (docs/process only since the last green gate ${last:0:7}: no CI)"; exit 0
  fi
fi
echo "task gate $T: task-level CI (fast tests + SQL/tenant-isolation checks) on $COOK2_BASE ${sha:0:7}…"
COOK_HEAVY_LABEL="$T" COOK_CI_TIER=task COOK_CI_SINCE="$last" bash "$GATES/cook-local-ci.sh" "$sha" > "$W/task-gate.log" 2>&1; rc=$?
# 1 = a step failed; 2 = fetch/clone/lock; anything else (130, 143: stopped by cook2-stop, a timeout) never ran
# to a verdict: treat as infrastructure.
if [ $rc -ne 0 ] && [ $rc -ne 1 ]; then
  tail -15 "$W/task-gate.log"; echo "task gate $T did not run (infrastructure error, no freeze): run it again"; exit 2
fi
if [ $rc -eq 0 ]; then
  failed=$(head -1 "$main/.cook/ci-freeze" 2>/dev/null)
  if [ -n "$failed" ] && ! git merge-base --is-ancestor "$failed" "$sha" 2>/dev/null; then
    if git cat-file -e "$failed^{commit}" 2>/dev/null; then why="this head does not contain the failing ${failed:0:7}"
    else why="the failing sha ${failed:0:7} is unknown here: check by hand, then delete $main/.cook/ci-freeze"; fi
    echo "GREEN task gate $T ${sha:0:7}, but the freeze stays: $why"; exit 3
  fi
  if [ "$(sed -n 3p "$main/.cook/ci-freeze" 2>/dev/null)" = "tier=sprint" ]; then
    echo "$sha" > "$main/.cook/task-gate-green"
    printf '{"task":"%s","sha":"%s","ok":true,"at":"%s"}\n' "$T" "$sha" "$(date -u +%FT%TZ)" > "$W/task-gate.json"
    echo "OK task gate $T ${sha:0:7} (task done), but the sprint gate's freeze stays: only a green sprint gate clears it"; exit 0
  fi
  rm -f "$main/.cook/ci-freeze"
  echo "$sha" > "$main/.cook/task-gate-green"
  printf '{"task":"%s","sha":"%s","ok":true,"at":"%s"}\n' "$T" "$sha" "$(date -u +%FT%TZ)" > "$W/task-gate.json"
  echo "OK task gate $T ${sha:0:7}"; exit 0
fi
# Red make test whose Vitest never reached its summary line: the suite did not run to the end (Docker, memory,
# timeout), not a regression: no freeze, run the gate again. A Vitest failure, or a red test-sql /
# test-migrate-gate after a green Vitest, is a result. Lint, gen-check, migrate and web failures are deterministic.
# A failing make target exits 2, so the step line is "make test: <non-zero>". grep on the file itself, not a pipe:
# under pipefail grep -q closing early could SIGPIPE the writer and invert the test. The summary line is
# " Test Files  ..." with colour codes around it but not inside the two words.
ci_log="$main/.cook/local-ci/$sha.log"
if grep -qE '^make test(-task)?: [1-9][0-9]*$' "$W/task-gate.log" && ! grep -q 'Test Files ' "$ci_log" 2>/dev/null; then
  tail -15 "$W/task-gate.log"; echo "task gate $T: make test-task stopped before Vitest finished (infra): no freeze, run it again"; exit 2
fi
# A red Vitest where EVERY failure is a timeout ("Test timed out in", "Hook timed out") is machine load (another suite
# ran beside this one), not a regression: no freeze, run the gate again once the machine is quiet (S4-12, 19/11/2026).
if [ -f "$ci_log" ] && grep -qE '^make test(-task)?: [1-9][0-9]*$' "$W/task-gate.log"; then
  clean=$(sed 's/\x1b\[[0-9;]*m//g' "$ci_log")
  nfail=$(grep -cE '^ FAIL ' <<< "$clean"); ntime=$(grep -cE '^Error: (Test|Hook) timed out in ' <<< "$clean")
  if [ "$nfail" -gt 0 ] && [ "$nfail" -eq "$ntime" ]; then
    tail -15 "$W/task-gate.log"; echo "task gate $T: $nfail failure(s), all timeouts (machine load): no freeze, run it again"; exit 2
  fi
fi
if grep -qE '^make test-sql: [1-9]' "$W/task-gate.log" && grep -qE 'could not connect|Connection refused|connection refused|Cannot connect to the Docker|no space left|pg_isready' "$ci_log" 2>/dev/null; then
  tail -15 "$W/task-gate.log"; echo "task gate $T: test-sql could not reach Postgres/Docker (infra): no freeze, run it again"; exit 2
fi
mkdir -p "$main/.cook"
printf '%s\ntask %s: CI cấp task đỏ trên %s %s (log: %s)\ntier=task\n' "$sha" "$T" "$COOK2_BASE" "${sha:0:7}" "$ci_log" > "$main/.cook/ci-freeze"
printf '{"task":"%s","sha":"%s","ok":false,"at":"%s"}\n' "$T" "$sha" "$(date -u +%FT%TZ)" > "$W/task-gate.json"
tail -30 "$W/task-gate.log"; echo "FAIL task gate $T: $COOK2_BASE bị đóng băng (xem $main/.cook/ci-freeze)"; exit 1
