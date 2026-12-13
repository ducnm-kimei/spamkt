#!/usr/bin/env bash
# Task gate of a CANDIDATE-BRANCH TRIAL (S11-01/S11-02): the light task tier on the exact accepted head of the trial feature branch,
# in `trial` mode. The ordinary task-gate.sh is for `dev` and is never run for a trial. This script only runs with the validated
# trial context that the fixed Jev executor sets (cook2_trial_init in common.sh re-validates it against the owner-private grant,
# the registered workflow, the pinned tooling commit and the recorded authorized merges).
#   COOK2_TRIAL_GRANT=... COOK2_TRIAL_BASE=... COOK2_TRIAL_TOOLING=... scripts/workflow-stable/trial-gate.sh <task>
# Result: <target>/trial/task-gate.json {"mode":"trial","task","sha","ok","tooling_sha","base_branch","at"}. Exit 0 green, 1 red
# (a real CI failure), 2 infrastructure (did not run), 75 another trial gate of the same task runs.
# It NEVER writes `.cook2/done`, a claim, a docs row (mark-done.sh), a red mark (.cook/ci-red), `.cook/task-gate-green` or the shared
# production CI cache (.cook/local-ci): results go to <main>/.cook/trial-ci/<task>/. cook-local-ci.sh comes from the pinned tooling commit.
set -uo pipefail
export COOK2_ALLOW_MAIN_STACK=1
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"
T=${1:?usage: trial-gate.sh <task>}
[ -n "${COOK2_TRIAL_GRANT:-}" ] || cook2_die "trial-gate.sh runs only with a validated trial context (the Jev executor sets it); use task-gate.sh for dev"
[ "$T" = "$COOK2_SPRINT" ] || cook2_die "trial gate task $T differs from the registered target $COOK2_SPRINT"
cook2_trial_init
[ -n "$COOK2_TRIAL" ] || cook2_die "no valid trial context"
main=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
W=$(cook2_dir "$T")/trial
mkdir -p "$W" "$main/.cook/trial-ci/$T"
cook2_single "trial-gate-$T" "trial gate $T, log $(pwd)/$W/task-gate.log" "$main/.cook2/gate-locks"
sha=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["tip"])' "$COOK2_TRIAL_CONTEXT") || cook2_die "cannot read the accepted trial head"
FILES=$(python3 -c 'import json,sys; print("\n".join(json.loads(sys.argv[1])["files"]))' "$COOK2_TRIAL_CONTEXT")
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || cook2_die "bad trial head"
GATES=$(mktemp -d); COOK2_EXIT_FILES+=("$GATES"); trap cook2_on_exit EXIT
git show "$COOK2_GATE_SRC:scripts/cook-local-ci.sh" > "$GATES/cook-local-ci.sh" || { echo "trial-gate: cannot read cook-local-ci.sh from the pinned tooling commit"; exit 2; }
record() { # $1 ok
  printf '{"mode":"trial","task":"%s","sha":"%s","ok":%s,"tooling_sha":"%s","base_branch":"%s","at":"%s"}\n' \
    "$T" "$sha" "$1" "$COOK2_GATE_SRC" "$COOK2_CMP_BASE" "$(date -u +%FT%TZ)" > "$W/task-gate.json"
}
rm -f "$W/task-gate.json"
echo "trial task gate $T: light local CI on $COOK2_CMP_BASE ${sha:0:7} ($(wc -l <<< "${FILES:-}" | tr -d ' ') files of the recorded trial merges, tooling ${COOK2_GATE_SRC:0:7})…"
COOK_HEAVY_LABEL="trial-gate-$T" COOK_CI_TIER=task COOK_CI_FILES="$FILES" COOK_CI_BASE_BRANCH="$COOK2_CMP_BASE" \
  COOK_CI_OUT="$main/.cook/trial-ci/$T" bash "$GATES/cook-local-ci.sh" "$sha" > "$W/task-gate.log" 2>&1; rc=$?
if [ $rc -ne 0 ] && [ $rc -ne 1 ]; then
  tail -15 "$W/task-gate.log"; echo "trial gate $T did not run (infrastructure error): run it again"; exit 2
fi
if [ $rc -eq 0 ]; then record true; echo "OK trial task gate $T ${sha:0:7} (trial mode: nothing marked done)"; exit 0; fi
record false
tail -30 "$W/task-gate.log"
echo "FAIL trial task gate $T ${sha:0:7} (trial mode: no red mark, no done change)"; exit 1
