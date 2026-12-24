#!/usr/bin/env bash
# Tests of scripts/workflow-stable/oc-backend.sh (full OpenCode session backend), no Docker, no real OpenCode or API:
# a fake `opencode` prints JSON events.   bash scripts/workflow-stable/oc-backend.test.sh   (exit 0 = pass)
set -uo pipefail
# a runner (full OpenCode) exports these to the task gate that runs this test: the fixtures must not inherit them
unset COOK2_IMPLEMENTER COOK2_ORCH COOK2_OC_MODEL COOK2_FULL_OC COOK2_OC_REVIEW_MODEL COOK2_OC_PROVIDER COOK2_OC_ENV COOK2_OC_BIN
# a coordinator pin (make wfcoc ORCH_MODEL=… ORCH_PROVIDER=…) is exported to the task gate too (S32-01 gate, 23/12/2026): not inherited
unset COOK2_OC_ORCH_MODEL COOK2_OC_ORCH_PROVIDER
HERE=$(cd "$(dirname "$0")" && pwd); SRC=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# the real provider holds (~/.cache/workflow-stable/oc-hold) must not steer the fixtures either
mkdir -p "$T/hold0"; export COOK2_OC_HOLD_DIR="$T/hold0"
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
cd "$T" || exit 1; mkdir -p .cook2/S9 runner
cat > fake-opencode <<'F'
#!/usr/bin/env bash
if [ "${1:-}" = session ]; then echo "$*" >> "$FAKE_DEL"; exit 0; fi
[ "${1:-}" = --version ] && { echo "${FAKE_VERSION:-1.19.6}"; exit 0; }
echo "$*" > "$FAKE_ARGS"; echo "key=${THIRDPARTY_API_KEY:-} model=${COOK2_OC_MODEL:-} full=${COOK2_FULL_OC:-} impl=${COOK2_IMPLEMENTER:-}" >> "$FAKE_ARGS"
printf '%s\n' "${OPENCODE_CONFIG_CONTENT:-}" > "$FAKE_CFG"
echo '{"type":"text","sessionID":"ses_testsession1","part":{"text":"working"}}'
sleep "${FAKE_SLEEP:-0}"
echo '{"type":"text","sessionID":"ses_testsession1","part":{"text":"all good\nCOOK_RESULT: stopped"}}'
F
chmod +x fake-opencode; echo "THIRDPARTY_API_KEY=k-test" > oc.env
export COOK2_OC_BIN="$T/fake-opencode" COOK2_OC_ENV="$T/oc.env" FAKE_ARGS="$T/args" FAKE_CFG="$T/cfg" FAKE_DEL="$T/deleted"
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
check "the orchestrator model of models.json, the key and the full-OpenCode marker reach the run (no model or implementer env, --pure); the prompt is the last argument" 'grep -q -- "-m opencode-go/deepseek-v4.1-flash" "$T/args" && grep -q "PROMPT-TEXT" "$T/args" && grep -q "key=k-test model= full=1 impl=\$" "$T/args" && grep -q -- "--pure" "$T/args"'
FAKE_VERSION=2.5.1 oc_start "PROMPT-V2"; sleep 1
check "OpenCode 2.x runs with --standalone and without the 1.x flags --pure and --dir" 'grep -q -- "--standalone" "$T/args" && ! grep -q -- "--pure" "$T/args" && ! grep -q -- "--dir" "$T/args"'
check "the leader-session route registry resolves the same default model oc_start runs" '[ "$(oc_orch_route)" = "opencode-go deepseek-v4.1-flash" ]'
check "the orchestrator config denies merge and force push; ws-reviewer and ws-planner are on the opus tier, ws-reviewer-fast on the sonnet tier" \
  'python3 -c "
