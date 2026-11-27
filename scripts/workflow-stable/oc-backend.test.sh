#!/usr/bin/env bash
# Tests of scripts/workflow-stable/oc-backend.sh (full OpenCode session backend), no Docker, no real OpenCode or API:
# a fake `opencode` prints JSON events.   bash scripts/workflow-stable/oc-backend.test.sh   (exit 0 = pass)
set -uo pipefail
# a runner (full OpenCode) exports these to the task gate that runs this test: the fixtures must not inherit them
unset COOK2_IMPLEMENTER COOK2_ORCH COOK2_OC_MODEL COOK2_FULL_OC COOK2_OC_REVIEW_MODEL COOK2_OC_PROVIDER COOK2_OC_ENV COOK2_OC_BIN
HERE=$(cd "$(dirname "$0")" && pwd); SRC=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
cd "$T" || exit 1; mkdir -p .cook2/S9 runner
cat > fake-opencode <<'F'
#!/usr/bin/env bash
echo "$*" > "$FAKE_ARGS"; echo "key=${THIRDPARTY_API_KEY:-} model=${COOK2_OC_MODEL:-} full=${COOK2_FULL_OC:-} impl=${COOK2_IMPLEMENTER:-}" >> "$FAKE_ARGS"
printf '%s\n' "${OPENCODE_CONFIG_CONTENT:-}" > "$FAKE_CFG"
echo '{"type":"text","sessionID":"ses_testsession1","part":{"text":"working"}}'
sleep "${FAKE_SLEEP:-0}"
echo '{"type":"text","sessionID":"ses_testsession1","part":{"text":"all good\nCOOK_RESULT: stopped"}}'
F
chmod +x fake-opencode; echo "THIRDPARTY_API_KEY=k-test" > oc.env
export COOK2_OC_BIN="$T/fake-opencode" COOK2_OC_ENV="$T/oc.env" FAKE_ARGS="$T/args" FAKE_CFG="$T/cfg"
TARGET=S9 DIR="$T/runner" SRC="$SRC"; ORCH=opencode IMPL=opencode
IMPL_FILE=.cook2/S9/implementer OC_MODEL_FILE=.cook2/S9/oc-model ORCH_FILE=.cook2/S9/orchestrator FALLBACK_FILE=.cook2/S9/fallback
log() { :; }; notify() { :; }
# shellcheck source=scripts/workflow-stable/oc-backend.sh
. "$SRC/scripts/workflow-stable/oc-backend.sh"

FAKE_SLEEP=2 oc_start "PROMPT-TEXT"; rc=$?
check "oc_start starts a background run and names the session oc-<epoch>" '[ "$rc" = 0 ] && [[ "$SHORT" == oc-* ]] && [ "$(oc_field "$SHORT" status)" = busy ]'
sleep 3
check "a finished run is idle/done and its session id is read from the events" '[ "$(oc_field "$SHORT" status)" = idle ] && [ "$(oc_field "$SHORT" state)" = done ] && [ "$(oc_field "$SHORT" sessionId)" = ses_testsession1 ]'
check "the last assistant text ends with the COOK_RESULT line" 'oc_dump "$SHORT" | grep -q "^COOK_RESULT: stopped$"'
check "model, key and the full-OpenCode marker reach the run (no implementer env, --pure); the prompt is the last argument" 'grep -q -- "-m xingchi/gpt-6.1-sol" "$T/args" && grep -q "PROMPT-TEXT" "$T/args" && grep -q "key=k-test model=gpt-6.1-sol full=1 impl=\$" "$T/args" && grep -q -- "--pure" "$T/args"'
check "the orchestrator config denies merge and force push and has the reviewer agent on the review model" \
  'python3 -c "
import json,sys; c=json.load(open(sys.argv[1])); b=c[\"permission\"][\"bash\"]
assert b[\"gh pr merge*\"]==\"deny\" and b[\"git push --force*\"]==\"deny\"; assert c[\"agent\"][\"ws-reviewer\"][\"model\"]==\"xingchi/gpt-6.1-sol\"" "$T/cfg"'
echo '{"type":"error","error":{"data":{"message":"boom k-test leaked"}}}' >> "$DIR/oc/$SHORT.jsonl"
check "oc_dump masks the API key" '! oc_dump "$SHORT" | grep -q "k-test" && oc_dump "$SHORT" | grep -q "boom \*\*\* leaked"'
FAKE_SLEEP=30 oc_start "x"; s2=$SHORT; sleep 1; oc_close "$s2"; sleep 1
check "oc_close stops the run" '[ "$(oc_field "$s2" status)" = idle ]'

# fallback expiry
echo opencode > .cook2/S9/orchestrator; echo opencode > .cook2/S9/implementer; echo "$(( $(date +%s) + 3600 )) claude" > .cook2/S9/fallback
orch_refresh; check "before the Claude reset the fallback stays" '[ "$ORCH" = opencode ] && [ -f .cook2/S9/fallback ]'
echo "$(( $(date +%s) - 5 )) claude" > .cook2/S9/fallback; orch_refresh
check "after the reset it goes back to Claude and drops the OpenCode files" '[ "$ORCH" = claude ] && [ "$IMPL" = claude ] && [ ! -e .cook2/S9/orchestrator ] && [ ! -e .cook2/S9/implementer ] && [ ! -e .cook2/S9/fallback ]'
ORCH=opencode IMPL=opencode; echo opencode > .cook2/S9/orchestrator; echo opencode > .cook2/S9/implementer; echo "$(( $(date +%s) - 5 )) opencode" > .cook2/S9/fallback; orch_refresh
check "a run that was OpenCode-only before the fallback keeps the OpenCode implementer" '[ "$ORCH" = claude ] && [ "$IMPL" = opencode ] && [ -e .cook2/S9/implementer ]'
[ "$fails" = 0 ] && echo "oc-backend.test.sh: all ok" || { echo "oc-backend.test.sh: $fails failed"; exit 1; }
