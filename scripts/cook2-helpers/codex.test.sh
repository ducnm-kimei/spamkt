#!/usr/bin/env bash
# Tests of scripts/cook2-helpers/codex.sh (the cook4 API key profile) and of phase.sh in flow 4, no Docker,
# no real Codex: a fake `codex` on PATH records its CODEX_HOME, key variable and arguments. Run by make hooks-test.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fails=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

mkdir -p "$T/bin"
cat > "$T/bin/codex" <<'C'
#!/usr/bin/env bash
{ echo "home=${CODEX_HOME:-none} key=${FAKE_API_KEY:-none} args=$*"; } >> "$FAKE_LOG"
echo "provider: ${FAKE_PROVIDER:-openai}"; echo "session id: 00000000-0000-0000-0000-000000000000"
[ -n "${FAKE_NOISE:-}" ] && { echo "Session ID: undefined"; echo "log: session id: zaloSess01"; }
[ -n "${FAKE_TOUCH:-}" ] && echo "change $RANDOM" >> "$FAKE_TOUCH"
exit 0
C
chmod +x "$T/bin/codex"
export PATH="$T/bin:$PATH" FAKE_LOG="$T/calls.log"
# Isolation: verify.sh runs this inside a cook phase, whose environment (COOK2_RESUME, COOK2_RESUME_KIND, COOK2_*,
# COOK3_*, COOK4_*) must not change what the tests prove (it made phase.sh resume a real session and hang).
for v in $(compgen -e | grep -E '^(COOK2_|COOK3_|COOK4_)'); do unset "$v"; done
unset CODEX_HOME FAKE_API_KEY
SH="$SRC/scripts/cook2-helpers/codex.sh"

profile() { # $1 dir, $2 provider, $3 env_key, $4 key value (empty: no env file)
  mkdir -p "$1"
  printf 'model_provider = "%s"\nmodel = "gpt-test"\n\n[model_providers.%s]\nbase_url = "https://example.invalid/v1"\nenv_key = "%s"\n' "$2" "$2" "$3" > "$1/config.toml"
  rm -f "$1/env"; [ -n "$4" ] && printf 'FAKE_API_KEY=%s\n' "$4" > "$1/env" && chmod 600 "$1/env"
  return 0
}

# --- no profile: plain codex (cook2) ----------------------------------------------------------------------
mkdir -p "$T/plain" && cd "$T/plain" && git init -q .
: > "$FAKE_LOG"
"$SH" exec --sandbox workspace-write "do x" >/dev/null 2>&1; rc=$?
check "no profile: runs codex unchanged" '[ "$rc" = 0 ] && grep -q "home=none key=none args=exec --sandbox workspace-write do x" "$FAKE_LOG"'
out=$("$SH" --check 2>&1); rc=$?
check "no profile: --check refuses (78)" '[ "$rc" = 78 ] && grep -q "no cook4 profile" <<<"$out"'

# --- valid profile ----------------------------------------------------------------------------------------
profile "$T/api" xingchi FAKE_API_KEY sk-secret-123
: > "$FAKE_LOG"
out=$(COOK4_CODEX_HOME="$T/api" "$SH" --check 2>&1); rc=$?
check "valid profile: --check ok, names provider and key variable" '[ "$rc" = 0 ] && grep -q "provider xingchi, model gpt-test, key FAKE_API_KEY set" <<<"$out"'
check "--check never prints the key and never starts codex" '! grep -q "sk-secret-123" <<<"$out" && [ ! -s "$FAKE_LOG" ]'
out=$(COOK4_CODEX_HOME="$T/api" "$SH" exec resume --last "fix it" 2>&1); rc=$?
check "valid profile: codex gets CODEX_HOME and the key, same arguments" '[ "$rc" = 0 ] && grep -q "home=$T/api key=sk-secret-123 args=exec resume --last fix it" "$FAKE_LOG"'
check "valid profile: the launcher line names the provider, not the key" 'grep -q "cook4 profile $T/api, provider xingchi" <<<"$out" && ! grep -q "sk-secret-123" <<<"$out"'