import json,sys; c=json.load(open(sys.argv[1])); b=c[\"permission\"][\"bash\"]; a=c[\"agent\"]
assert b[\"gh pr merge*\"]==\"deny\" and b[\"git push --force*\"]==\"deny\"
assert a[\"ws-reviewer\"][\"model\"]==\"opencode-go/glm-5.3\" and a[\"ws-reviewer-fast\"][\"model\"]==\"opencode-go/deepseek-v4.1-flash\"
assert a[\"ws-planner\"][\"model\"]==\"opencode-go/glm-5.3\"
assert a[\"ws-reviewer-fast\"][\"permission\"][\"edit\"][\"*\"]==\"deny\"" "$T/cfg"'
printf '{"opencode-go":{"type":"api","key":"go-secret-9"}}' > "$T/auth.json"; export COOK2_OC_AUTH="$T/auth.json"
echo '{"type":"error","error":{"data":{"message":"leak go-secret-9 here"}}}' >> "$DIR/oc/$SHORT.jsonl"
check "oc_dump masks the OpenCode Go key of the owner's login too" '! oc_dump "$SHORT" | grep -q go-secret-9 && oc_dump "$SHORT" | grep -q "leak \*\*\* here"'
echo gpt-6.1-sol > .cook2/S9/oc-model; oc_start "P1"; sleep 1
check "a legacy one-line oc-model runs on xingchi, as before" 'grep -q -- "-m xingchi/gpt-6.1-sol" "$T/args" && [ "$(oc_orch_route)" = "xingchi gpt-6.1-sol" ]'
rm -f .cook2/S9/oc-model
COOK2_OC_MODEL=pinned-x COOK2_OC_PROVIDER=prov-y oc_start "P2"; sleep 1
check "an owner override pins every role to one model of its provider" \
  'grep -q -- "-m prov-y/pinned-x" "$T/args" && [ "$(COOK2_OC_MODEL=pinned-x COOK2_OC_PROVIDER=prov-y oc_orch_route)" = "prov-y pinned-x" ] && python3 -c "
import json,sys; a=json.load(open(sys.argv[1]))[\"agent\"]; assert a[\"ws-reviewer\"][\"model\"]==a[\"ws-reviewer-fast\"][\"model\"]==a[\"ws-planner\"][\"model\"]==\"prov-y/pinned-x\"" "$T/cfg"'
printf 'orchestrator-model\nprov-z\n' > .cook2/S9/oc-orchestrator-model
oc_start "P3"; sleep 1
check "a coordinator pin is the same route in oc_start and the leader-session registry" \
  'grep -q -- "-m prov-z/orchestrator-model" "$T/args" && [ "$(oc_orch_route)" = "prov-z orchestrator-model" ]'
rm -f .cook2/S9/oc-orchestrator-model
echo '{"type":"error","error":{"data":{"message":"boom k-test leaked"}}}' >> "$DIR/oc/$SHORT.jsonl"
check "oc_dump masks the API key" '! oc_dump "$SHORT" | grep -q "k-test" && oc_dump "$SHORT" | grep -q "boom \*\*\* leaked"'
FAKE_SLEEP=30 oc_start "x"; s2=$SHORT; sleep 1; oc_close "$s2"; sleep 1
check "oc_close stops the run" '[ "$(oc_field "$s2" status)" = idle ]'

# call budget (owner 04/12/2026: OpenCode allows 100 model calls, steps, per session; a step may run several tools)
mk_calls() { local f="$DIR/oc/$1.jsonl" i; mkdir -p "$DIR/oc"; : > "$f"; for i in $(seq 1 "$2"); do echo '{"type":"step_start","sessionID":"ses_b"}' >> "$f"; echo '{"type":"tool_use","part":{"tool":"bash"}}' >> "$f"; echo '{"type":"tool_use","part":{"tool":"read"}}' >> "$f"; echo '{"type":"step_finish","sessionID":"ses_b"}' >> "$f"; done; }
mk_calls oc-b1 12; mk_calls oc-b2 95; mk_calls oc-b3 94
check "oc_calls counts the model calls (step_start), not the tool calls" '[ "$(oc_calls oc-b1)" = 12 ] && [ "$(oc_calls oc-missing)" = 0 ]'
check "oc_spent: at 95 of 100 calls the session ran out, at 94 not" 'oc_spent oc-b2 && ! oc_spent oc-b3'
check "the budget note names the limit, the counter file and the handoff point" 'n=$(oc_budget_note); [[ "$n" == *"tối đa 100 lượt"* ]] && [[ "$n" == *"$DIR/oc-calls"* ]] && [[ "$n" == *"khoảng 80 lượt"* ]]'
check "the limits follow COOK2_OC_MAX_CALLS / COOK2_OC_HANDOFF_CALLS" '( COOK2_OC_MAX_CALLS=50 COOK2_OC_HANDOFF_CALLS=40; . "$SRC/scripts/workflow-stable/oc-backend.sh"; [ "$OC_SPENT_CALLS" = 45 ] && [[ "$(oc_budget_note)" == *"tối đa 50"* ]] )'
check "the orchestrator prompt tells how to hand off before the limit" 'grep -q "handoff-notes.md" "$SRC/scripts/workflow-stable/opencode-orchestrator.md" && grep -q "handoff.sh --budget" "$SRC/scripts/workflow-stable/opencode-orchestrator.md"'
eval "$(sed -n '/^oc_budget_rotates() {/,/^}/p' "$SRC/scripts/cook2-runner.sh")"
check "a spent session that printed stopped mid-phase is rotated in place" 'oc_budget_rotates stopped verifying "" && oc_budget_rotates "" codex_running working'
check "a spent session that finished or waits for the owner is not rotated" '! oc_budget_rotates done verifying "" && ! oc_budget_rotates stopped needs_owner "" && ! oc_budget_rotates stopped verifying blocked && ! oc_budget_rotates "" merged done'
check "a lane that ended on purpose (claim stopped: waits for a dependency, planned: PREP) is not rotated" '! oc_budget_rotates stopped planned stopped && ! oc_budget_rotates stopped brainstormed planned'
check "a leader (step planned, no claim) that ran out is rotated" 'oc_budget_rotates "" planned ""'
mkdir -p "$T/hw/.cook2/S9/runner" "$T/hw/scripts/workflow-stable"; cp "$SRC/scripts/workflow-stable/handoff.sh" "$SRC/scripts/workflow-stable/common.sh" "$T/hw/scripts/workflow-stable/"; echo "{}" > "$T/hw/.cook2/S9/state.json"; git -C "$T/hw" init -q
check "handoff.sh --budget refuses without handoff-notes.md" '! (cd "$T/hw" && COOK2_SPRINT=S9 bash scripts/workflow-stable/handoff.sh --budget "x" >/dev/null 2>&1)'
echo notes > "$T/hw/.cook2/S9/handoff-notes.md"
check "handoff.sh --budget marks the handoff [budget]" '(cd "$T/hw" && COOK2_SPRINT=S9 bash scripts/workflow-stable/handoff.sh --budget "phase b verify" >/dev/null 2>&1) && [ "$(cat "$T/hw/.cook2/S9/runner/handoff")" = "[budget] phase b verify" ]'

# stopping a runner's OpenCode sessions from outside (restart-runner, sprint-gate-run pause, cook2-account pause)
# shellcheck source=scripts/cook2-lib.sh
. "$SRC/scripts/cook2-lib.sh"
P="$T/.cook2/S9/runner/oc"; mkdir -p "$P"                      # the worktree is $T (oc_start runs with --dir $PWD)
FAKE_SLEEP=60 oc_start "long"; s3=$SHORT; sleep 1.1   # session names are oc-<epoch>: one second apart
FAKE_SLEEP=60 TARGET=S8 oc_start "other"; s4=$SHORT            # another target's session, same directory
sleep 120 & stray=$!                                          # a reused pid: not an OpenCode session
sleep 1; cp "$DIR/oc/$s3.pid" "$DIR/oc/$s4.pid" "$P/"; echo 999999 > "$P/oc-dead.pid"; echo "$stray" > "$P/oc-reused.pid"
check "cook2_oc_live lists only this target's live session (not another target's, a dead pid or a reused pid)" '[ "$(cook2_oc_live "$T" S9)" = "$(cat "$DIR/oc/$s3.pid")" ] && [ -z "$(cook2_oc_live "$T/elsewhere" S9)" ]'
child=$(pgrep -P "$(cat "$DIR/oc/$s3.pid")" | head -1)
cook2_oc_stop "$T" S9 >/dev/null; sleep 1
check "cook2_oc_stop ends that session's whole group and leaves the others alone" '[ "$(oc_field "$s3" status)" = idle ] && { [ -z "$child" ] || ! kill -0 "$child" 2>/dev/null; } && [ "$(oc_field "$s4" status)" = busy ] && kill -0 "$stray"'
oc_close "$s4"; kill "$stray" 2>/dev/null
FAKE_VERSION=2.5.1 FAKE_SLEEP=60 oc_start "long-v2"; s5=$SHORT; sleep 1.1
cp "$DIR/oc/$s5.pid" "$P/"
check "cook2_oc_live finds an OpenCode 2.x session by its title and worktree" '[ "$(cook2_oc_live "$T" S9)" = "$(cat "$DIR/oc/$s5.pid")" ]'
ln -s "$T" "$T/link"
check "cook2_oc_live resolves a symlinked worktree path to the same live 2.x session" '[ "$(cook2_oc_live "$T/link" S9)" = "$(cat "$DIR/oc/$s5.pid")" ]'
rm -f "$T/link"
cook2_oc_stop "$T" S9 >/dev/null; sleep 1
rm -f "$P/$s5.pid"
check "cook2_oc_stop ends the OpenCode 2.x session's group" '[ "$(oc_field "$s5" status)" = idle ]'

# finished sessions leave OpenCode's store (owner 05/12/2026)
: > "$T/deleted"
FAKE_SLEEP=30 oc_start "busy"; sbusy=$SHORT; sleep 1
mkdir -p "$DIR/oc"; echo '{"type":"text","sessionID":"ses_ended1","part":{"text":"x"}}' > "$DIR/oc/oc-100.jsonl"; echo 999999 > "$DIR/oc/oc-100.pid"
echo '{"phase":"S9-01b"}' > .cook2/S9/state.json
echo ses_oldphase > .cook2/S9/opencode-S9-01a.session; echo ses_curphase > .cook2/S9/opencode-S9-01b.session
echo ses_cursub > .cook2/S9/opencode-S9-01b-s2.session; echo ses_stale1 > .cook2/S9/opencode-S9-01b.session.stale-ses_st
oc_sweep
check "oc_sweep deletes an ended orchestrator session, an older phase and a stale implementer session" 'grep -qx "session delete ses_ended1" "$T/deleted" && grep -qx "session delete ses_oldphase" "$T/deleted" && grep -qx "session delete ses_stale1" "$T/deleted"'
check "oc_sweep keeps a running session and the current phase and its sub-steps" '! grep -q "ses_curphase\|ses_cursub" "$T/deleted" && [ ! -e "$DIR/oc/$sbusy.deleted" ] && [ "$(oc_field "$sbusy" status)" = busy ]'
n=$(wc -l < "$T/deleted"); oc_sweep
check "oc_sweep deletes each session once" '[ "$(wc -l < "$T/deleted")" = "$n" ]'
: > "$T/deleted"; echo '{"type":"text","sessionID":"ses_kept","part":{"text":"x"}}' > "$DIR/oc/oc-101.jsonl"
COOK2_OC_KEEP_SESSIONS=1 oc_sweep
check "COOK2_OC_KEEP_SESSIONS=1 keeps every session" '[ ! -s "$T/deleted" ]'
# portable timeout: hosts without GNU timeout (macOS)
nobin="$T/nobin"; bad="$T/nobin2"; mkdir -p "$nobin" "$bad"
for c in bash env perl sleep true false; do ln -sf "$(type -P $c)" "$nobin/$c"; done
for c in bash env true; do ln -sf "$(type -P $c)" "$bad/$c"; done
declare -F cook2_timeout >/dev/null || . "$SRC/scripts/cook2-lib.sh"
check "cook2_timeout without GNU timeout runs true: rc 0" 'PATH=$nobin cook2_timeout 5 true'
check "cook2_timeout without GNU timeout keeps the rc of false: 1" 'PATH=$nobin cook2_timeout 5 false; [ $? = 1 ]'
t0=$SECONDS; PATH=$nobin cook2_timeout 1 sleep 20; trc=$?
check "cook2_timeout without GNU timeout stops sleep 20 after 1 second" '[ "$trc" != 0 ] && [ $((SECONDS - t0)) -lt 6 ]'
check "cook2_timeout without GNU timeout: unknown command gives rc 127" 'PATH=$nobin cook2_timeout 5 no-such-cmd; [ $? = 127 ]'
check "cook2_timeout without GNU timeout and perl still runs the command" 'PATH=$bad cook2_timeout 5 true'
: > "$T/deleted"; PATH=$nobin oc_session_delete ses_nobin
check "oc_session_delete calls opencode without GNU timeout" 'grep -qx "session delete ses_nobin" "$T/deleted"'
: > "$T/deleted"; PATH=$nobin oc_session_delete notses
check "oc_session_delete ignores an id that is not ses_*" '[ ! -s "$T/deleted" ]'
: > "$T/deleted"
PATH=$nobin "$BASH" -c 'SRC="$1"; source "$1/scripts/workflow-stable/oc-backend.sh"; TARGET=S9; COOK2_OC_BIN="$2"; oc_session_delete ses_solo' x "$SRC" "$T/fake-opencode"
check "oc-backend.sh sourced alone still deletes through cook2_timeout" 'grep -qx "session delete ses_solo" "$T/deleted"'
oc_close "$sbusy"; rm -f .cook2/S9/state.json

# fallback expiry
echo opencode > .cook2/S9/orchestrator; echo opencode > .cook2/S9/implementer; echo "$(( $(date +%s) + 3600 )) claude" > .cook2/S9/fallback
orch_refresh; check "before the Claude reset the fallback stays" '[ "$ORCH" = opencode ] && [ -f .cook2/S9/fallback ]'
echo "$(( $(date +%s) - 5 )) claude" > .cook2/S9/fallback; orch_refresh
check "after the reset it goes back to Claude and drops the OpenCode files" '[ "$ORCH" = claude ] && [ "$IMPL" = claude ] && [ ! -e .cook2/S9/orchestrator ] && [ ! -e .cook2/S9/implementer ] && [ ! -e .cook2/S9/fallback ]'
ORCH=opencode IMPL=opencode; echo opencode > .cook2/S9/orchestrator; echo opencode > .cook2/S9/implementer; echo "$(( $(date +%s) - 5 )) opencode" > .cook2/S9/fallback; orch_refresh
check "a run that was OpenCode-only before the fallback keeps the OpenCode implementer" '[ "$ORCH" = claude ] && [ "$IMPL" = opencode ] && [ -e .cook2/S9/implementer ]'

# --- OpenCode Go quota while the leader / task session lives (13/12/2026) ---------------------------------------------------------------
# Real behavior (1.19.6): no JSON error event, the CLI stays alive, the only trace is its own log line on stderr (--print-logs). The runner
# used to see a busy session forever (a pid check), so the whole flow hung when the leader opened already out of quota.
cat > fake-quota <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo 1.19.6; exit 0; }
m=""; pl=0; while [ $# -gt 1 ]; do case "$1" in -m) m=$2; shift ;; --print-logs) pl=1 ;; esac; shift; done
echo "pl=$pl" > "$FAKE_QARGS"; echo $$ > "$FAKE_QPID"; sleep 40 & echo $! >> "$FAKE_QPID"
p=${m%%/*}; mo=${m#*/}
L='timestamp=2026-12-13T06:09:03.843Z level=ERROR run=a18a613d message="stream error" providerID='$p' modelID='$mo' session.id=ses_q12345678 small=false agent=build mode=primary error.error="AI_APICallError: OpenCode Go usage limit reached (weekly, resets in 17h 51m). To keep going now, turn on Use balance."'
case "${FAKE_QMODE:-}" in
  quota) [ "$pl" = 1 ] && echo "$L" >&2 ;;
  other) echo "${L/small=false/small=true}" >&2; echo "${L/providerID=$p/providerID=other}" >&2 ;;
  submodel) echo "${L/modelID=$mo/modelID=glm-5.3}" >&2 ;;
  stdout) echo "$L"; echo '{"type":"text","sessionID":"ses_q12345678","part":{"text":"'"${L//\"/\\\"}"'"}}' ;;
esac
wait
F
chmod +x fake-quota
mkdir -p "$T/hold"; export COOK2_OC_HOLD_DIR="$T/hold" FAKE_QPID="$T/qpid" FAKE_QARGS="$T/qargs"
q_gone() { local i p n; for i in 1 2 3 4 5 6; do n=0; for p in $(cat "$FAKE_QPID" 2>/dev/null); do kill -0 "$p" 2>/dev/null && n=$((n + 1)); done; [ "$n" = 0 ] && return 0; sleep 0.5; done; return 1; }
q_wait_idle() { local i; for i in $(seq 1 40); do [ "$(oc_field "$1" status)" = idle ] && return 0; sleep 0.3; done; return 1; }
OLD_BIN=$COOK2_OC_BIN; export COOK2_OC_BIN="$T/fake-quota"
FAKE_QMODE=quota WFC_FLOW="" oc_start "P"; qs=$SHORT; WFC_FLOW=""
check "outside wfcoc a quota-hit session is left alone (ocfull/wfoc keep the old behavior)" \
  'sleep 1; [ "$(oc_field "$qs" status)" = busy ] && ! oc_quota_hit "$qs" && [ ! -e "$T/hold/opencode-go" ]'
oc_close "$qs" 2>/dev/null; q_gone; WFC_FLOW=1
FAKE_QMODE=quota oc_start "P"; qs=$SHORT
check "quota while alive: the session is ended promptly by the runner side (not left busy), marker names the provider" \
  'q_wait_idle "$qs" && oc_quota_hit "$qs" && grep -q "^opencode-go " "$DIR/oc/$qs.quota"'
check "quota while alive: the run's whole process tree is gone" 'q_gone'
check "quota while alive: the CLI was asked for its error log (--print-logs)" 'grep -q "^pl=1" "$FAKE_QARGS"'
check "quota while alive: the provider is held until the reported reset (~17h51m) so dispatch skips it too" \
  '[ -s "$T/hold/opencode-go" ] && [ $(( $(cat "$T/hold/opencode-go") - $(date +%s) )) -gt 60000 ] && [ $(( $(cat "$T/hold/opencode-go") - $(date +%s) )) -le 86400 ]'
check "quota marker carries no message, key or URL" '! grep -qE "https?:|usage limit|k-test" "$DIR/oc/$qs.quota"'
rm -f "$T/hold"/*
for qm in other stdout; do
  FAKE_QMODE=$qm oc_start "P"; qs=$SHORT; sleep 3
  check "GUARD $qm: another provider/small-agent line, or the log shape on stdout/in text, never ends a live session" \
    '[ "$(oc_field "$qs" status)" = busy ] && ! oc_quota_hit "$qs" && [ ! -e "$T/hold/opencode-go" ]'
  oc_close "$qs"
done
export COOK2_OC_BIN=$OLD_BIN
# the leader goes to Claude for the hold, then back to OpenCode
LEADER_CLAUDE_FILE=.cook2/S9/leader-claude-until; rm -f "$LEADER_CLAUDE_FILE"; WFC_FLOW=1; ORCH=opencode
orch_quota_switch opencode-go "$(( $(date +%s) + 3600 ))"
check "orch_quota_switch: the leader runs on Claude until the hold ends, the OpenCode writers/dispatch are untouched" \
  '[ "$ORCH" = claude ] && [ -s "$LEADER_CLAUDE_FILE" ] && [ "$IMPL" = opencode ]'
ORCH=opencode; orch_refresh
check "a new session before the hold ends still starts on Claude (leader opens already out of quota: no wasted start)" '[ "$ORCH" = claude ]'
printf '%s\n' '{"type":"assistant","timestamp":"2026-12-14T12:00:00Z","message":{"model":"claude-sonnet","content":[{"type":"text","text":"You have hit your usage limit; resets 8pm"}]}}' > "$T/claude.jsonl"
check "Claude model prose is not a quota signal" '! claude_quota_seen "$T/claude.jsonl" 0'
printf '%s\n' '{"type":"assistant","timestamp":"2026-12-14T12:00:01Z","isApiErrorMessage":true,"error":"rate_limit","message":{"model":"<synthetic>","content":[{"type":"text","text":"You have hit your weekly usage limit; resets 8pm"}]}}' >> "$T/claude.jsonl"
check "only a current native Claude quota error unlocks the next route" \
  'claude_quota_seen "$T/claude.jsonl" 0 && ! claude_quota_seen "$T/claude.jsonl" 9999999999'
check "when Go and Claude are limited, the leader tries OpenAI before Xingchi" \
  'orch_quota_final "$(( $(date +%s) + 1800 ))" && orch_refresh && [ "$ORCH" = opencode ] && [ "$(oc_orch_route)" = "openai gpt-6.1-sol" ]'
cp "$LEADER_CLAUDE_FILE" "$T/hold/opencode-go.quota"
cp "$LEADER_CLAUDE_FILE" "$T/hold/openai"
check "a generic OpenAI hold does not qualify the final backup" '! oc_orch_route'
cp "$T/hold/openai" "$T/hold/openai.quota"
check "the leader uses Xingchi after all earlier routes are exhausted" '[ "$(oc_orch_route)" = "xingchi gpt-6.1-sol" ]'
cp "$T/hold/openai" "$T/hold/xingchi"
check "restart with every route held cannot select the exhausted final backup" 'orch_refresh && ! oc_orch_route'
rm -f "$T/hold/openai" "$T/hold/openai.quota" "$T/hold/opencode-go.quota" "$T/hold/xingchi"
echo "$(( $(date +%s) - 5 ))" > "$LEADER_CLAUDE_QUOTA_FILE"; orch_refresh
check "if Claude resets first, the leader returns to Claude while primary OpenCode is held" '[ "$ORCH" = claude ]'
orch_quota_final "$(( $(date +%s) + 1800 ))"
echo "$(( $(date +%s) - 5 ))" > "$LEADER_CLAUDE_FILE"; ORCH=claude; orch_refresh
check "after the hold the leader goes back to OpenCode and the marker is dropped" '[ "$ORCH" = opencode ] && [ ! -e "$LEADER_CLAUDE_FILE" ]'
rm -f "$LEADER_CLAUDE_QUOTA_FILE"
echo "$(( $(date +%s) + 3600 ))" > "$T/hold/opencode-go"; ORCH=opencode; orch_refresh
check "provider already held (a phase hit the quota first): the leader stays on OpenCode with the quota_alt route (GPT Luna), not Claude" \
  '[ "$ORCH" = opencode ] && [ ! -e "$LEADER_CLAUDE_FILE" ] && [ "$(oc_orch_route)" = "openai gpt-6-luna" ]'
echo "$(( $(date +%s) + 3600 ))" > "$T/hold/openai"; ORCH=opencode; orch_refresh
check "quota_alt provider also held: the leader opens on Claude without trying OpenCode" '[ "$ORCH" = claude ] && [ -s "$LEADER_CLAUDE_FILE" ] && ! orch_quota_alt_route'
rm -f "$T/hold/openai"; WFC_FLOW=""; echo "$(( $(date +%s) + 3600 ))" > "$T/hold/opencode-go"
check "outside the wfcoc flow there is no quota_alt route (ocfull/wfoc unchanged)" '! orch_quota_alt_route'
WFC_FLOW=1; rm -f "$T/hold/opencode-go"
check "primary not held: no quota_alt route" '! orch_quota_alt_route'
WFC_FLOW=1; echo "$(( $(date +%s) + 3600 ))" > "$T/hold/opencode-go"
check "fast reviewer: OpenCode Go held -> quota_alt (GPT Luna)" '[ "$(fast_quota_alt_route opencode-go)" = "openai gpt-6-luna" ]'
echo "$(( $(date +%s) + 3600 ))" > "$T/hold/openai"
check "fast reviewer: quota_alt also held -> model unchanged" '! fast_quota_alt_route opencode-go'
rm -f "$T/hold/openai" "$T/hold/opencode-go"
check "fast reviewer: OpenCode Go not held -> model unchanged" '! fast_quota_alt_route opencode-go'
rm -f "$LEADER_CLAUDE_FILE" "$T/hold/opencode-go"; ORCH=opencode; WFC_FLOW=""; echo "$(( $(date +%s) + 3600 ))" > "$T/hold/opencode-go"; orch_refresh
check "outside the wfcoc flow the leader is not moved (ocfull stays OpenCode-only)" '[ "$ORCH" = opencode ] && [ ! -e "$LEADER_CLAUDE_FILE" ]'
rm -f "$T/hold/opencode-go"; ORCH=opencode IMPL=opencode

# A sprint leader is resumed with leader_continue (never through start_session): the route must be refreshed there too (review of #1861).
eval "$(sed -n '/^leader_plan() /,/^}/p;/^leader_continue() /,/^}/p' "$SRC/scripts/cook2-runner.sh")"
claude() { echo "claude $*" >> "$T/claude.log"; }; lock_release() { :; }
WFC_FLOW=1; ORCH=claude; SHORT=abc123; SESSION=""; : > "$T/claude.log"; echo "$(( $(date +%s) - 5 ))" > "$LEADER_CLAUDE_FILE"
leader_continue "go" >/dev/null 2>&1; lrc=$?
check "resuming the sprint leader after the hold goes back to OpenCode (fresh session), and the lingering Claude session is stopped" \
  '[ "$lrc" = 1 ] && [ "$ORCH" = opencode ] && [ -z "$SHORT" ] && grep -q "^claude stop abc123" "$T/claude.log" && grep -q "^claude rm abc123" "$T/claude.log"'
# an expired leader marker does not override a provider hold that is still running (extended by a later run)
ORCH=claude; echo "$(( $(date +%s) - 5 ))" > "$LEADER_CLAUDE_FILE"; echo "$(( $(date +%s) + 3600 ))" > "$T/hold/opencode-go"; orch_refresh
check "expired leader marker, provider still held, quota_alt free: back on OpenCode with the GPT Luna route" '[ "$ORCH" = opencode ] && [ ! -e "$LEADER_CLAUDE_FILE" ] && [ "$(oc_orch_route)" = "openai gpt-6-luna" ]'
ORCH=claude; echo "$(( $(date +%s) - 5 ))" > "$LEADER_CLAUDE_FILE"; echo "$(( $(date +%s) + 3600 ))" > "$T/hold/openai"; orch_refresh
check "expired leader marker, provider still held, quota_alt also held: stay on Claude, no wasted OpenCode start" '[ "$ORCH" = claude ] && [ -s "$LEADER_CLAUDE_FILE" ]'
rm -f "$T/hold/openai"
rm -f "$LEADER_CLAUDE_FILE" "$T/hold/opencode-go"; SHORT=""; WFC_FLOW=""
# quota is per provider: a sub-agent of the same provider on another model hits the same empty quota
export COOK2_OC_BIN="$T/fake-quota"
WFC_FLOW=1; FAKE_QMODE=submodel oc_start "P"; qs=$SHORT
check "a main-agent quota line of ANOTHER model of the same provider also ends the session" 'q_wait_idle "$qs" && oc_quota_hit "$qs"'
export COOK2_OC_BIN=$OLD_BIN; rm -f "$T/hold"/*; WFC_FLOW=""
[ "$fails" = 0 ] && echo "oc-backend.test.sh: all ok" || { echo "oc-backend.test.sh: $fails failed"; exit 1; }
