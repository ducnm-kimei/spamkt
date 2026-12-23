#!/usr/bin/env bash
# Tests of scripts/wfcoc/dispatch.sh with fake `claude` and `opencode.sh` binaries (no Docker, no real model):
#   bash scripts/wfcoc/test_dispatch.sh   (exit 0 = pass)
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
bound() { # $1 seconds, then a command: GNU timeout with --foreground -k 3, else perl alarm (macOS has no GNU timeout)
  local s=$1; shift
  if command -v timeout >/dev/null 2>&1; then timeout --foreground -k 3 "$s" "$@"
  else perl -e 'alarm shift; exec @ARGV or exit 127' "$s" "$@"; fi
}
DISPATCH="$SRC/scripts/wfcoc/dispatch.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/wfcoc-dispatch.XXXXXX")
trap 'rm -rf "$T"' EXIT
fail=0
check() { if "$1"; then printf 'ok      %s\n' "$1"; else printf 'FAIL    %s\n' "$1"; fail=1; fi; }

MARK="$T/mark"; export MARK
# The assertions below are written against the repo scripts/wfcoc/policy.json with no owner pin; the runner exports
# WFC_POLICY_FILE / WFC_PROVIDER / WFC_MODEL to its own sessions, so no ambient WFC_* may leak in (test_router.py does the same).
for v in ${!WFC_@}; do [ "$v" = WFC_DISPATCH_NESTED ] || unset "$v"; done
WFC_CLAUDE_BIN="$T/fake-claude"; WFC_OPENCODE_SH="$T/fake-opencode.sh"; WFC_OC_AUTH="$T/none.json"
export WFC_CLAUDE_BIN WFC_OPENCODE_SH WFC_OC_AUTH

cat > "$WFC_CLAUDE_BIN" <<'SH'
#!/usr/bin/env bash
printf 'claude %s\n' "$*" >> "$MARK"
# claude -p --output-format json reports its own API failure in the final result object (stdout): the only trusted evidence
if [ "${FAKE_CLAUDE:-0}" = quota ]; then echo '{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"Claude usage limit reached; resets 3pm (Asia/Saigon)"}'; exit 1; fi
if [ "${FAKE_CLAUDE:-0}" = edit ]; then echo "edited by reviewer" >> tracked.txt; fi
exit "${FAKE_CLAUDE_RC:-0}"
SH
cat > "$WFC_OPENCODE_SH" <<'SH'
#!/usr/bin/env bash
printf 'opencode %s\n' "$*" >> "$MARK"
# the wrapper's out-of-band failure record (COOK2_OC_FAILURE_FILE) is the only trusted evidence; its human log lines are not
if [ "${FAKE_OC:-0}" = quota ]; then echo "opencode error: usage limit" >&2; [ -z "${COOK2_OC_FAILURE_FILE:-}" ] || echo '{"provider":"x","kind":"quota","http_status":429}' >> "$COOK2_OC_FAILURE_FILE"; exit 1; fi
if [ "${FAKE_OC:-0}" = answer ]; then echo '{"verdict":"approve"}'; [ -z "${COOK2_OC_RESULT_FILE:-}" ] || printf '{"verdict":"approve"}' > "$COOK2_OC_RESULT_FILE"; exit 0; fi
if [ "${FAKE_OC:-0}" = write ]; then mkdir -p "$WFC_OUT"; echo "plan" > "$WFC_OUT/plan.md"; echo "{}" > "$WFC_OUT/state.json"; fi
exit "${FAKE_OC_RC:-0}"
SH
chmod +x "$WFC_CLAUDE_BIN" "$WFC_OPENCODE_SH"
cd "$T" || exit 1
git init -q . && git config user.email t@example.invalid && git config user.name t
echo base > tracked.txt && git add tracked.txt && git commit -qm init