# --- refused profiles: exit 78, codex never started --------------------------------------------------------
refused() { # $1 label, $2 profile dir
  : > "$FAKE_LOG"
  out=$(COOK4_CODEX_HOME="$2" "$SH" exec "x" 2>&1); rc=$?
  check "refused: $1" '[ "$rc" = 78 ] && [ ! -s "$FAKE_LOG" ]'
}
refused "missing directory" "$T/nope"
profile "$T/openai" openai FAKE_API_KEY sk-x;           refused "provider openai (the ChatGPT login)" "$T/openai"
profile "$T/nokey" xingchi FAKE_API_KEY "";             refused "key variable empty" "$T/nokey"
profile "$T/noenvkey" xingchi "" sk-x;                  refused "provider without env_key" "$T/noenvkey"
mkdir -p "$T/noprov" && printf 'model = "gpt-test"\n' > "$T/noprov/config.toml"; refused "no model_provider" "$T/noprov"
mkdir -p "$T/badtoml" && printf 'model_provider = \n' > "$T/badtoml/config.toml"; refused "unreadable config.toml" "$T/badtoml"

# --- profile recorded for the target (.cook2/<target>/codex-home), as the runner writes it -----------------
mkdir -p "$T/spamkt-cook2-s9" && cd "$T/spamkt-cook2-s9" && git init -q .
mkdir -p .cook2/S9 && printf '%s\n' "$T/api" > .cook2/S9/codex-home
: > "$FAKE_LOG"
"$SH" exec "y" >/dev/null 2>&1; rc=$?
check "recorded profile: found from the worktree name, without any environment" '[ "$rc" = 0 ] && grep -q "home=$T/api key=sk-secret-123" "$FAKE_LOG"'
: > .cook2/S9/codex-home; : > "$FAKE_LOG"
"$SH" exec "y" >/dev/null 2>&1; rc=$?
check "recorded profile file empty: refused, not plain codex" '[ "$rc" = 78 ] && [ ! -s "$FAKE_LOG" ]'

# --- phase.sh in flow 4 goes through codex.sh ----------------------------------------------------------------
git init -q --bare -b dev "$T/origin.git"
git clone -q "$T/origin.git" "$T/repo" 2>/dev/null
cd "$T/repo" || exit 1
git config user.email t@example.invalid && git config user.name t
mkdir -p scripts && cp -R "$SRC/scripts/cook2-helpers" "$SRC/scripts/cook3-helpers" scripts/
printf '#!/usr/bin/env bash\nexit 0\n' > scripts/cook2-helpers/verify.sh
printf '.cook2/\n' > .gitignore
git add -A && git commit -qm init && git push -q origin HEAD:dev
mkdir -p .cook2/S9/S9-01
echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01a.md
echo 4 > .cook2/S9/flow
printf '%s\n' "$T/api" > .cook2/S9/codex-home
: > "$FAKE_LOG"
out=$(COOK2_SPRINT=S9 COMPOSE_PROJECT_NAME=codex-test FAKE_PROVIDER=xingchi FAKE_TOUCH="$T/repo/impl.txt" \
  bash scripts/cook2-helpers/phase.sh S9-01 S9-01a cook2/S9-01a-x 2>&1); rc=$?
check "flow 4: phase.sh picks codex and passes" '[ "$rc" = 0 ] && grep -q "implementer: codex" <<<"$out"'
check "flow 4: codex ran on the recorded API profile" 'grep -q "home=$T/api key=sk-secret-123 args=exec --sandbox workspace-write" "$FAKE_LOG"'
check "flow 4: provider in the report and the metrics line" 'grep -q "provider xingchi" <<<"$out" && grep -q "provider xingchi" .cook2/S9/S9-01/metrics.md 2>/dev/null'
check "flow 4: the key never reaches the codex log or the metrics" '! grep -rq "sk-secret-123" .cook2/'
printf '%s\n' "$T/nokey" > .cook2/S9/codex-home; : > "$FAKE_LOG"
out=$(COOK2_SPRINT=S9 COMPOSE_PROJECT_NAME=codex-test bash scripts/cook2-helpers/phase.sh S9-01 S9-01a cook2/S9-01a-x 2>&1); rc=$?
check "flow 4, broken profile: phase.sh exits 78 and never runs codex or verify" '[ "$rc" = 78 ] && [ ! -s "$FAKE_LOG" ] && grep -q "profile refused" <<<"$out"'

