#!/usr/bin/env bash
# Tests of scripts/wfcoc/phase-wfcoc.sh --plan (the model it will give the code implementer), no Docker, no real model:
#   bash scripts/wfcoc/test_phase_wfcoc.sh   (exit 0 = pass)
set -uo pipefail
# the runner exports WFC_POLICY_FILE / WFC_PROVIDER / WFC_MODEL: these tests assert the repo policy with no owner pin
for v in ${!WFC_@}; do [ "$v" = WFC_PHASE_NESTED ] || unset "$v"; done
SRC=$(cd "$(dirname "$0")/../.." && pwd)
WRAP="$SRC/scripts/wfcoc/phase-wfcoc.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/wfcoc-phase.XXXXXX")
trap 'rm -rf "$T"' EXIT
fail=0
check() { if "$1"; then printf 'ok      %s\n' "$1"; else printf 'FAIL    %s\n' "$1"; fail=1; fi; }

cd "$T" || exit 1
mkdir -p .cook2/S9/S9-01
printf '{"complexity": "medium"}\n' > .cook2/S9/state.json
printf 'edit apps/web/src/chat/Messages.tsx\n' > .cook2/S9/S9-01/prompt-S9-01a.md
printf 'edit apps/api/src/tenant/repository.ts\n' > .cook2/S9/S9-01/prompt-S9-01b.md
plan() { COOK2_SPRINT=S9 bash "$WRAP" "$@" --plan 2>&1; }
# has_line PATTERN TEXT: whole-line match on already-captured text. Never `cmd | grep -q` (grep -q closes the pipe at the
# first match; bash printf writes one write(2) per line, so the writer gets SIGPIPE and pipefail makes rc 141, randomly).
has_line() { grep -qx -- "$1" <<<"$2" || { printf '  want line: %s\n  got:\n%s\n' "$1" "$2" >&2; return 1; }; }

t_ui_medium_deepseek() {
  local o; o=$(plan S9-01 S9-01a b) || return 1
  has_line 'opencode-go opencode deepseek-v4.1-flash' "$o" || return 1
  has_line 'claude claude sonnet' "$o" || return 1
}
t_logic_high_sonnet() {
  printf '{"complexity": "high"}\n' > .cook2/S9/state.json
  local a b
  a=$(plan S9-01 S9-01b b); local rc=$?
  printf '{"complexity": "medium"}\n' > .cook2/S9/state.json
  [ $rc -eq 0 ] || return 1
  has_line 'claude claude sonnet' "$a" || return 1
  has_line 'opencode-go opencode glm-5.3' "$a"
}
t_second_fix_round_opus() {
  echo 2 > .cook2/S9/S9-01/fix-rounds-S9-01a
  local a; a=$(plan S9-01 S9-01a b)
  rm -f .cook2/S9/S9-01/fix-rounds-S9-01a
  [ "$a" = "claude claude opus" ]
}
t_override_complexity() {
  local o; o=$(WFC_COMPLEXITY=high plan S9-01 S9-01a b) || return 1
  has_line 'claude claude sonnet' "$o"
}
t_r3_alone_keeps_policy() {
  local o; o=$(WFC_RISK=R3 plan S9-01 S9-01a b) || return 1
  has_line 'opencode-go opencode deepseek-v4.1-flash' "$o"
}
t_plan_assertions_survive_long_plan_output() {
  local rc=0
  ( plan() { printf '%s\n' 'opencode-go opencode deepseek-v4.1-flash' 'claude claude sonnet' 'opencode-go opencode glm-5.3'; seq 1 30000; }
    t_ui_medium_deepseek && t_logic_high_sonnet && t_override_complexity && t_r3_alone_keeps_policy ) || rc=1
  # guard: long output without the deepseek line must still FAIL the policy assertions
  ( plan() { printf '%s\n' 'claude claude sonnet'; seq 1 30000; }
    ! t_r3_alone_keeps_policy 2>/dev/null && ! t_ui_medium_deepseek 2>/dev/null ) || rc=1
  return $rc
}
base() { COOK2_SPRINT=S9 bash "$WRAP" "$@" --print-base 2>&1; }
t_base_dev_normalized() { [ "$(base S9-01 S9-01a b dev)" = "origin/dev" ]; }
t_base_main_normalized() { [ "$(base S9-01 S9-01a b main)" = "origin/main" ]; }
t_base_empty_is_origin_dev() { [ "$(base S9-01 S9-01a b)" = "origin/dev" ]; }
t_base_pr_branch_kept() { [ "$(base S9-01 S9-01a b origin/cook2/S15-15e-contact-sweep)" = "origin/cook2/S15-15e-contact-sweep" ]; }