t_dry() {
  "$DISPATCH" code --complexity low --area logic --prompt x --dry-run >"$T/out" 2>&1 \
    && grep -q 'opencode-go opencode deepseek-v4.1-flash' "$T/out" \
    && grep -q 'claude claude sonnet' "$T/out"
}
t_claude_ok() {
  rm -f "$MARK"
  "$DISPATCH" brainstorm --complexity medium --prompt x --log "$T/log1" >/dev/null 2>&1 || return 1
  grep -q '^claude ' "$MARK" && grep -q -- '--model sonnet' "$MARK" && ! grep -q '^opencode' "$MARK"
}
t_fallback() {
  rm -f "$MARK"
  FAKE_CLAUDE=quota "$DISPATCH" brainstorm --complexity medium --prompt x --log "$T/log2" >/dev/null 2>&1 || return 1
  grep -q '^claude ' "$MARK" && grep -q -- '--model sonnet' "$MARK" && grep -q '^opencode' "$MARK" && grep -qi 'fallback' "$T/log2"
}
t_never_downgrade() {
  rm -f "$MARK"
  FAKE_CLAUDE=quota "$DISPATCH" review_pinned --prompt x --log "$T/log3" >/dev/null 2>&1
  [ $? -eq 3 ] && grep -q '^claude ' "$MARK" && grep -q -- '--model opus' "$MARK" && ! grep -q '^opencode' "$MARK"
}
t_ambient_policy_file_ignored() {   # exported WFC_POLICY_FILE / WFC_PROVIDER / WFC_MODEL (the runner does) must not change what these tests assert
  [ -z "${WFC_DISPATCH_NESTED:-}" ] || return 0   # the nested run below: skip, avoids recursion
  python3 - "$SRC/scripts/wfcoc/policy.json" "$T/hostile-policy.json" <<'PYX' || return 1
import json, sys
p = json.load(open(sys.argv[1]))
p["roles"]["review_pinned"]["default"] = ["claude", "sonnet"]
json.dump(p, open(sys.argv[2], "w"))
PYX
  WFC_DISPATCH_NESTED=1 WFC_POLICY_FILE="$T/hostile-policy.json" WFC_PROVIDER=claude WFC_MODEL=sonnet \
    bash "$SRC/scripts/wfcoc/test_dispatch.sh" >"$T/nested.out" 2>&1 \
    && ! grep -q '^FAIL' "$T/nested.out"
}
t_opencode_answer_is_a_native_result() {   # the Jev parsers read only {"type":"result"} lines
  FAKE_OC=answer "$DISPATCH" orchestrate --prompt x --log "$T/log-answer" >/dev/null 2>&1 || return 1
  python3 -c 'import json,sys
r=[]
for l in open(sys.argv[1]):
    try: o=json.loads(l)
    except ValueError: continue
    if isinstance(o,dict) and o.get("type")=="result": r.append((o.get("is_error"),o.get("result")))
sys.exit(r != [(False, chr(123)+chr(34)+"verdict"+chr(34)+":"+chr(34)+"approve"+chr(34)+chr(125))])' "$T/log-answer"
}
t_orchestrate() {
  rm -f "$MARK"
  "$DISPATCH" orchestrate --prompt x --log "$T/log4" >/dev/null 2>&1 || return 1
  grep -q '^opencode' "$MARK" && ! grep -q '^claude' "$MARK"
}
t_missing_prompt() {
  "$DISPATCH" brainstorm --complexity medium >/dev/null 2>&1
  [ $? -eq 2 ]
}
t_real_failure_not_retried() {
  rm -f "$MARK"
  FAKE_CLAUDE_RC=9 "$DISPATCH" brainstorm --complexity medium --prompt x --log "$T/log5" >/dev/null 2>&1
  [ $? -eq 9 ] && grep -q '^claude ' "$MARK" && grep -q -- '--model sonnet' "$MARK" && ! grep -q '^opencode' "$MARK"
}
t_artifacts_copied_from_opencode() {
  rm -rf "$T/dest" "$T/.wfcoc"
  FAKE_OC=write "$DISPATCH" code --complexity low --area logic --prompt x --artifacts "$T/dest" --log "$T/log6" >/dev/null 2>&1 || return 1
  [ -f "$T/dest/plan.md" ] && [ ! -f "$T/dest/state.json" ] && [ -z "$(ls -A "$T/.wfcoc" 2>/dev/null)" ]
}
t_artifacts_cleaned_on_failure() {
  rm -rf "$T/dest" "$T/.wfcoc"
  FAKE_CLAUDE_RC=9 "$DISPATCH" code --complexity high --area logic --prompt x --artifacts "$T/dest" --log "$T/log7" >/dev/null 2>&1
  [ $? -eq 9 ] && [ -z "$(ls -A "$T/.wfcoc" 2>/dev/null)" ]
}
t_review_isolated() {
  rm -f "$MARK"
  local before; before=$(cat "$T/tracked.txt")
  FAKE_CLAUDE=edit "$DISPATCH" review --risk R1 --prompt x --log "$T/log8" >/dev/null 2>&1 || return 1
  [ "$(cat "$T/tracked.txt")" = "$before" ] && ! git -C "$T" worktree list | grep -q 'wfcoc-review'
}
t_log_dir_created() {
  rm -rf "$T/newdir"
  "$DISPATCH" orchestrate --prompt x --log "$T/newdir/log9" >/dev/null 2>&1 && [ -f "$T/newdir/log9" ]
}