# --- the runner's PATH shim: a copy named codex, real binary in COOK4_REAL_CODEX ----------------------------
mkdir -p "$T/shim" && cp "$SH" "$T/shim/codex" && chmod +x "$T/shim/codex"
: > "$FAKE_LOG"
out=$(cd "$T/plain" && PATH="$T/shim:$PATH" COOK4_REAL_CODEX="$T/bin/codex" COOK4_CODEX_HOME="$T/api" codex exec "z" 2>&1); rc=$?
check "shim: a plain codex call runs the real binary on the profile, once" '[ "$rc" = 0 ] && [ "$(wc -l < "$FAKE_LOG")" = 1 ] && grep -q "home=$T/api key=sk-secret-123 args=exec z" "$FAKE_LOG"'
: > "$FAKE_LOG"
out=$(cd "$T/plain" && PATH="$T/shim:$PATH" COOK4_REAL_CODEX="$T/bin/codex" COOK4_CODEX_HOME="$T/nokey" codex exec "z" 2>&1); rc=$?
check "shim: broken profile refused before the real binary" '[ "$rc" = 78 ] && [ ! -s "$FAKE_LOG" ]'

# --- agent opencode: the same codex calls served by opencode.sh ---------------------------------------------------
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
echo "key=${FAKE_API_KEY:-none} args=$*" >> "$FAKE_LOG"
if [ -n "${FAKE_OC_FAIL:-}" ]; then
  echo '{"type":"error","sessionID":"ses_fail01","error":{"name":"APIError","data":{"message":"exceeded retry limit, last status: 429 Too Many Requests"}}}'
  exit 0
