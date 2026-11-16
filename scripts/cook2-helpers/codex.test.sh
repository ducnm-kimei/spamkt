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
[ -n "${FAKE_TOUCH:-}" ] && echo "change $RANDOM" >> "$FAKE_TOUCH"
exit 0
C
chmod +x "$T/bin/codex"
export PATH="$T/bin:$PATH" FAKE_LOG="$T/calls.log"
unset COOK4_CODEX_HOME CODEX_HOME FAKE_API_KEY COOK2_SPRINT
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

[ "$fails" = 0 ] && echo "codex.test.sh: all passed" || { echo "codex.test.sh: $fails failed"; exit 1; }