# ---------------------------------------------------------------------------------------------------------------------------
# Model-recovery stage 1 (13/12/2026). Failure classification must come from structured evidence of the CURRENT attempt, never
# from model prose in the log tail; every invocation failure is reported to the durable Jev state (existing Store events) BEFORE
# the next candidate starts, when Jev is enabled; pins/floors are honoured; timeouts never prove a provider unavailable.
# A bounded real process stays alive after its terminal error (Go weekly quota) and must be classified, reaped and recorded.
RC="$T/claude-r"; RO="$T/oc-r.sh"; RPIDS="$T/r.pids"; export RPIDS
cat > "$RC" <<'SH'
#!/usr/bin/env bash
seen=0; [ -z "${JEV_STATE:-}" ] || seen=$(python3 -I -c 'import json,sys
try: print(len(json.load(open(sys.argv[1]+"/state.json"))["events"]))
except Exception: print(0)' "$JEV_STATE")
printf 'claude seen=%s %s\n' "$seen" "$*" >> "$MARK"
case "${FAKE_C:-ok}" in
  prose_ok) echo '{"type":"result","subtype":"success","is_error":false,"result":"Reviewed the limiter: usage limit and rate limit tests added; 429 Too Many Requests is handled"}'; exit 0 ;;
  logic_fail) echo '{"type":"result","subtype":"success","is_error":false,"result":"verify failed: rate limit tests red, usage limit 429 case missing"}'; exit 1 ;;
  quota_json) echo '{"type":"result","subtype":"success","is_error":true,"api_error_status":429,"result":"You have hit your usage limit; resets 3pm"}'; exit 1 ;;
  transient) echo '{"type":"result","subtype":"success","is_error":true,"api_error_status":503,"result":"API Error: 503 Service Unavailable"}'; exit 1 ;;
  timeout_prose) echo "working on the rate limit and usage limit tests, 429 Too Many Requests"; exec sleep 30 ;;