fi
[ -n "${FAKE_TOUCH:-}" ] && echo "change $RANDOM" >> "$FAKE_TOUCH"
echo '{"type":"text","sessionID":"ses_abc12345","part":{"type":"text","text":"working"}}'
echo '{"type":"step_finish","sessionID":"ses_abc12345","part":{"reason":"tool-calls","tokens":{"total":100}}}'
echo '{"type":"step_finish","sessionID":"ses_abc12345","part":{"reason":"stop","tokens":{"total":23}}}'
exit 0
C
chmod +x "$T/bin/opencode"
profile "$T/oc" xingchi FAKE_API_KEY sk-secret-123; echo opencode > "$T/oc/agent"
export COOK4_OC_NOSANDBOX=1 COOK4_OC_ENV_PASS="FAKE_LOG FAKE_TOUCH FAKE_OC_FAIL FAKE_OC_SLEEP"
cd "$T/plain"
out=$(COOK4_CODEX_HOME="$T/oc" "$SH" --check 2>&1); rc=$?
check "opencode: --check names the agent and model, no key" '[ "$rc" = 0 ] && grep -q "ok      opencode api: provider xingchi, model gpt-test" <<<"$out" && ! grep -q "sk-secret-123" <<<"$out"'
: > "$FAKE_LOG"
out=$(COOK4_CODEX_HOME="$T/oc" "$SH" exec --sandbox workspace-write "do x" 2>&1); rc=$?
check "opencode: first run calls opencode run with provider/model, auto, json" '[ "$rc" = 0 ] && grep -q "args=run --format json --auto -m xingchi/gpt-test --dir $T/plain do x" "$FAKE_LOG"'
check "opencode: log lines phase.sh greps (provider, session id, tokens)" 'grep -q "^provider: xingchi" <<<"$out" && grep -q "^session id: ses_abc12345" <<<"$out" && grep -A1 "^tokens used" <<<"$out" | tail -1 | grep -qx 123'
check "opencode: the real codex is never started, the key never printed" '! grep -q "home=" "$FAKE_LOG" && ! grep -q "sk-secret-123" <<<"$out"'
: > "$FAKE_LOG"
COOK4_CODEX_HOME="$T/oc" "$SH" exec resume ses_abc12345 "fix it" >/dev/null 2>&1
check "opencode: resume by session id" 'grep -q "args=run --format json --auto -m xingchi/gpt-test --dir $T/plain --session ses_abc12345 fix it" "$FAKE_LOG"'
: > "$FAKE_LOG"
COOK4_CODEX_HOME="$T/oc" "$SH" exec resume --last "fix it" >/dev/null 2>&1
check "opencode: resume --last continues the last session" 'grep -q -- "--continue fix it" "$FAKE_LOG"'
out=$(COOK4_CODEX_HOME="$T/oc" COOK4_OC_MODEL=gpt-other "$SH" exec "x" 2>&1)
check "opencode: COOK4_OC_MODEL overrides the profile model" 'grep -q "agent opencode, provider xingchi, model gpt-other" <<<"$out" && grep -q -- "-m xingchi/gpt-other" "$FAKE_LOG"'
out=$(COOK4_CODEX_HOME="$T/oc" FAKE_OC_FAIL=1 "$SH" exec "x" 2>&1); rc=$?
check "opencode: API error exits 1 and keeps the 429 text for the skill's grep" '[ "$rc" = 1 ] && grep -q "429 Too Many Requests" <<<"$out"'
out=$(COOK4_CODEX_HOME="$T/oc" COOK4_AGENT=codex "$SH" exec "x" 2>&1); rc=$?
check "COOK4_AGENT=codex overrides the profile file" '[ "$rc" = 0 ] && tail -1 "$FAKE_LOG" | grep -q "home=$T/oc"'
echo gemini > "$T/oc/agent"; : > "$FAKE_LOG"
COOK4_CODEX_HOME="$T/oc" "$SH" exec "x" >/dev/null 2>&1; rc=$?
check "unknown agent in the profile: refused (78), nothing started" '[ "$rc" = 78 ] && [ ! -s "$FAKE_LOG" ]'
echo opencode > "$T/oc/agent"
mkdir -p "$T/nooc"; for t in bash env python3 head tr sed dirname git cat; do ln -sf "$(command -v $t)" "$T/nooc/$t"; done
out=$(PATH="$T/nooc" COOK4_CODEX_HOME="$T/oc" "$(command -v bash)" "$SH" --check 2>&1); rc=$?
check "opencode missing from PATH: refused (78)" '[ "$rc" = 78 ] && grep -q "opencode is not on PATH" <<<"$out"'

# review findings: unsupported options are refused, not dropped
: > "$FAKE_LOG"
for bad in "--sandbox read-only" "-o out.txt"; do
  out=$(COOK4_CODEX_HOME="$T/oc" "$SH" exec $bad "x" 2>&1); rc=$?
  check "opencode: '$bad' refused (78), nothing started" '[ "$rc" = 78 ] && [ ! -s "$FAKE_LOG" ]'
