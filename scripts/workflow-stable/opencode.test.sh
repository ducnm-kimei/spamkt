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
echo "config=$OPENCODE_CONFIG_CONTENT"
echo '{"type":"step_finish","sessionID":"ses_nrt12345678","part":{"tokens":{"total":1}}}'
F
chmod +x "$T/bin5/opencode"; rm -f "$T/hold"/*
nr=$(PATH="$T/bin5:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k-noroute-test-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); nrrc=$?
check "model unavailable on openai: falls back to xingchi" '[ "$nrrc" = 0 ] && grep -q "unavailable (no-route)" <<<"$nr" && grep -q "^provider: xingchi" <<<"$nr"'
check "xingchi reads its API key from the key variable, never as a value" 'grep -qF "\"apiKey\":\"{env:OC_TEST_KEY}\"" <<<"$nr" && ! grep -q k-noroute-test-key <<<"$nr"'
# The xingchi key is never sent to another provider (review of PR #1602): opencode-go without a key of its own is refused.
xk=$(PATH="$T/bin5:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=opencode-go THIRDPARTY_API_KEY=k-xingchi-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); xkrc=$?
check "opencode-go with only the xingchi key is refused (78), opencode never starts" '[ "$xkrc" = 78 ] && grep -q "never sent to it" <<<"$xk" && ! grep -q "config=" <<<"$xk"'
gk=$(PATH="$T/bin5:$PATH" COOK2_OC_NOSANDBOX=1 COOK2_OC_HOLD_DIR="$T/hold" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=opencode-go COOK2_OC_KEY_ENV=OC_PROVIDER_KEY OC_PROVIDER_KEY=k-go-key \
  bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1); gkrc=$?
check "opencode-go with its own key variable: the key is configured for opencode-go, never printed" '[ "$gkrc" = 0 ] && grep -qF "\"opencode-go\":{\"options\":{\"apiKey\":\"{env:OC_PROVIDER_KEY}\"" <<<"$gk" && ! grep -q k-go-key <<<"$gk"'
# Real installations can resolve under HOME/.local/lib while HOME is a tmpfs.
# Only the executable may be exposed, not its private sibling or all of HOME.
HCLI=$(mktemp -d "$HOME/.ws-oc-cli-test.XXXXXX")
trap 'rm -rf "$T" "$HCLI"' EXIT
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
[ "$fails" = 0 ] && echo "opencode.test.sh: all ok" || { echo "opencode.test.sh: $fails failed"; echo "$out" | tail -15; exit 1; }