esac
exit 0
SH
cat > "$RO" <<'SH'
#!/usr/bin/env bash
seen=0; [ -z "${JEV_STATE:-}" ] || seen=$(python3 -I -c 'import json,sys
try: print(len(json.load(open(sys.argv[1]+"/state.json"))["events"]))
except Exception: print(0)' "$JEV_STATE")
printf 'opencode model=%s provider=%s seen=%s\n' "${COOK2_OC_MODEL:-}" "${COOK2_OC_PROVIDER:-}" "$seen" >> "$MARK"
if [ "${FAKE_O:-ok}" = xingchi_only ]; then
  if [ "$COOK2_OC_PROVIDER" = xingchi ]; then
    [ "$COOK2_OC_MODEL" = gpt-6.1-sol ] && [ "${THIRDPARTY_API_KEY:-}" = fixture-xingchi ] && [ -z "${OC_PROVIDER_KEY:-}" ]; exit $?
  fi
  [ "${THIRDPARTY_API_KEY:-}" != fixture-xingchi ] || exit 8
  FAKE_O=quota
fi
[ "${FAKE_O:-ok}" = quota ] && { echo "opencode error: You have hit your usage limit" >&2; [ -z "${COOK2_OC_FAILURE_FILE:-}" ] || echo '{"provider":"x","kind":"quota","http_status":429}' >> "$COOK2_OC_FAILURE_FILE"; exit 1; }
[ "${FAKE_O:-ok}" = spoof ] && { echo "opencode error: You have hit your usage limit"; echo "429 usage limit"; exit 1; }   # log prose only: no wrapper record
exit 0
SH
chmod +x "$RC" "$RO"
mkjev() { rm -rf "$1"; mkdir -p "$1"; printf '{"schema_version":1,"mode":"%s","scopes":["model","code_model"]}\n' "${2:-active}" > "$1/config.json"; }
ev_has() { python3 -I -c 'import json,sys
s=json.load(open(sys.argv[1]+"/state.json")); p=[e["payload"] for e in s["events"].values()]
sys.exit(0 if eval(sys.argv[2]) else 1)' "$1" "$2" 2>/dev/null; }
ev_count() { python3 -I -c 'import json,sys
try: print(len(json.load(open(sys.argv[1]+"/state.json"))["events"]))
except Exception: print(0)' "$1"; }
rcls() { python3 -I -c 'import json,sys,glob
r=sorted((json.load(open(f)) for f in glob.glob(sys.argv[1]+"/*.json")), key=lambda x:x["attempt"])
print(" ".join(x["failure_class"] for x in r))' "$1" 2>/dev/null; }
disp() { # env prefix via caller; fakes for this section
  WFC_CLAUDE_BIN="$RC" WFC_OPENCODE_SH="$RO" "$DISPATCH" "$@"; }
no_oc() { ! grep -q '^opencode' "$MARK"; }
n_claude() { grep -c '^claude ' "$MARK"; }

t_rec_success_with_limit_prose_is_not_quota() {   # a review of a rate limiter mentions limits; exit 0 is success, one run only
  rm -f "$MARK"; rm -rf "$T/rr1"
  FAKE_C=prose_ok disp brainstorm --complexity medium --prompt x --log "$T/rlog1" --receipts "$T/rr1" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 0 ] && [ "$(n_claude)" = 1 ] && no_oc && [ "$(rcls "$T/rr1")" = success ]
}
t_rec_logic_failure_with_limit_prose_is_not_quota() {   # test failure whose log mentions 429/usage limit: no provider switch
  rm -f "$MARK"; rm -rf "$T/rr2"
  FAKE_C=logic_fail disp brainstorm --complexity medium --prompt x --log "$T/rlog2" --receipts "$T/rr2" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 1 ] && [ "$(n_claude)" = 1 ] && no_oc && [ "$(rcls "$T/rr2")" = execution ]
}
t_receipts_default_beside_a_cook2_log() {   # a leader gives --log .cook2/<target>/..., no COOK2_SPRINT and no --receipts
  rm -f "$MARK"; rm -rf "$T/proj"; mkdir -p "$T/proj/.cook2/S22-01"
  FAKE_C=prose_ok disp brainstorm --complexity medium --prompt x --log "$T/proj/.cook2/S22-01/wfcoc-brainstorm.log" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 0 ] && [ "$(rcls "$T/proj/.cook2/S22-01/usage-receipts")" = success ]
}
t_receipts_not_invented_for_a_plain_log() {   # a log outside any .cook2/<target>/ directory keeps accounting off
  rm -f "$MARK"; rm -rf "$T/plain"; mkdir -p "$T/plain"
  FAKE_C=prose_ok disp brainstorm --complexity medium --prompt x --log "$T/plain/wfcoc.log" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 0 ] && [ ! -e "$T/plain/usage-receipts" ]
}
t_rec_structured_quota_json_still_falls_back() {   # GUARD: claude's own result line is trusted structured evidence
  rm -f "$MARK"; rm -rf "$T/rr3"
  FAKE_C=quota_json disp brainstorm --complexity medium --prompt x --log "$T/rlog3" --receipts "$T/rr3" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 0 ] && [ "$(n_claude)" = 1 ] && grep -q '^opencode' "$MARK" && [ "$(rcls "$T/rr3")" = "quota success" ]
}
t_rec_transient_5xx_is_its_own_class_and_reported() {
  rm -f "$MARK"; rm -rf "$T/rr4"; mkjev "$T/js4"
  FAKE_C=transient disp brainstorm --complexity medium --prompt PRIVATE_PROMPT_DO_NOT_COPY --log "$T/rlog4" --receipts "$T/rr4" --jev-state "$T/js4" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 1 ] && no_oc && [ "$(n_claude)" -le 2 ] && [ "$(rcls "$T/rr4" | awk '{print $1}')" = transient ] \
    && ev_has "$T/js4" 'any(x.get("failure_class") == "transient" and x.get("provider") == "claude" and x.get("model") == "sonnet" and x.get("role") == "brainstorm" for x in p)'
}
t_rec_timeout_never_proves_unavailable() {   # prose with limit words, then the time limit: reconcile, never switch
  rm -f "$MARK"; rm -rf "$T/rr5"; mkjev "$T/js5"
  WFC_TIMEOUT=2 FAKE_C=timeout_prose disp code --complexity high --area logic --prompt x --log "$T/rlog5" --receipts "$T/rr5" --jev-state "$T/js5" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 124 ] && no_oc && [ "$(n_claude)" = 1 ] && [ "$(rcls "$T/rr5")" = timeout ] \
    && ev_has "$T/js5" 'any(x.get("failure_class") == "timeout" and x.get("reconcile_required") is True and x.get("role") == "code" for x in p)'
}
t_rec_enabled_quota_event_recorded_before_switch() {
  rm -f "$MARK"; rm -rf "$T/rr6"; mkjev "$T/js6"
  JEV_STATE="$T/js6" FAKE_C=quota_json disp brainstorm --complexity medium --prompt PRIVATE_PROMPT_DO_NOT_COPY --log "$T/rlog6" --receipts "$T/rr6" --jev-state "$T/js6" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 0 ] && grep -q '^opencode .* seen=1$' "$MARK" \
    && ev_has "$T/js6" 'len(p) == 1 and p[0].get("failure_class") == "quota" and p[0].get("provider") == "claude" and p[0].get("model") == "sonnet" and p[0].get("role") == "brainstorm" and p[0].get("attempt") == 1' \
    && ! grep -qE 'PRIVATE_PROMPT|resets|hit your' "$T/js6/state.json" \
    && python3 -I -c 'import json,sys; s=json.load(open(sys.argv[1])); assert s["schema_version"] == 1 and isinstance(s["events"], dict) and not s.get("cases")' "$T/js6/state.json"
}
t_rec_disabled_writes_no_state() {   # GUARD: default off = no durable side effect
  rm -f "$MARK"; mkjev "$T/js7" off
  FAKE_C=quota_json disp brainstorm --complexity medium --prompt x --log "$T/rlog7" --jev-state "$T/js7" >/dev/null 2>&1; local rc=$?
  FAKE_C=quota_json disp brainstorm --complexity medium --prompt x --log "$T/rlog7" >/dev/null 2>&1
  [ $rc -eq 0 ] && [ ! -e "$T/js7/state.json" ]
}
t_rec_enabled_never_downgrade_reported_without_switch() {
  rm -f "$MARK"; mkjev "$T/js8"
  FAKE_C=quota_json disp review_pinned --prompt x --log "$T/rlog8" --jev-state "$T/js8" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 3 ] && no_oc && ev_has "$T/js8" 'any(x.get("failure_class") == "quota" and x.get("model") == "opus" and x.get("never_downgrade") is True for x in p)'
}
t_rec_enabled_user_pin_reported_without_switch() {
  rm -f "$MARK"; mkjev "$T/js9"
  WFC_PROVIDER=claude WFC_MODEL=sonnet FAKE_C=quota_json disp brainstorm --complexity medium --prompt x --log "$T/rlog9" --jev-state "$T/js9" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 1 ] && no_oc && [ "$(n_claude)" = 1 ] && ev_has "$T/js9" 'any(x.get("failure_class") == "quota" and x.get("model") == "sonnet" for x in p)'
}
t_rec_all_candidates_exhausted_reports_xingchi_last() {
  rm -f "$MARK"; mkjev "$T/js10"
  JEV_STATE="$T/js10" FAKE_O=quota FAKE_C=quota_json disp code --complexity low --area logic --prompt x --log "$T/rlog10" --jev-state "$T/js10" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 1 ] && [ "$(ev_count "$T/js10")" = 4 ] \
    && ev_has "$T/js10" 'sorted((x.get("provider"), x.get("attempt")) for x in p) == [("claude", 3), ("openai", 2), ("opencode-go", 1), ("xingchi", 4)]' \
    && grep -q '^opencode .*provider=openai seen=1$' "$MARK" && grep -q '^claude seen=2 ' "$MARK" || return 1
}
t_rec_xingchi_uses_its_own_key_after_other_candidates_exhaust() {
  rm -f "$MARK"
  printf '%s\n' 'THIRDPARTY_API_KEY=fixture-xingchi' > "$T/reserve.env"
  COOK2_OC_ENV="$T/reserve.env" OC_PROVIDER_KEY=unrelated-key COOK2_OC_KEY_ENV=OC_PROVIDER_KEY \
    FAKE_O=xingchi_only FAKE_C=quota_json disp code --complexity low --area logic --prompt x --log "$T/reserve.log" >/dev/null 2>&1 \
    && [ "$(tail -1 "$MARK")" = 'opencode model=gpt-6.1-sol provider=xingchi seen=0' ]
}
t_rec_cached_assessment_fallback_costs_no_new_jev_request() {
  rm -f "$MARK"; mkjev "$T/js11"
  PYTHONPATH="$SRC/scripts/wfcoc" python3 -I -c 'import json,sys; sys.path.insert(0, sys.argv[1]); from jev.routing import policy_hash
p=json.load(open(sys.argv[1]+"/policy.json"))
json.dump({"schema_version":1,"mode":"active","task_id":"S1-01","stage":"code","profile_id":"go_glm53","suitability":{"complexity":"medium","risk":None,"area":None},"scope_hash":"a"*64,"policy_hash":policy_hash(p)}, open(sys.argv[2],"w"))' "$SRC/scripts/wfcoc" "$T/assess11.json" || return 1
  WFC_JEV_MODE=active JEV_STATE="$T/js11" FAKE_O=quota disp code --complexity medium --prompt x --log "$T/rlog11" --task S1-01 --assessment "$T/assess11.json" --scope-hash "$(printf 'a%.0s' $(seq 64))" --jev-state "$T/js11" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 0 ] && grep -q 'opencode model=glm-5.3' "$MARK" && grep -q '^claude .*--model sonnet' "$MARK" \
    && [ ! -d "$T/js11/requests" ] && [ ! -d "$T/js11/assessments" ] \
    && ev_has "$T/js11" 'any(x.get("failure_class") == "quota" and x.get("provider") == "opencode-go" and x.get("model") == "glm-5.3" and x.get("role") == "code" for x in p)'
}
t_rec_opencode_log_prose_without_a_wrapper_record_is_not_quota() {   # a model line "opencode error: ... usage limit" is spoofable
  rm -f "$MARK"; rm -rf "$T/rr13"; mkjev "$T/js13"
  FAKE_O=spoof disp code --complexity low --area logic --prompt x --log "$T/rlog13" --receipts "$T/rr13" --jev-state "$T/js13" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 1 ] && [ "$(grep -c '^opencode' "$MARK")" = 1 ] && ! grep -q '^claude ' "$MARK" && [ "$(rcls "$T/rr13")" = execution ] \
    && ev_has "$T/js13" 'len(p) == 1 and p[0].get("failure_class") == "execution"'
}
t_rec_report_failure_blocks_the_switch_when_enabled() {   # fail closed: a durable report that cannot be written stops before any switch
  rm -f "$MARK"; mkjev "$T/js14"; rm -f "$T/js14/state.json"; mkdir "$T/js14/state.json"   # a directory where the state file belongs
  FAKE_C=quota_json disp brainstorm --complexity medium --prompt x --log "$T/rlog14" --jev-state "$T/js14" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 70 ] && no_oc && [ "$(n_claude)" = 1 ]
}
t_rec_all_unavailable_reported_route_is_not_reattempted() {   # facts already recorded for every ordinary candidate: no model starts
  rm -f "$MARK"; mkjev "$T/js15"
  python3 -I -c 'import sys,time; sys.path.insert(0, sys.argv[1]); from jev import availability as a
for i,(p,b,m) in enumerate((("opencode-go","opencode","deepseek-v4.1-flash"),("claude","claude","sonnet"),("openai","opencode","gpt-6-luna"),("xingchi","opencode","gpt-6.1-sol")),1):
    a.record(sys.argv[2], "pre", i, {"provider":p,"backend":b,"model":m,"role":"code","failure_class":"quota","reason":"usage_limit"})' "$SRC/scripts/wfcoc" "$T/js15" || return 1
  disp code --complexity low --area logic --prompt x --log "$T/rlog15" --jev-state "$T/js15" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 1 ] && [ ! -e "$MARK" ] && grep -q 'reported out of usage' "$T/rlog15"
}
t_rec_exhausted_primary_is_skipped_without_trying_it() {
  rm -f "$MARK"; mkjev "$T/js16"
  python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); from jev import availability as a