done
out=$(COOK4_CODEX_HOME="$T/oc" "$SH" exec - 2>&1); rc=$?
check "opencode: prompt '-' (stdin) refused" '[ "$rc" = 78 ] && [ ! -s "$FAKE_LOG" ]'
# only exec goes to opencode: `codex --version` through the shim is the real codex
: > "$FAKE_LOG"
cp "$SH" "$T/shim/codex"; cp "$SRC/scripts/cook2-helpers/opencode.sh" "$T/shim/opencode.sh"; chmod +x "$T/shim/codex" "$T/shim/opencode.sh"
out=$(cd "$T/plain" && PATH="$T/shim:$PATH" COOK4_REAL_CODEX="$T/bin/codex" COOK4_CODEX_HOME="$T/oc" codex --version 2>&1); rc=$?
check "opencode shim: codex --version is the real codex, not opencode" '[ "$rc" = 0 ] && grep -q "args=--version" "$FAKE_LOG" && ! grep -q "args=run" "$FAKE_LOG"'
: > "$FAKE_LOG"
out=$(cd "$T/plain" && PATH="$T/shim:$PATH" COOK4_REAL_CODEX="$T/bin/codex" COOK4_CODEX_HOME="$T/oc" codex exec "z" 2>&1); rc=$?
check "opencode shim: exec finds opencode.sh next to the shim copy" '[ "$rc" = 0 ] && grep -q "args=run --format json" "$FAKE_LOG"'
# environment allow-list: the real opencode.sh runs the fake with a clean environment
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
{ echo "GH_TOKEN=${GH_TOKEN:-unset} OTHER=${OTHER_SECRET:-unset} KEY=${FAKE_API_KEY:-unset}"; } >> "$FAKE_LOG"
echo '{"type":"text","sessionID":"ses_env12345","part":{"type":"text","text":"key is '"$FAKE_API_KEY"'"}}'
echo '{"type":"step_finish","sessionID":"ses_env12345","part":{"reason":"other","tokens":{"total":5}}}'
C
: > "$FAKE_LOG"
out=$(GH_TOKEN=ghp_leak OTHER_SECRET=zzz COOK4_CODEX_HOME="$T/oc" "$SH" exec "x" 2>&1); rc=$?
check "opencode: GH_TOKEN and other variables never reach the run, the key variable does" 'grep -q "GH_TOKEN=unset OTHER=unset KEY=sk-secret-123" "$FAKE_LOG"'
check "opencode: the key value is masked in the log and a non-stop finish reason still counts as finished" '[ "$rc" = 0 ] && ! grep -q "sk-secret-123" <<<"$out" && grep -q "key is \*\*\*" <<<"$out"'
# time limit: SIGALRM stops the run, keeps what it printed, exits 124 (not left waiting)
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
echo $$ > "$FAKE_PIDFILE"
echo '{"type":"text","sessionID":"ses_slow1234","part":{"type":"text","text":"partial work"}}'
exec sleep 60
C
st=$(date +%s)
out=$(FAKE_PIDFILE="$T/slow.pid" COOK4_OC_ENV_PASS="FAKE_LOG FAKE_TOUCH FAKE_OC_FAIL FAKE_PIDFILE" COOK4_CODEX_HOME="$T/oc" perl -e 'alarm 2; exec @ARGV' "$SH" exec "x" 2>&1); rc=$?
el=$(( $(date +%s) - st )); sleep 1
check "opencode: time limit stops the run quickly, exit 124, partial output and session kept" '[ "$rc" = 124 ] && [ "$el" -lt 30 ] && grep -q "partial work" <<<"$out" && grep -q "session id: ses_slow1234" <<<"$out"'
check "opencode: the sleeping OpenCode process is gone too (not reparented to init)" '! kill -0 "$(cat "$T/slow.pid")" 2>/dev/null'
# sandbox: without bwrap and without the opt-out the run is refused, nothing started
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
echo "args=$*" >> "$FAKE_LOG"
echo '{"type":"step_finish","sessionID":"ses_x1234567","part":{"reason":"stop","tokens":{"total":1}}}'
C
: > "$FAKE_LOG"
out=$(env -u COOK4_OC_NOSANDBOX PATH="$T/nooc:$T/bin" COOK4_CODEX_HOME="$T/oc" "$(command -v bash)" "$SH" exec "x" 2>&1); rc=$?
check "opencode: no bubblewrap and no opt-out: refused (78), nothing started" '[ "$rc" = 78 ] && grep -q "bubblewrap" <<<"$out" && [ ! -s "$FAKE_LOG" ]'
# the key is not in any command line (ps shows command lines to every user); fake opencode lingers so ps can look
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
echo '{"type":"step_finish","sessionID":"ses_ps123456","part":{"reason":"stop","tokens":{"total":1}}}'
sleep 3
C
( COOK4_CODEX_HOME="$T/oc" "$SH" exec "x" >/dev/null 2>&1 & ) ; sleep 1
check "opencode: the API key is in no command line while it runs" '! ps -eo args | grep -F sk-secret-123 | grep -v grep >/dev/null'
sleep 3
# the mask is applied to the whole text before it is cut: a key straddling the 600-char cut is not half printed
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
python3 -c 'import os,sys; sys.stderr.write("e"*585 + os.environ["FAKE_API_KEY"] + "TAIL")'
exit 1
C
out=$(COOK4_CODEX_HOME="$T/oc" "$SH" exec "x" 2>&1); rc=$?
check "opencode: a key straddling the stderr cut is masked, not half printed" '[ "$rc" = 1 ] && ! grep -q "ecret-123" <<<"$out" && ! grep -q "sk-secret" <<<"$out"'
# time limit with a run that ignores TERM: KILL after the grace period, still 124 with the partial output
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
echo $$ > "$FAKE_PIDFILE"
trap '' TERM
echo '{"type":"text","sessionID":"ses_stub1234","part":{"type":"text","text":"stubborn partial"}}'
while :; do sleep 1; done
C
st=$(date +%s)
out=$(FAKE_PIDFILE="$T/stub.pid" COOK4_OC_ENV_PASS="FAKE_LOG FAKE_TOUCH FAKE_OC_FAIL FAKE_PIDFILE" COOK4_OC_KILL_GRACE=1 COOK4_CODEX_HOME="$T/oc" perl -e 'alarm 2; exec @ARGV' "$SH" exec "x" 2>&1); rc=$?
el=$(( $(date +%s) - st )); sleep 1
check "opencode: a run that ignores TERM is killed after the grace period, exit 124" '[ "$rc" = 124 ] && [ "$el" -lt 30 ] && grep -q "stubborn partial" <<<"$out"'
check "opencode: the OpenCode process itself is gone after the time limit (no orphan)" '! kill -0 "$(cat "$T/stub.pid")" 2>/dev/null'

