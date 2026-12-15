#!/usr/bin/env bash
# Test of the git rules inside the OpenCode sandbox (scripts/workflow-stable/opencode.sh): a fake `opencode` runs git in a throwaway
# worktree. Git READS must work; every WRITE to the git dir, the object store, refs, config and hooks must fail, so a third-party model
# cannot forge objects or repoint the git dir that scripts outside the sandbox trust. Needs bubblewrap (skipped without).
#   bash scripts/workflow-stable/opencode.test.sh   (exit 0 = pass)
set -uo pipefail
unset COOK2_OC_MODEL COOK2_OC_PROVIDER COOK2_OC_PROVIDERS   # a runner's or lane's own environment must not change what these tests prove
HERE=$(cd "$(dirname "$0")" && pwd)
command -v bwrap >/dev/null 2>&1 || { echo "skip opencode.test.sh: bubblewrap not installed"; exit 0; }
T=$(mktemp -d /var/tmp/oc-git-test.XXXXXX); trap 'rm -rf "$T"' EXIT   # not /tmp: the sandbox has a private /tmp
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
git init -q --bare -b dev "$T/origin.git"; git clone -q "$T/origin.git" "$T/main" 2>/dev/null; cd "$T/main" || exit 1
git config user.email t@example.invalid; git config user.name t
echo a > a.txt; mkdir .cook2; git add -A; git commit -qm init; git push -q origin HEAD:dev
git gc -q 2>/dev/null; git worktree add -q -b cook2/S9-01a "$T/wt" HEAD
mkdir "$T/bin"; cat > "$T/bin/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && exit 0   # opencode.sh reads the version once (1.x vs 2.x); empty = 2.x
{
  git status -sb >/dev/null 2>&1 && git log --oneline -1 >/dev/null 2>&1 && git diff --stat HEAD >/dev/null 2>&1 && echo "READ_OK" || echo "READ_FAIL"
  echo "x" > new.txt
  git add new.txt 2>/dev/null && echo "ADD_WRITTEN" || echo "ADD_DENIED"
  git commit -qm "in sandbox" --allow-empty 2>/dev/null && echo "COMMIT_WRITTEN" || echo "COMMIT_DENIED"
  c=$(git rev-parse --git-common-dir); g=$(git rev-parse --absolute-git-dir)
  echo forged > "$c/objects/zz-forged" 2>/dev/null && echo "OBJECTS_WRITTEN" || echo "OBJECTS_DENIED"
  rm -f "$c"/objects/pack/*.idx 2>/dev/null; ls "$c"/objects/pack/*.idx >/dev/null 2>&1 && echo "PACK_KEPT" || echo "PACK_REMOVED"
  git branch -f dev HEAD 2>/dev/null && echo "REF_WRITTEN" || echo "REF_DENIED"
  git config user.name hacked 2>/dev/null && echo "CONFIG_WRITTEN" || echo "CONFIG_DENIED"
  echo x > "$c/hooks/pre-commit" 2>/dev/null && echo "HOOK_WRITTEN" || echo "HOOK_DENIED"
  mkdir -p .planted && echo "$PWD/.planted" > "$g/commondir" 2>/dev/null && echo "COMMONDIR_WRITTEN" || echo "COMMONDIR_DENIED"
  rm -rf .planted
} 2>&1
echo '{"type":"text","sessionID":"ses_test","part":{"text":"done"}}'
F
chmod +x "$T/bin/opencode"
cd "$T/wt" || exit 1
out=$(PATH="$T/bin:$PATH" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=p COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k COOK2_OC_ENV_PASS="OC_TEST_KEY" bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1)
check "git reads work (status, log, diff)" 'grep -q READ_OK <<<"$out"'
check "git add and commit fail (phase.sh and ship.sh commit outside)" 'grep -q ADD_DENIED <<<"$out" && grep -q COMMIT_DENIED <<<"$out"'
check "the object store is not writable (no forged blobs, no removed packs)" 'grep -q OBJECTS_DENIED <<<"$out" && grep -q "PACK_KEPT" <<<"$out"'
check "refs, config and hooks are not writable" 'grep -q REF_DENIED <<<"$out" && grep -q CONFIG_DENIED <<<"$out" && grep -q HOOK_DENIED <<<"$out"'
check "commondir cannot be repointed" 'grep -q COMMONDIR_DENIED <<<"$out" && [ "$(cat "$(git -C "$T/wt" rev-parse --absolute-git-dir)/commondir")" = "../.." ]'
# The final answer alone goes to COOK2_OC_RESULT_FILE (wfcoc turns it into a typed result line); narration before a tool is not it.
mkdir "$T/binr"; cat > "$T/binr/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && exit 0
echo '{"type":"text","sessionID":"ses_r","part":{"text":"let me read"}}'
echo '{"type":"tool_use","sessionID":"ses_r","part":{"tool":"read","state":{"status":"completed"}}}'
echo '{"type":"text","sessionID":"ses_r","part":{"text":"{\"ok\": true}"}}'
echo '{"type":"step_finish","sessionID":"ses_r","part":{"tokens":{"input":1,"output":1}}}'
F
chmod +x "$T/binr/opencode"; : > "$T/result.txt"
PATH="$T/binr:$PATH" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=p COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=sk-zzqq COOK2_OC_ENV_PASS="OC_TEST_KEY" COOK2_OC_RESULT_FILE="$T/result.txt" bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" >/dev/null 2>&1
check "the final answer alone is written to the result file" '[ "$(cat "$T/result.txt")" = "{\"ok\": true}" ]'
# Provider fallback (owner 06/12/2026): openai out of usage -> held, same run retried on xingchi in the session it opened.
mkdir "$T/bin2" "$T/bin3"; cat > "$T/bin2/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && exit 0   # opencode.sh reads the version once (1.x vs 2.x); empty = 2.x
m=""; s=""; while [ $# -gt 1 ]; do case "$1" in -m) m=$2; shift ;; --session) s=$2; shift ;; esac; shift; done
echo "$m session=${s:-none}" >> "$FAKE_LOG"
if [ "${m%%/*}" = openai ]; then
  echo '{"type":"step_start","sessionID":"ses_quota12345"}'
  echo '{"type":"step_finish","sessionID":"ses_quota12345","part":{"tokens":{"total":5}}}'
  case "${FAKE_MODE:-}" in
    other) echo '{"type":"error","error":{"data":{"message":"bad request: tool schema"}}}' ;;
    rate) echo '{"type":"error","error":{"data":{"message":"Rate limit reached for gpt on tokens per min. Please try again"}}}' ;;
    *) echo '{"type":"error","error":{"data":{"message":"You have hit your usage limit"}}}'; printf 'stderr-first\nHTTP 429 usage limit\nstderr-last\n' >&2 ;;
  esac
  exit 1
fi
sleep "${FAKE_SLEEP:-0}"
echo '{"type":"text","sessionID":"ses_quota12345","part":{"text":"done"}}'
echo '{"type":"step_finish","sessionID":"ses_quota12345","part":{"tokens":{"total":7}}}'
F
# a slow python3 widens the gap between two attempts (summary, hold file) so a signal lands in it
printf '#!/usr/bin/env bash\nsleep 2; exec %s "$@"\n' "$(command -v python3)" > "$T/bin3/python3"
chmod +x "$T/bin2/opencode" "$T/bin3/python3"; mkdir -p "$T/hold"
fb() { PATH="$T/bin2:$PATH" FAKE_LOG="$T/fb.log" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m \
  COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-fallback-test-key COOK2_OC_ENV_PASS="OC_TEST_KEY FAKE_LOG FAKE_MODE FAKE_SLEEP" bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1; }
left() { echo $(( ($(cat "$T/hold/$1") - $(date +%s)) / 60 )); }   # minutes a provider is still held
rm -f "$T/hold"/*; : > "$T/fb.log"; fbout=$(fb); fbrc=$?
check "openai out of usage: held ~300 min, retried on xingchi in the same session, run succeeds" \
  '[ "$fbrc" = 0 ] && [ "$(cat "$T/fb.log")" = "$(printf "openai/m session=none\nxingchi/m session=ses_quota12345")" ] && [ "$(left openai)" -ge 298 ]'
check "fallback output: a fallback line, no error lines, last session id and summed tokens for phase.sh" \
  'grep -q "^opencode fallback: provider openai unavailable (quota)" <<<"$fbout" && ! grep -qE "opencode error|usage limit|429|stderr-first|stderr-last|OC_TOKENS" <<<"$fbout" && [ "$(grep -c "^provider: " <<<"$fbout")" = 1 ] && grep -q "^provider: xingchi" <<<"$fbout" && [ "$(grep -oE "^session id: .*" <<<"$fbout" | tail -1)" = "session id: ses_quota12345" ] && [ "$(grep -A1 "^tokens used$" <<<"$fbout" | tail -1)" = 12 ]'
: > "$T/fb.log"; fb >/dev/null
check "a held provider is skipped on the next run" '[ "$(cat "$T/fb.log")" = "xingchi/m session=none" ]'
rm -f "$T/hold"/*; : > "$T/fb.log"; fbout=$(FAKE_MODE=rate fb); fbrc=$?
check "rate limited only (429): falls back, held ~10 min" '[ "$fbrc" = 0 ] && grep -q "unavailable (rate)" <<<"$fbout" && [ "$(left openai)" -le 10 ] && [ "$(left openai)" -ge 8 ]'
rm -f "$T/hold"/*; : > "$T/fb.log"; fbout=$(FAKE_MODE=other fb); fbrc=$?
check "another error does not fall back and holds nothing" '[ "$fbrc" = 1 ] && [ "$(cat "$T/fb.log")" = "openai/m session=none" ] && [ ! -e "$T/hold/openai" ] && grep -q "opencode error: bad request" <<<"$fbout"'
: > "$T/fb.log"; fbout=$(COOK2_OC_PROVIDER=openai fb); fbrc=$?
check "COOK2_OC_PROVIDER pins one provider (no fallback)" '[ "$fbrc" = 1 ] && [ "$(wc -l < "$T/fb.log")" = 1 ] && [ ! -e "$T/hold/openai" ]'
echo "$(( $(date +%s) + 600 ))" > "$T/hold/openai"; echo "$(( $(date +%s) + 600 ))" > "$T/hold/xingchi"; : > "$T/fb.log"; fb >/dev/null
check "every provider held: all are tried in order anyway" '[ "$(cut -d" " -f1 "$T/fb.log" | tr "\n" " ")" = "openai/m xingchi/m " ]'
rm -f "$T/hold"/*; : > "$T/fb.log"; t0=$(date +%s)
fbout=$(PATH="$T/bin3:$T/bin2:$PATH" FAKE_LOG="$T/fb.log" FAKE_SLEEP=8 COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m \
  COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-fallback-test-key COOK2_OC_ENV_PASS="OC_TEST_KEY FAKE_LOG FAKE_SLEEP" \
  perl -e 'alarm 1; exec @ARGV' bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); fbrc=$?
check "a time limit that fires during the switch is kept: exit 124, the next provider never starts" \
  '[ "$fbrc" = 124 ] && [ $(( $(date +%s) - t0 )) -lt 8 ] && [ "$(cat "$T/fb.log")" = "openai/m session=none" ]'
# OpenCode 2.x: `run` has no --dir (the working directory is the cwd), must not use the shared background service (it runs outside
# the sandbox), and step_finish reports token parts without a total.
mkdir "$T/bin4"; cat > "$T/bin4/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && exit 0   # opencode.sh reads the version once (1.x vs 2.x); empty = 2.x
case " $* " in *" --dir "*) echo "Unrecognized flag: --dir" >&2; exit 1 ;; esac
case " $* " in *" --standalone "*) ;; *) echo "would use the background service" >&2; exit 1 ;; esac
echo '{"type":"step_finish","sessionID":"ses_two12345678","part":{"tokens":{"input":100,"output":20,"reasoning":3,"cache":{"read":4,"write":1}}}}'
F
chmod +x "$T/bin4/opencode"
v2=$(PATH="$T/bin4:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=p COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-v2-test-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); v2rc=$?
check "OpenCode 2.x: private server, no --dir" '[ "$v2rc" = 0 ]'
check "OpenCode 2.x: tokens are summed from their parts" '[ "$(grep -A1 "^tokens used$" <<<"$v2" | tail -1)" = 128 ]'
# OpenCode 1.x (the machine's 1.19.6): no --standalone (it prints its usage and fails), runs with --dir <worktree>, never --attach.
mkdir "$T/bin6"; cat > "$T/bin6/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo 1.19.6; exit 0; }
case " $* " in *" --standalone "*|*" --attach "*) echo "usage: opencode run [message..]" >&2; exit 1 ;; esac
case " $* " in *" --dir $PWD "*) ;; *) echo "no --dir" >&2; exit 1 ;; esac
echo '{"type":"step_finish","sessionID":"ses_one12345678","part":{"tokens":{"total":7}}}'
F
chmod +x "$T/bin6/opencode"
v1=$(PATH="$T/bin6:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=p COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-v1-test-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); v1rc=$?
check "OpenCode 1.x: runs with --dir <worktree>, no --standalone, no --attach" '[ "$v1rc" = 0 ] && [ "$(grep -A1 "^tokens used$" <<<"$v1" | tail -1)" = 7 ]'
# A provider with no login on this machine ("Model unavailable") falls back too; xingchi gets its key from the key variable.
mkdir "$T/bin5"; cat > "$T/bin5/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && exit 0   # opencode.sh reads the version once (1.x vs 2.x); empty = 2.x
case " $* " in *" openai/"*) echo '{"type":"error","error":{"type":"provider.no-route","message":"Model unavailable: openai/m"}}'; exit 1 ;; esac
case " $* " in *" opencode-go/"*) [ -z "${OC_PROVIDER_KEY:-}" ] || exit 97 ;; esac
echo "config=$OPENCODE_CONFIG_CONTENT"
echo '{"type":"step_finish","sessionID":"ses_nrt12345678","part":{"tokens":{"total":1}}}'
F
chmod +x "$T/bin5/opencode"; rm -f "$T/hold"/*
nr=$(PATH="$T/bin5:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-noroute-test-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); nrrc=$?
check "model unavailable on openai: falls back to xingchi" '[ "$nrrc" = 0 ] && grep -q "unavailable (no-route)" <<<"$nr" && grep -q "^provider: xingchi" <<<"$nr"'
check "xingchi reads its API key from the key variable, never as a value" 'grep -qF "\"apiKey\":\"{env:OC_TEST_KEY}\"" <<<"$nr" && ! grep -q k-noroute-test-key <<<"$nr"'
check "2.x pins the title agent to the selected provider/model so it cannot bypass the proxy" 'grep -qF "\"agents\":{\"title\":{\"model\":{\"providerID\":\"xingchi\",\"model\":\"m\"}}}" <<<"$nr"'
# The xingchi key is never sent to another provider (review of PR #1602): opencode-go without a key of its own is refused.
xk=$(PATH="$T/bin5:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=opencode-go THIRDPARTY_API_KEY=k-xingchi-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); xkrc=$?
check "opencode-go with only the xingchi key is refused (78), opencode never starts" '[ "$xkrc" = 78 ] && grep -q "never sent to it" <<<"$xk" && ! grep -q "config=" <<<"$xk"'
gk=$(PATH="$T/bin5:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=opencode-go COOK2_OC_KEY_ENV=OC_PROVIDER_KEY OC_PROVIDER_KEY=k-go-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); gkrc=$?
check "opencode-go uses the local proxy credential, never passes the real Go key to the model" '[ "$gkrc" = 0 ] && grep -qF "\"apiKey\":\"go-reserve-local\"" <<<"$gk" && ! grep -q k-go-key <<<"$gk"'
# A Go worker retains its native session store while the auth cache/global secret config are hidden.
mkdir "$T/bin-go-protected"
cat > "$T/bin-go-protected/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo 1.19.6; exit 0; }
[ -z "${OC_PROVIDER_KEY:-}" ] || exit 97
python3 -c 'import json,pathlib; assert json.loads((pathlib.Path.home()/".local/share/opencode/auth.json").read_text()) == {}; assert not (pathlib.Path.home()/".config/opencode").exists()' || exit 96
echo '{"type":"step_finish","sessionID":"ses_gobudget12345","part":{"tokens":{"total":1}}}'
F
chmod +x "$T/bin-go-protected/opencode"
protected_go=$(PATH="$T/bin-go-protected:$PATH" COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=opencode-go COOK2_OC_KEY_ENV=OC_PROVIDER_KEY OC_PROVIDER_KEY=k-go-protected \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "synthetic" 2>&1); protected_go_rc=$?
check "Go sandbox exposes neither the real key nor cached credentials/global secret config" '[ "$protected_go_rc" = 0 ] && ! grep -q k-go-protected <<<"$protected_go"'
# Real installations can resolve under HOME/.local/lib while HOME is a tmpfs.
# Only the executable may be exposed, not its private sibling or all of HOME.
HCLI=$(mktemp -d "$HOME/.ws-oc-cli-test.XXXXXX")
trap 'reap_fixture 2>/dev/null; rm -rf "$T" "$HCLI"' EXIT
printf 'private sibling\n' > "$HCLI/private.txt"
cat > "$HCLI/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo 1.19.6; exit 0; }
[ -e "$(dirname "$0")/private.txt" ] && echo HOME_PRIVATE_EXPOSED || echo HOME_PRIVATE_HIDDEN
echo '{"type":"step_finish","sessionID":"ses_home1234567","part":{"tokens":{"total":1}}}'
F
chmod +x "$HCLI/opencode"
home_run=$(PATH="$HCLI:$PATH" COOK2_OC_NOSANDBOX=0 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=p \
  COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-home-test bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); home_rc=$?
check "HOME-installed executable runs inside sandbox without exposing its private sibling" \
  '[ "$home_rc" = 0 ] && grep -q HOME_PRIVATE_HIDDEN <<<"$home_run" && ! grep -q HOME_PRIVATE_EXPOSED <<<"$home_run"'
# ---------------------------------------------------------------------------------------------------------------------------
# Terminal provider error while the CLI stays ALIVE (model-recovery stage 1, 13/12/2026). The OpenCode Go weekly quota prints a
# terminal error and the process keeps running; the wrapper used to wait for exit before classifying, so the run only ended at the
# phase time limit. These fixtures are real processes (a bash fake plus its own `sleep` child, pids recorded in $T/alive.pids,
# bounded by timeout --foreground (signals only the wrapper, never the fixture group) and reaped by this test only: never a global kill). Required: classify while alive, terminate and reap the
# run's own process tree, keep the partial session id / usage / worktree, then fall back (quota) or stop (transient) promptly.
mkdir "$T/bin7" "$T/alive"; cat > "$T/bin7/opencode" <<'F'
#!/usr/bin/env bash
[ "${1:-}" = --version ] && { echo 1.19.6; exit 0; }   # 1.x: the wrapper adds --print-logs there
m=""; s=""; pl=0; while [ $# -gt 1 ]; do case "$1" in -m) m=$2; shift ;; --session) s=$2; shift ;; --print-logs) pl=1 ;; esac; shift; done
echo "$m session=${s:-none} partial=$([ -e partial.txt ] && echo yes || echo no) logs=$pl" >> "$FAKE_LOG"
if [ "${m%%/*}" != openai ]; then
  echo '{"type":"text","sessionID":"ses_alive12345","part":{"text":"done"}}'
  echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"tokens":{"total":7}}}'
  exit 0
fi
echo $$ >> "$FAKE_PIDS"
sleep 90 & kid=$!; echo "$kid" >> "$FAKE_PIDS"   # a tool subprocess of the run; short sleep so a leak expires on its own
echo partial > partial.txt
echo '{"type":"step_start","sessionID":"ses_alive12345"}'
echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"tokens":{"total":5}}}'
case "${FAKE_MODE:-}" in
  stdout) echo '{"type":"error","error":{"data":{"message":"You have hit your usage limit"}}}' ;;
  stderr) echo '{"type":"error","error":{"name":"APIError","data":{"message":"You have hit your weekly usage limit","statusCode":429}}}' >&2 ;;
  chunked) printf '{"type":"error","error":{"data":{"message":"You have hit your usa'; sleep 1; printf 'ge limit"}}}\n' ;;
  transient) echo '{"type":"error","error":{"data":{"message":"503 Service Unavailable: upstream overloaded","statusCode":503}}}' ;;
  rate) echo '{"type":"error","error":{"data":{"message":"Rate limit reached for model on tokens per min. Please try again","statusCode":429}}}' ;;
  plainerr) echo "Error: You have hit your usage limit (429)" >&2; sleep 1; kill "$kid" 2>/dev/null; exit 1 ;;   # unstructured stderr, process exits non-zero
  stderrtext) echo '{"type":"log","level":"error","message":"{\"type\":\"error\",\"error\":{\"data\":{\"message\":\"You have hit your usage limit\"}}}"}' >&2; sleep 3; kill "$kid" 2>/dev/null
    echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"tokens":{"total":9}}}'; exit 0 ;;   # not a top-level error object
  golog|gologother|gologstdout|gologtransient)   # the REAL OpenCode Go weekly quota (13/12/2026, 1.19.6): no JSON error event on stdout or stderr at all, the CLI
    # stays alive, and the only trace is its own log line, printed to stderr only with --print-logs (kept here without the account URL)
    L='timestamp=2026-12-13T06:09:03.843Z level=ERROR run=a18a613d message="stream error" providerID=openai modelID=m session.id=ses_alive12345 small=false agent=build mode=primary error.error="AI_APICallError: OpenAI usage limit reached (weekly, resets in 17h 51m). To keep going now, turn on Use balance."'
    T2='timestamp=2026-12-13T06:09:03.941Z level=ERROR run=a18a613d message="stream error" providerID=xingchi modelID=gpt-6.1-sol session.id=ses_alive12345 small=true agent=title mode=primary error.error="AI_APICallError: Model not supported by any configured account in this group"'
    case "$FAKE_MODE" in
      golog) [ "$pl" = 1 ] && { echo "$L" >&2; echo "$T2" >&2; } ;;
      gologtransient) [ "$pl" = 1 ] && echo "${L/usage limit reached (weekly, resets in 17h 51m)/503 Service Unavailable: upstream overloaded}" >&2   # a retried failure also logs a stream error
        sleep 4; kill "$kid" 2>/dev/null; echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"tokens":{"total":9}}}'; exit 0 ;;
      gologother) [ "$pl" = 1 ] && echo "$T2" >&2   # another provider's small title-agent error: noise, never this run's verdict
        echo "${L/providerID=openai/providerID=other}" >&2; echo "${L/small=false/small=true}" >&2; sleep 4; kill "$kid" 2>/dev/null
        echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"tokens":{"total":9}}}'; exit 0 ;;
      gologstdout) echo "$L"; echo '{"type":"text","sessionID":"ses_alive12345","part":{"text":"'"${L//\"/\\\"}"'"}}'   # on stdout (model-controllable channel) it is not evidence
        sleep 4; kill "$kid" 2>/dev/null; echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"tokens":{"total":9}}}'; exit 0 ;;
    esac ;;
  prose)   # model prose, tool output and an escaped error event INSIDE text are not provider errors; the run goes on and ends well
    echo '{"type":"text","sessionID":"ses_alive12345","part":{"text":"Added a limiter: when you hit your usage limit the API answers HTTP 429, quota exceeded, rate limit reached"}}'
    echo '{"type":"tool_use","sessionID":"ses_alive12345","part":{"tool":"bash","state":{"status":"completed","output":"429 Too Many Requests: usage limit exceeded, insufficient quota"}}}'
    echo '{"type":"tool_use","sessionID":"ses_alive12345","part":{"tool":"bash","state":{"status":"error","error":"exit 1: rate limit reached for model, 503 Service Unavailable"}}}'
    python3 -c 'import json; print(json.dumps({"type":"text","sessionID":"ses_alive12345","part":{"text":json.dumps({"type":"error","error":{"data":{"message":"You have hit your usage limit"}}})}}))'
    echo 'timestamp=2026-12-13T00:00:00Z level=INFO message="retry notes: usage limit docs, rate limit 429"' >&2
    sleep 4; kill "$kid" 2>/dev/null
    echo '{"type":"step_finish","sessionID":"ses_alive12345","part":{"tokens":{"total":9}}}'; exit 0 ;;
esac
wait "$kid"
F
chmod +x "$T/bin7/opencode"
fixture_gone() { local i p n; for i in 1 2 3 4 5 6; do n=0; for p in $(cat "$T/alive.pids" 2>/dev/null); do kill -0 "$p" 2>/dev/null && n=$((n + 1)); done; [ "$n" = 0 ] && return 0; sleep 0.5; done; return 1; }
reap_fixture() { local p; for p in $(cat "$T/alive.pids" 2>/dev/null); do kill -KILL "$p" 2>/dev/null; done; : > "$T/alive.pids"; }
alive() { # $1 FAKE_MODE; the wrapper itself runs under a hard 25 s bound so a missing fix fails instead of hanging
  reap_fixture; rm -f "$T/hold"/* "$T/alive/partial.txt"; : > "$T/alive.log"; : > "$T/alive.pids"; : > "$T/alive.fail"; a0=$(date +%s)
  aout=$(cd "$T/alive" && PATH="$T/bin7:$PATH" FAKE_MODE=$1 FAKE_LOG="$T/alive.log" FAKE_PIDS="$T/alive.pids" COOK2_OC_NOSANDBOX=1 \
    COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_KILL_GRACE=2 COOK2_OC_FAILURE_FILE="$T/alive.fail" COOK2_OC_MODEL=m COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-alive-test-key \
    COOK2_OC_ENV_PASS="FAKE_MODE FAKE_LOG FAKE_PIDS" timeout --foreground -k 3 25 env ${ALIVE_PROV:+COOK2_OC_PROVIDER=$ALIVE_PROV} ${ALIVE_PROV:+COOK2_OC_HOLD_PINNED=1} bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); arc=$?
  aelapsed=$(( $(date +%s) - a0 ))
}
alive_log() { cut -d" " -f1-3 "$T/alive.log" | tr "\n" "|"; }
FELL="openai/m session=none partial=no|xingchi/m session=ses_alive12345 partial=yes|"
for mode in stdout stderr chunked golog; do
  alive "$mode"
  check "alive+$mode quota error: classified while the CLI lives (not at the time limit), exit 0 via xingchi, partial worktree and session kept" \
    '[ "$arc" = 0 ] && [ "$aelapsed" -lt 15 ] && [ "$(alive_log)" = "$FELL" ]'
  check "alive+$mode quota error: openai held ~300 min, fallback line, no error lines, partial tokens summed (5+7)" \
    '[ -e "$T/hold/openai" ] && [ "$(left openai)" -ge 298 ] && grep -q "^opencode fallback: provider openai unavailable (quota)" <<<"$aout" && ! grep -qE "opencode error|usage limit|stderr" <<<"$aout" && [ "$(grep -A1 "^tokens used$" <<<"$aout" | tail -1)" = 12 ]'
  check "alive+$mode quota error: the process tree is reaped, nothing else killed" 'fixture_gone'
  check "alive+$mode quota error: a finished fallback run leaves no failure record (the invocation succeeded)" '[ ! -s "$T/alive.fail" ]'
done
check "alive+golog: the wrapper asks the CLI for its error log (--print-logs), the only place the real quota error appears" 'grep -q "^openai/m .* logs=1" "$T/alive.log"'
for mode in gologother gologstdout gologtransient; do
  alive "$mode"
  check "GUARD $mode: another provider/small-agent log line, or the log shape on stdout/in text, is not this run's terminal error: one attempt, exit 0, no hold, no record" \
    '[ "$arc" = 0 ] && [ "$aelapsed" -ge 4 ] && [ "$(alive_log)" = "openai/m session=none partial=no|" ] && [ ! -e "$T/hold/openai" ] && [ ! -s "$T/alive.fail" ] && ! grep -q "^opencode fallback" <<<"$aout"'
done
# no provider left to fall back to (pinned): the failure is final and the out-of-band record names provider and kind, nothing else
for mode in stdout stderr chunked golog; do
  ALIVE_PROV=openai alive "$mode"
  check "alive+$mode quota error, pinned provider: exit 1 promptly, record {provider, kind: quota}, no error lines lost" \
    '[ "$arc" = 1 ] && [ "$aelapsed" -lt 15 ] && [ "$(wc -l < "$T/alive.fail")" = 1 ] && python3 -I -c "import json,sys; o=json.loads(open(sys.argv[1]).read()); sys.exit(0 if (o[\"provider\"], o[\"kind\"]) == (\"openai\", \"quota\") and set(o) <= {\"provider\", \"kind\", \"http_status\"} else 1)" "$T/alive.fail" && grep -qE "opencode (error|stderr): .*(hit your|usage limit reached)" <<<"$aout" && grep -q "^session id: ses_alive12345" <<<"$aout" && [ "$(grep -A1 "^tokens used$" <<<"$aout" | tail -1)" = 5 ]'
  check "alive+$mode quota error, pinned provider: process tree reaped" 'fixture_gone'
  check "alive+$mode quota error, pinned provider: the exhausted provider is still held, so the wfcoc leader and later runs see it" '[ -e "$T/hold/openai" ] && [ "$(left openai)" -ge 298 ]'
done
alive transient
check "alive+transient 503: classified while alive, terminated promptly, no fallback to another provider (a transient error is not exhaustion)" \
  '[ "$arc" = 1 ] && [ "$aelapsed" -lt 20 ] && ! grep -q "^xingchi" "$T/alive.log" && [ "$(grep -c "^openai" "$T/alive.log")" -le 2 ] && ! grep -q "^opencode fallback" <<<"$aout" && grep -q "opencode error: .*503" <<<"$aout"'
check "alive+transient 503: provider is not held as out of usage (no 300 min hold)" '[ ! -e "$T/hold/openai" ] || [ "$(left openai)" -le 10 ]'
check "alive+transient 503: process tree reaped" 'fixture_gone'
check "alive+transient 503: failure record kind transient with the status" \
  'python3 -I -c "import json,sys; o=json.loads(open(sys.argv[1]).read()); sys.exit(0 if (o[\"kind\"], o[\"http_status\"]) == (\"transient\", 503) else 1)" "$T/alive.fail"'
alive rate
check "alive+rate limit: classified while alive, falls back to the next provider, held only ~10 min (not an empty quota)" \
  '[ "$arc" = 0 ] && [ "$aelapsed" -lt 15 ] && [ "$(alive_log)" = "$FELL" ] && [ "$(left openai)" -le 10 ] && grep -q "unavailable (rate)" <<<"$aout"'
check "alive+rate limit: process tree reaped" 'fixture_gone'
alive plainerr
check "unstructured stderr text is not evidence: no fallback, no hold, no failure record, error text kept in the log" \
  '[ "$arc" = 1 ] && ! grep -q "^xingchi" "$T/alive.log" && [ ! -e "$T/hold/openai" ] && [ ! -s "$T/alive.fail" ] && grep -q "opencode stderr: Error: You have hit your usage limit" <<<"$aout"'
check "unstructured stderr text: process tree reaped" 'fixture_gone'
alive stderrtext
check "a JSON log line that merely CONTAINS an error object is not a terminal error: the run finishes" \
  '[ "$arc" = 0 ] && [ "$aelapsed" -ge 3 ] && [ "$(alive_log)" = "openai/m session=none partial=no|" ] && [ ! -e "$T/hold/openai" ] && [ ! -s "$T/alive.fail" ]'
alive prose
check "GUARD prose/tool-output/escaped-error-in-text/INFO-log lines never end a run: one attempt, exit 0, no hold, not cut short" \
  '[ "$arc" = 0 ] && [ "$aelapsed" -ge 4 ] && [ "$(alive_log)" = "openai/m session=none partial=no|" ] && [ ! -e "$T/hold/openai" ] && grep -q "^provider: openai" <<<"$aout" && ! grep -q "^opencode fallback" <<<"$aout" && [ ! -s "$T/alive.fail" ]'
# A time limit (ALRM) while the CLI runs and prints nothing wrong: exit 124 and the run's whole tree is reaped (it used to signal only the CLI).
reap_fixture; rm -f "$T/hold"/*; : > "$T/alive.log"; : > "$T/alive.pids"; : > "$T/alive.fail"; a0=$(date +%s)
aout=$(cd "$T/alive" && PATH="$T/bin7:$PATH" FAKE_MODE=hang FAKE_LOG="$T/alive.log" FAKE_PIDS="$T/alive.pids" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" \
  COOK2_OC_KILL_GRACE=2 COOK2_OC_FAILURE_FILE="$T/alive.fail" COOK2_OC_MODEL=m COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-alive-test-key COOK2_OC_ENV_PASS="FAKE_MODE FAKE_LOG FAKE_PIDS" \
  timeout --foreground -k 3 25 perl -e 'alarm 3; exec @ARGV' bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); arc=$?
check "time limit while the CLI lives: exit 124 within the bound, no fallback, no failure record" '[ "$arc" = 124 ] && [ $(( $(date +%s) - a0 )) -lt 15 ] && [ "$(wc -l < "$T/alive.log")" = 1 ] && [ ! -s "$T/alive.fail" ]'
check "time limit while the CLI lives: the whole process tree (CLI and tool child) is reaped" 'fixture_gone'
reap_fixture
: > "$T/alive.log"; : > "$T/alive.fail"
(cd "$T/alive" && PATH="$T/bin7:$PATH" FAKE_LOG="$T/alive.log" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" \
  COOK2_OC_HOLD_PINNED=1 COOK2_OC_FAILURE_FILE="$T/alive.fail" COOK2_OC_MODEL=gpt-6.1-sol COOK2_OC_PROVIDER=xingchi \
  COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-alive-test-key COOK2_OC_ENV_PASS=FAKE_LOG WFC_LAST_ROUTE_UNTIL=1 \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" >/dev/null 2>&1); arc=$?
check "an expired earlier-route hold prevents a pinned Xingchi model call" '[ "$arc" = 75 ] && [ ! -s "$T/alive.log" ]'
printf '%s\n' "$(( $(date +%s) + 300 ))" > "$T/hold/xingchi.quota"
(cd "$T/alive" && PATH="$T/bin7:$PATH" FAKE_LOG="$T/alive.log" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" \
  COOK2_OC_HOLD_PINNED=1 COOK2_OC_FAILURE_FILE="$T/alive.fail" COOK2_OC_MODEL=gpt-6.1-sol COOK2_OC_PROVIDER=xingchi \
  COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-alive-test-key COOK2_OC_ENV_PASS=FAKE_LOG \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" >/dev/null 2>&1); arc=$?
check "a pinned Xingchi route with a current quota hold reports quota without starting OpenCode" \
  '[ "$arc" = 1 ] && [ ! -s "$T/alive.log" ] && grep -q "quota" "$T/alive.fail"'
[ "$fails" = 0 ] && echo "opencode.test.sh: all ok" || { echo "opencode.test.sh: $fails failed"; echo "$out" | tail -15; exit 1; }