a.record(sys.argv[2], "pre", 1, {"provider":"opencode-go","backend":"opencode","model":"deepseek-v4.1-flash","role":"code","failure_class":"quota","reason":"usage_limit"})' "$SRC/scripts/wfcoc" "$T/js16" || return 1
  disp code --complexity low --area logic --prompt x --log "$T/rlog16" --jev-state "$T/js16" >/dev/null 2>&1; local rc=$?
  [ $rc -eq 0 ] && grep -q '^opencode .*provider=openai ' "$MARK" && ! grep -q 'provider=opencode-go' "$MARK" && [ "$(n_claude)" = 0 ]
}
t_rec_alive_terminal_error_with_the_real_wrapper() {   # real opencode.sh + a bounded fake CLI that prints its quota error and stays alive
  rm -f "$MARK" "$RPIDS"; rm -rf "$T/rr12" "$T/alivebin" "$T/hold12"; mkdir -p "$T/alivebin"; mkjev "$T/js12"; : > "$RPIDS"
  cat > "$T/alivebin/opencode" <<'SH'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo 1.19.6; exit 0; }
echo $$ >> "$RPIDS"; sleep 90 & echo $! >> "$RPIDS"; kid=$!
echo partial > partial.txt
echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"id":"stp1","cost":0,"tokens":{"input":5,"output":2,"reasoning":0,"cache":{"read":0,"write":0}}}}'
echo '{"type":"error","error":{"data":{"message":"You have hit your weekly usage limit"}}}'
wait "$kid"
SH
  chmod +x "$T/alivebin/opencode"; printf '{"opencode-go":{"type":"api","key":"fixture-key"},"openai":{"type":"api","key":"fixture-key"}}' > "$T/auth12.json"
  local t0 rc; t0=$(date +%s); rm -f "$T/partial.txt"
  PATH="$T/alivebin:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold12" COOK2_OC_KILL_GRACE=2 COOK2_OC_ENV_PASS="RPIDS" WFC_OC_AUTH="$T/auth12.json" WFC_TIMEOUT=25 \
    WFC_CLAUDE_BIN="$RC" bound 45 env -u WFC_OPENCODE_SH "$DISPATCH" code --complexity low --area logic --prompt PRIVATE_PROMPT_DO_NOT_COPY \
    --log "$T/rlog12" --receipts "$T/rr12" --jev-state "$T/js12" >/dev/null 2>&1; rc=$?
  local el=$(( $(date +%s) - t0 )) leaked=0 p
  sleep 1; for p in $(cat "$RPIDS"); do kill -0 "$p" 2>/dev/null && { leaked=1; kill -KILL "$p" 2>/dev/null; }; done   # fixture-owned pids only
  [ $rc -eq 0 ] && [ "$el" -lt 15 ] && [ "$leaked" = 0 ] && [ "$(n_claude)" = 1 ] && [ "$(rcls "$T/rr12")" = "quota quota success" ] \
    && grep -q '^session id: ses_alive12345$' "$T/rlog12" && [ -e "$T/partial.txt" ] \
    && python3 -I -c 'import json,glob,sys