# the real sandbox: opencode.sh itself under bwrap, with a fake opencode kept outside /tmp (skipped without bwrap)
if bwrap --ro-bind / / true >/dev/null 2>&1; then
  FB=$(mktemp -d /var/tmp/oc-test-bin.XXXXXX); trap 'rm -rf "$T" "$FB"' EXIT   # /var/tmp: not hidden by the sandbox tmpfs, not in the worktree
  cat > "$FB/opencode" <<'C'
#!/usr/bin/env bash
r() { printf '{"type":"text","sessionID":"ses_sbx12345","part":{"type":"text","text":"%s"}}\n' "$1"; }
{ echo x > /etc/cook4probe; } 2>/dev/null && r "etc=WRITABLE" || r "etc=ro"
{ echo x > "$PWD/.cook2/g"; } 2>/dev/null && r "cook2=WRITABLE" || r "cook2=ro"
{ echo "gitdir: ./.x" > "$PWD/.git"; } 2>/dev/null && r "gitfile=WRITABLE" || r "gitfile=ro"
{ echo ok > "$PWD/new.txt"; } 2>/dev/null && r "wd=rw" || r "wd=READONLY"
[ -e "$HOME/.ssh" ] && r "ssh=VISIBLE" || r "ssh=hidden"
[ -z "${GH_TOKEN:-}" ] && r "token=unset" || r "token=LEAKED"
r "tmpdir=${TMPDIR:-unset}"
echo '{"type":"step_finish","sessionID":"ses_sbx12345","part":{"reason":"stop","tokens":{"total":1}}}'
C
  chmod +x "$FB/opencode"
  mkdir -p "$T/home/.ssh" "$T/wd/.cook2" && echo "gitdir: /nonexistent/gitdir" > "$T/wd/.git"; cd "$T/wd"
  out=$(env -u COOK4_OC_NOSANDBOX HOME="$T/home" GH_TOKEN=ghp_leak TMPDIR="$T/home" PATH="$FB:$PATH" COOK4_CODEX_HOME="$T/oc" "$SH" exec "x" 2>&1); rc=$?
  check "sandbox: runs and finishes" '[ "$rc" = 0 ] && grep -q "session id: ses_sbx12345" <<<"$out"'
  check "sandbox: / and .cook2 read-only, worktree writable" 'grep -q "^etc=ro" <<<"$out" && grep -q "^cook2=ro" <<<"$out" && grep -q "^wd=rw" <<<"$out" && [ "$(cat "$T/wd/new.txt")" = ok ]'
  check "sandbox: .git as a FILE is read-only (cannot be repointed), unchanged on disk" 'grep -q "^gitfile=ro" <<<"$out" && grep -q "gitdir: /nonexistent/gitdir" "$T/wd/.git"'
  check "sandbox: home hidden, no GH_TOKEN, TMPDIR fixed to /tmp" 'grep -q "^ssh=hidden" <<<"$out" && grep -q "^token=unset" <<<"$out" && grep -qx "tmpdir=/tmp" <<<"$out"'
  cd "$T/plain"