# ---------------------------------------------------------------------------------------------------------------------------
# Model-recovery stage 1 (13/12/2026): the code writer must not read model prose in the phase log as a provider failure, must
# not treat a time limit as exhaustion, and must report every failed invocation to the durable Jev state (existing Store events)
# BEFORE the next candidate starts. A private copy of the wrapper runs against a fake phase.sh (no git, no verify, no model).
F="$T/fake"; mkdir -p "$F/scripts/wfcoc" "$F/scripts/workflow-stable"
cp "$WRAP" "$F/scripts/wfcoc/phase-wfcoc.sh"
for f in router.py policy.json jev-cli.py codex-worker.py jev; do ln -s "$SRC/scripts/wfcoc/$f" "$F/scripts/wfcoc/$f"; done
cat > "$F/scripts/workflow-stable/phase.sh" <<'SH'
#!/usr/bin/env bash
W=.cook2/S9/S9-01
case "${COOK2_IMPLEMENTER:-}" in
  claude|codex) log=$W/${COOK2_IMPLEMENTER}-$2.log; model=${COOK3_MODEL:-} ;;
  *) log=$W/opencode-$2.log; model=${COOK2_OC_MODEL:-} ;;
esac
if [ "${COOK2_IMPLEMENTER:-}" = codex ] && [ "${FAKE_P1:-ok}" = quota ]; then
  echo '{"type":"turn.failed","error":{"message":"Codex usage limit reached","http_status":429}}' > "$WFC_CODEX_RESULT_FILE"
  echo "phase impl=codex model=$model" >> "$MARK"
  exit 1
fi
seen=0; [ -z "${WFC_JEV_STATE_DIR:-}" ] || seen=$(python3 -I -c 'import json,sys
try: print(len(json.load(open(sys.argv[1]+"/state.json"))["events"]))
except Exception: print(0)' "$WFC_JEV_STATE_DIR")
n=$(( $(grep -c '^phase ' "$MARK" 2>/dev/null || echo 0) + 1 ))
printf 'phase n=%s impl=%s model=%s resume=%s seen=%s\n' "$n" "${COOK2_IMPLEMENTER:-}" "$model" "${COOK2_RESUME_KIND:-none}" "$seen" >> "$MARK"
if [ "$n" = 1 ]; then mode=${FAKE_P1:-ok}; else mode=${FAKE_P2:-ok}; fi
case "$mode" in
  # trusted evidence only: the wrapper's out-of-band record (opencode) or claude's own result file (claude); log prose is not
  quota) echo "opencode error: You have hit your usage limit" >> "$log"; echo "Claude usage limit reached" >> "$log"
         if [ "${COOK2_IMPLEMENTER:-}" = claude ]; then echo '{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"Claude usage limit reached"}' > "$W/claude-$2-$n.json"
         else echo '{"provider":"x","kind":"quota","http_status":429}' > "$COOK2_OC_FAILURE_FILE"; fi; exit 1 ;;
  spoof) echo "opencode error: You have hit your usage limit" >> "$log"; echo "429 Too Many Requests" >> "$log"; exit 1 ;;
  prose_fail) printf '%s\n' "model: tightened the limiter" "the rate limit test and the usage limit test both failed; 429 Too Many Requests case" "verify: 3 tests failed" >> "$log"; exit 1 ;;
  transient) echo "opencode error: 503 Service Unavailable: upstream overloaded" >> "$log"; echo "API Error: 503 Service Unavailable" >> "$log"
             echo '{"provider":"x","kind":"transient","http_status":503}' > "$COOK2_OC_FAILURE_FILE"; exit 1 ;;
  timeout_prose) printf '%s\n' "working on the usage limit and rate limit handling, 429 Too Many Requests" >> "$log"; exit 124 ;;