r=sorted((json.load(open(f)) for f in glob.glob(sys.argv[1]+"/*.json")), key=lambda x:x["attempt"])
sys.exit(0 if r[0]["usage"]["input_tokens"] == 5 and r[0]["usage"]["output_tokens"] == 2 else 1)' "$T/rr12" \
    && ev_has "$T/js12" 'any(x.get("failure_class") == "quota" and x.get("provider") == "opencode-go" and x.get("role") == "code" for x in p)'
}

t_openai_oauth_fallback_runs_without_unrelated_api_key() {
  rm -f "$MARK"; mkdir -p "$T/oauthbin" "$T/oauthhome/.local/share/opencode"
  printf '{"openai":{"type":"oauth","refresh":"fixture"}}' > "$T/oauthhome/.local/share/opencode/auth.json"
  cat > "$T/oauthbin/opencode" <<'SH'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo 1.19.6; exit 0; }
printf '%s\n' "$*" >> "$MARK"
[ -z "${OC_PROVIDER_KEY:-}" ] && [ -z "${THIRDPARTY_API_KEY:-}" ] && [ -z "${OPENCODE_CONFIG_CONTENT:-}" ] || exit 8
echo '{"type":"step_finish","sessionID":"ses_oauth12345678","part":{"tokens":{"total":1}}}'
SH
  chmod +x "$T/oauthbin/opencode"
  PATH="$T/oauthbin:$PATH" HOME="$T/oauthhome" COOK2_OC_NOSANDBOX=1 COOK2_OC_ENV_PASS=MARK WFC_OC_AUTH="$T/oauthhome/.local/share/opencode/auth.json" \
    COOK2_OC_KEY_ENV=OC_PROVIDER_KEY OC_PROVIDER_KEY=fixture-go-key THIRDPARTY_API_KEY=fixture-xingchi-key \
    WFC_PROVIDER=openai WFC_MODEL=gpt-6.1-sol env -u WFC_OPENCODE_SH \
    "$DISPATCH" code --complexity low --area logic --prompt x --log "$T/oauth.log" >/dev/null 2>&1
  local rc=$?
  if [ "$rc" -ne 0 ] || ! grep -q 'openai/gpt-6.1-sol' "$MARK" 2>/dev/null; then printf 'oauth fixture rc=%s mark=%s\n' "$rc" "$(test -e "$MARK" && echo yes || echo no)" >&2; tail -n 8 "$T/oauth.log" >&2; [ ! -e "$MARK" ] || tail -n 2 "$MARK" >&2; fi
  [ "$rc" -eq 0 ] && grep -q 'openai/gpt-6.1-sol' "$MARK"
}