else echo "skip sandbox tests (bwrap cannot start here)"; fi

# phase.sh, Codex profile: a session-id-looking line inside the transcript must not become the saved session
cd "$T/repo" && printf '%s\n' "$T/api" > .cook2/S9/codex-home; : > "$FAKE_LOG"
out=$(COOK2_SPRINT=S9 COMPOSE_PROJECT_NAME=codex-test FAKE_PROVIDER=xingchi FAKE_NOISE=1 FAKE_TOUCH="$T/repo/impl.txt" \
  bash scripts/cook2-helpers/phase.sh S9-01 S9-01a cook2/S9-01a-x 2>&1); rc=$?
check "session id: only the whole-line id is saved, transcript noise is not" '[ "$rc" = 0 ] && [ "$(cat .cook2/S9/S9-01/codex-S9-01a.session)" = 00000000-0000-0000-0000-000000000000 ]'
# the opencode fake as in the first block (text + two steps)
cat > "$T/bin/opencode" <<'C'
#!/usr/bin/env bash
echo "key=${FAKE_API_KEY:-none} args=$*" >> "$FAKE_LOG"
[ -n "${FAKE_TOUCH:-}" ] && echo "change $RANDOM" >> "$FAKE_TOUCH"
echo '{"type":"text","sessionID":"ses_abc12345","part":{"type":"text","text":"working"}}'
echo '{"type":"step_finish","sessionID":"ses_abc12345","part":{"reason":"tool-calls","tokens":{"total":100}}}'
echo '{"type":"step_finish","sessionID":"ses_abc12345","part":{"reason":"stop","tokens":{"total":23}}}'
C
# phase.sh with the opencode profile: provider, session id and tokens reach the report and the metrics line
cd "$T/repo" && printf '%s\n' "$T/oc" > .cook2/S9/codex-home; : > "$FAKE_LOG"
out=$(COOK2_SPRINT=S9 COMPOSE_PROJECT_NAME=codex-test FAKE_TOUCH="$T/repo/impl.txt" bash scripts/cook2-helpers/phase.sh S9-01 S9-01a cook2/S9-01a-x 2>&1); rc=$?
check "opencode flow: phase.sh passes and reports provider, tokens, session" '[ "$rc" = 0 ] && grep -q "codex: exit 0, provider xingchi, tokens used 123, session ses_abc12345" <<<"$out"'
check "opencode flow: session id saved for the next resume" '[ "$(cat .cook2/S9/S9-01/codex-S9-01a.session)" = ses_abc12345 ]'

[ "$fails" = 0 ] && echo "codex.test.sh: all passed" || { echo "codex.test.sh: $fails failed"; exit 1; }