esac
exit 0
SH
chmod +x "$F/scripts/workflow-stable/phase.sh"
MARK="$T/phase.mark"; export MARK
mkjev() { rm -rf "$1"; mkdir -p "$1"; printf '{"schema_version":1,"mode":"%s","scopes":["model","code_model"]}\n' "${2:-active}" > "$1/config.json"; }
ev_has() { python3 -I -c 'import json,sys
s=json.load(open(sys.argv[1]+"/state.json")); p=[e["payload"] for e in s["events"].values()]
sys.exit(0 if eval(sys.argv[2]) else 1)' "$1" "$2" 2>/dev/null; }
run_phase() { rm -f "$MARK" .cook2/S9/S9-01/*.log .cook2/S9/S9-01/claude-*.json; COOK2_SPRINT=S9 bash "$F/scripts/wfcoc/phase-wfcoc.sh" S9-01 S9-01a b >/dev/null 2>&1; }
calls() { grep -c '^phase ' "$MARK" 2>/dev/null || echo 0; }

t_rec_phase_structured_quota_still_falls_back() {   # GUARD: a real quota stops the model; the next candidate continues the tree
  FAKE_P1=quota run_phase; local rc=$?
  [ $rc -eq 0 ] && [ "$(calls)" = 2 ] && grep -q 'n=1 impl=opencode model=deepseek-v4.1-flash' "$MARK" \
    && grep -q 'n=2 impl=opencode model=gpt-6-luna resume=continue' "$MARK"
}
t_rec_phase_logic_failure_with_limit_prose_does_not_switch() {   # verify/test failure of a rate-limiter task, last log lines mention limits
  FAKE_P1=prose_fail run_phase; local rc=$?
  [ $rc -eq 1 ] && [ "$(calls)" = 1 ]
}
t_rec_phase_timeout_with_limit_prose_does_not_switch() {   # a time limit never proves the provider unavailable
  FAKE_P1=timeout_prose run_phase; local rc=$?
  [ $rc -eq 124 ] && [ "$(calls)" = 1 ]
}
t_rec_phase_transient_5xx_does_not_switch_and_is_reported() {
  mkjev "$T/pj1"
  WFC_JEV_STATE_DIR="$T/pj1" FAKE_P1=transient run_phase; local rc=$?
  [ $rc -eq 1 ] && [ "$(calls)" -le 2 ] && ! grep -q 'impl=claude' "$MARK" \
    && ev_has "$T/pj1" 'any(x.get("failure_class") == "transient" and x.get("provider") == "opencode-go" and x.get("role") == "code" for x in p)'
}
t_rec_phase_enabled_quota_event_recorded_before_switch() {
  mkjev "$T/pj2"
  WFC_JEV_STATE_DIR="$T/pj2" FAKE_P1=quota run_phase; local rc=$?
  [ $rc -eq 0 ] && grep -q 'n=2 impl=opencode model=gpt-6-luna .* seen=1$' "$MARK" \
    && ev_has "$T/pj2" 'len(p) == 1 and p[0].get("failure_class") == "quota" and p[0].get("provider") == "opencode-go" and p[0].get("model") == "deepseek-v4.1-flash" and p[0].get("role") == "code" and p[0].get("attempt") == 1' \
    && ! grep -qE 'You have hit|Claude usage limit' "$T/pj2/state.json"
}
t_rec_phase_disabled_writes_no_state() {   # GUARD
  mkjev "$T/pj3" off
  WFC_JEV_STATE_DIR="$T/pj3" FAKE_P1=quota run_phase; local rc=$?
  [ $rc -eq 0 ] && [ ! -e "$T/pj3/state.json" ]
}
t_rec_phase_opus_floor_quota_stops_and_is_reported() {   # fix round 2 = Opus, never downgrade: owner needed, no other model
  mkjev "$T/pj4"; echo 2 > .cook2/S9/S9-01/fix-rounds-S9-01a
  WFC_JEV_STATE_DIR="$T/pj4" FAKE_P1=quota run_phase; local rc=$?
  rm -f .cook2/S9/S9-01/fix-rounds-S9-01a
  [ $rc -eq 3 ] && [ "$(calls)" = 1 ] && grep -q 'impl=claude model=opus' "$MARK" \
    && ev_has "$T/pj4" 'any(x.get("failure_class") == "quota" and x.get("model") == "opus" and x.get("never_downgrade") is True for x in p)'
}
t_rec_phase_user_pin_quota_stops_and_is_reported() {
  mkjev "$T/pj5"
  WFC_PROVIDER=claude WFC_MODEL=sonnet WFC_JEV_STATE_DIR="$T/pj5" FAKE_P1=quota run_phase; local rc=$?
  [ $rc -eq 1 ] && [ "$(calls)" = 1 ] && ev_has "$T/pj5" 'any(x.get("failure_class") == "quota" and x.get("model") == "sonnet" for x in p)'
}

t_rec_phase_log_prose_without_a_record_is_not_quota() {   # "opencode error: ... usage limit" printed by the model is spoofable
  mkjev "$T/pj6"
  WFC_JEV_STATE_DIR="$T/pj6" FAKE_P1=spoof run_phase; local rc=$?
  [ $rc -eq 1 ] && [ "$(calls)" = 1 ] && ev_has "$T/pj6" 'len(p) == 1 and p[0].get("failure_class") == "execution"'
}
t_rec_phase_report_failure_blocks_the_switch() {   # fail closed
  mkjev "$T/pj7"; mkdir "$T/pj7/state.json"
  WFC_JEV_STATE_DIR="$T/pj7" FAKE_P1=quota run_phase; local rc=$?
  [ $rc -eq 70 ] && [ "$(calls)" = 1 ]
}
t_rec_phase_exhausted_primary_is_skipped() {
  mkjev "$T/pj8"
  python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from jev import availability as a
a.record(sys.argv[2], "pre", 1, {"provider":"opencode-go","backend":"opencode","model":"deepseek-v4.1-flash","role":"code","failure_class":"quota","reason":"usage_limit"})' "$SRC/scripts/wfcoc" "$T/pj8" || return 1
  WFC_JEV_STATE_DIR="$T/pj8" run_phase; local rc=$?
  [ $rc -eq 0 ] && [ "$(calls)" = 1 ] && grep -q 'n=1 impl=opencode model=gpt-6-luna' "$MARK"
}
t_rec_phase_all_unavailable_starts_nothing() {
  mkjev "$T/pj9"
  python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from jev import availability as a
for i,(p,b,m) in enumerate((("opencode-go","opencode","deepseek-v4.1-flash"),("claude","claude","sonnet"),("openai","opencode","gpt-6-luna"),("xingchi","opencode","gpt-6.1-sol")),1):
    a.record(sys.argv[2], "pre", i, {"provider":p,"backend":b,"model":m,"role":"code","failure_class":"quota","reason":"usage_limit"})' "$SRC/scripts/wfcoc" "$T/pj9" || return 1
  WFC_JEV_STATE_DIR="$T/pj9" run_phase; local rc=$?
  [ $rc -eq 1 ] && [ ! -e "$MARK" ]
}

t_rec_phase_codex_route_has_typed_quota() {
  mkjev "$T/p-codex"
  WFC_PROVIDER=codex WFC_MODEL=gpt-6.2-sol WFC_JEV_STATE_DIR="$T/p-codex" FAKE_P1=quota run_phase
  local rc=$?
  [ "$rc" -eq 1 ] && grep -q 'impl=codex model=gpt-6.2-sol' "$MARK" \
    && ev_has "$T/p-codex" 'any(e["backend"] == "codex" and e["reason"] == "usage_limit" for e in p)'
}
check t_rec_phase_codex_route_has_typed_quota

# ---------------------------------------------------------------------------------------------------------------------------
# Jev key propagation (15/12/2026): dispatch/phase pass the stored Jev key file to jev-cli resolve per call (like the runner
# does for the controller) so model assessment works; the writer process must still receive neither the key nor its file.
FKEY="$T/fakekey"; mkdir -p "$FKEY/scripts/wfcoc" "$FKEY/scripts/workflow-stable"
cp "$WRAP" "$FKEY/scripts/wfcoc/phase-wfcoc.sh"
for f in router.py policy.json codex-worker.py jev; do ln -s "$SRC/scripts/wfcoc/$f" "$FKEY/scripts/wfcoc/$f"; done
cat > "$FKEY/scripts/wfcoc/jev-cli.py" <<'PY'
import json, os
open(os.environ['KEY_SEEN'], 'w').write(os.environ.get('TYPESAFE_API_KEY_FILE', ''))
print(json.dumps({"provider": "opencode-go", "model": "deepseek-v4.1-flash", "backend": "opencode",
                  "effort": None, "max_budget_usd": None, "timeout_s": 30, "fallback": [], "never_downgrade": False,
                  "availability": {"all_unavailable": False, "skipped": []}}))
PY
cat > "$FKEY/scripts/workflow-stable/phase.sh" <<'SH'
#!/usr/bin/env bash
printf '%s|%s\n' "${TYPESAFE_API_KEY:-}" "${TYPESAFE_API_KEY_FILE:-}" > "$KEY_MODEL_SEEN"
exit 0
SH
chmod +x "$FKEY/scripts/workflow-stable/phase.sh"

t_jev_key_file_reaches_phase_resolve_not_the_writer() {
  local home="$T/keyphasehome" seen="$T/keyphase-seen" modelseen="$T/keyphase-model"
  rm -rf "$home" "$seen" "$modelseen"; mkdir -p "$home/.config/spamkt"
  printf 'export TYPESAFE_API_KEY="fixture-not-a-key"\n' > "$home/.config/spamkt/jev.env"; chmod 600 "$home/.config/spamkt/jev.env"
  HOME="$home" KEY_SEEN="$seen" KEY_MODEL_SEEN="$modelseen" WFC_PROVIDER=opencode-go WFC_MODEL=deepseek-v4.1-flash \
    COOK2_SPRINT=S9 bash "$FKEY/scripts/wfcoc/phase-wfcoc.sh" S9-01 S9-01a b >/dev/null 2>&1 || return 1
  [ "$(cat "$seen" 2>/dev/null)" = "$home/.config/spamkt/jev.env" ] && [ "$(cat "$modelseen" 2>/dev/null)" = "|" ]
}
t_jev_key_file_override_reaches_phase_and_is_hidden_from_the_writer() {
  local kf="$T/phase-custom-jev.env" seen="$T/keyphase-seen2" modelseen="$T/keyphase-model2" home="$T/keyphasehome2"
  rm -rf "$home" "$seen" "$modelseen"; mkdir -p "$home"
  printf 'export TYPESAFE_API_KEY="fixture-not-a-key"\n' > "$kf"; chmod 600 "$kf"
  HOME="$home" TYPESAFE_API_KEY_FILE="$kf" KEY_SEEN="$seen" KEY_MODEL_SEEN="$modelseen" \
    WFC_PROVIDER=opencode-go WFC_MODEL=deepseek-v4.1-flash COOK2_SPRINT=S9 \
    bash "$FKEY/scripts/wfcoc/phase-wfcoc.sh" S9-01 S9-01a b >/dev/null 2>&1 || return 1
  [ "$(cat "$seen" 2>/dev/null)" = "$kf" ] && [ "$(cat "$modelseen" 2>/dev/null)" = "|" ]
}

check t_ui_medium_deepseek
check t_logic_high_sonnet
check t_second_fix_round_opus
check t_override_complexity
check t_r3_alone_keeps_policy
check t_plan_assertions_survive_long_plan_output
check t_base_dev_normalized
check t_base_main_normalized
check t_base_empty_is_origin_dev
check t_base_pr_branch_kept

check t_rec_phase_structured_quota_still_falls_back
check t_rec_phase_logic_failure_with_limit_prose_does_not_switch
check t_rec_phase_timeout_with_limit_prose_does_not_switch
check t_rec_phase_transient_5xx_does_not_switch_and_is_reported
check t_rec_phase_enabled_quota_event_recorded_before_switch
check t_rec_phase_disabled_writes_no_state
check t_rec_phase_opus_floor_quota_stops_and_is_reported
check t_rec_phase_user_pin_quota_stops_and_is_reported
check t_rec_phase_log_prose_without_a_record_is_not_quota
check t_rec_phase_report_failure_blocks_the_switch
check t_rec_phase_exhausted_primary_is_skipped
check t_rec_phase_all_unavailable_starts_nothing
check t_jev_key_file_reaches_phase_resolve_not_the_writer
check t_jev_key_file_override_reaches_phase_and_is_hidden_from_the_writer

t_ambient_runner_env_ignored() {   # the runner exports WFC_POLICY_FILE / WFC_PROVIDER / WFC_MODEL to the gate that runs this file
  [ -z "${WFC_PHASE_NESTED:-}" ] || return 0   # the nested run below: skip, avoids recursion
  WFC_PHASE_NESTED=1 WFC_POLICY_FILE="$T/none.json" WFC_PROVIDER=claude WFC_MODEL=sonnet \
    bash "$SRC/scripts/wfcoc/test_phase_wfcoc.sh" >"$T/nested.out" 2>&1 && ! grep -q '^FAIL' "$T/nested.out"
}
check t_ambient_runner_env_ignored

[ "$fail" = 0 ] && echo "PASS" || { echo "FAIL"; exit 1; }