t_jev_key_file_reaches_resolve_not_the_model() {
  # The stored Jev key (the runner's default file) is passed to jev-cli resolve only, never exported to the model process.
  local fake="$T/keytree" home="$T/keyhome" seen="$T/key-seen" modelseen="$T/key-model"
  rm -rf "$fake" "$home" "$seen" "$modelseen"; mkdir -p "$fake/scripts/wfcoc" "$home/.config/spamkt"
  cp "$SRC/scripts/wfcoc/dispatch.sh" "$fake/scripts/wfcoc/dispatch.sh"
  printf 'export TYPESAFE_API_KEY="fixture-not-a-key"\n' > "$home/.config/spamkt/jev.env"
  chmod 600 "$home/.config/spamkt/jev.env"
  cat > "$fake/scripts/wfcoc/jev-cli.py" <<'PY'
import json, os
open(os.environ['KEY_SEEN'], 'w').write(os.environ.get('TYPESAFE_API_KEY_FILE', ''))
print(json.dumps({"provider": "claude", "model": "sonnet", "backend": "claude", "effort": "low",
                  "max_budget_usd": 1, "timeout_s": 30, "fallback": [], "never_downgrade": False,
                  "availability": {"all_unavailable": False, "skipped": []}}))
PY
  cat > "$T/key-claude" <<'SH'
#!/usr/bin/env bash
printf '%s|%s\n' "${TYPESAFE_API_KEY:-}" "${TYPESAFE_API_KEY_FILE:-}" > "$KEY_MODEL_SEEN"
exit 0
SH
  chmod +x "$T/key-claude"
  HOME="$home" KEY_SEEN="$seen" KEY_MODEL_SEEN="$modelseen" WFC_PROVIDER=claude WFC_MODEL=sonnet \
    WFC_CLAUDE_BIN="$T/key-claude" WFC_OPENCODE_SH="$T/fake-opencode.sh" WFC_OC_AUTH="$T/none.json" \
    "$fake/scripts/wfcoc/dispatch.sh" brainstorm --complexity medium --prompt x --log "$T/key.log" >/dev/null 2>&1 || return 1
  [ "$(cat "$seen" 2>/dev/null)" = "$home/.config/spamkt/jev.env" ] && [ "$(cat "$modelseen" 2>/dev/null)" = "|" ]
}
t_jev_key_file_override_is_passed_and_hidden_from_the_model() {
  # An explicit TYPESAFE_API_KEY_FILE reaches resolve (not a stale env key); the model still gets neither value.
  local fake="$T/keytree2" seen="$T/key-seen2" modelseen="$T/key-model2" kf="$T/custom-jev.env"
  rm -rf "$fake" "$seen" "$modelseen"; mkdir -p "$fake/scripts/wfcoc" "$T/keyhome2"
  cp "$SRC/scripts/wfcoc/dispatch.sh" "$fake/scripts/wfcoc/dispatch.sh"
  printf 'export TYPESAFE_API_KEY="fixture-not-a-key"\n' > "$kf"; chmod 600 "$kf"
  cat > "$fake/scripts/wfcoc/jev-cli.py" <<'PY'
import json, os
open(os.environ['KEY_SEEN'], 'w').write(os.environ.get('TYPESAFE_API_KEY_FILE', ''))
print(json.dumps({"provider": "claude", "model": "sonnet", "backend": "claude", "effort": "low",
                  "max_budget_usd": 1, "timeout_s": 30, "fallback": [], "never_downgrade": False,
                  "availability": {"all_unavailable": False, "skipped": []}}))
PY
  cat > "$T/key-claude2" <<'SH'
#!/usr/bin/env bash
printf '%s|%s\n' "${TYPESAFE_API_KEY:-}" "${TYPESAFE_API_KEY_FILE:-}" > "$KEY_MODEL_SEEN"
exit 0
SH
  chmod +x "$T/key-claude2"
  HOME="$T/keyhome2" TYPESAFE_API_KEY_FILE="$kf" KEY_SEEN="$seen" KEY_MODEL_SEEN="$modelseen" \
    WFC_PROVIDER=claude WFC_MODEL=sonnet WFC_CLAUDE_BIN="$T/key-claude2" WFC_OPENCODE_SH="$T/fake-opencode.sh" \
    WFC_OC_AUTH="$T/none.json" "$fake/scripts/wfcoc/dispatch.sh" brainstorm --complexity medium --prompt x --log "$T/key2.log" >/dev/null 2>&1 || return 1
  [ "$(cat "$seen" 2>/dev/null)" = "$kf" ] && [ "$(cat "$modelseen" 2>/dev/null)" = "|" ]
}

check t_dry
check t_claude_ok
check t_fallback
check t_never_downgrade
check t_opencode_answer_is_a_native_result
check t_orchestrate
check t_missing_prompt
check t_real_failure_not_retried
check t_artifacts_copied_from_opencode
check t_artifacts_cleaned_on_failure
check t_review_isolated
check t_log_dir_created

check t_rec_success_with_limit_prose_is_not_quota
check t_rec_logic_failure_with_limit_prose_is_not_quota
check t_rec_structured_quota_json_still_falls_back
check t_rec_transient_5xx_is_its_own_class_and_reported
check t_rec_timeout_never_proves_unavailable
check t_rec_enabled_quota_event_recorded_before_switch
check t_rec_disabled_writes_no_state
check t_rec_enabled_never_downgrade_reported_without_switch
check t_rec_enabled_user_pin_reported_without_switch
check t_rec_all_candidates_exhausted_reports_xingchi_last
check t_rec_xingchi_uses_its_own_key_after_other_candidates_exhaust
check t_rec_cached_assessment_fallback_costs_no_new_jev_request
check t_rec_opencode_log_prose_without_a_wrapper_record_is_not_quota
check t_rec_report_failure_blocks_the_switch_when_enabled
check t_rec_all_unavailable_reported_route_is_not_reattempted
check t_rec_exhausted_primary_is_skipped_without_trying_it
check t_rec_alive_terminal_error_with_the_real_wrapper
check t_openai_oauth_fallback_runs_without_unrelated_api_key
check t_jev_key_file_reaches_resolve_not_the_model
check t_jev_key_file_override_is_passed_and_hidden_from_the_model
check t_ambient_policy_file_ignored
check t_receipts_default_beside_a_cook2_log
check t_receipts_not_invented_for_a_plain_log

[ "$fail" = 0 ] && echo "PASS" || { echo "FAIL"; exit 1; }
