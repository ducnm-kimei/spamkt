#!/usr/bin/env bash
# Tests of the cook3 implementer path of scripts/workflow-stable/phase.sh, no Docker, no real Claude or Codex:
# a throwaway repo with a bare origin, fake `claude`/`codex` on PATH and a fake verify.sh (red once, then green).
# Run by make hooks-test.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fails=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

git init -q --bare -b dev "$T/origin.git"
git clone -q "$T/origin.git" "$T/repo" 2>/dev/null
cd "$T/repo" || exit 1
git config user.email t@example.invalid && git config user.name t
mkdir -p scripts && cp -R "$SRC/scripts/workflow-stable" scripts/; cp "$SRC/scripts/cook2-lib.sh" scripts/
cat > scripts/workflow-stable/verify.sh <<'V'
#!/usr/bin/env bash
. "$(dirname "$0")/common.sh"
W=$(cook2_dir "$1"); n=$(( $(cat "$W/verify-count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$W/verify-count"
echo "light=${COOK2_VERIFY_LIGHT:-unset}" >> "$W/verify-modes"
[ "$n" -ge 2 ] && exit 0
echo "FAKE-RED: test x failed" > "$W/verify-$2.txt"; exit 1
V
printf '.cook2/\n' > .gitignore
git add -A && git commit -qm init && git push -q origin HEAD:dev
mkdir -p "$T/bin" .cook2/S9/S9-01
cat > "$T/bin/claude" <<'C'
#!/usr/bin/env bash
n=$(ls "$FAKE_DIR" | wc -l); printf '%s\n' "$*" > "$FAKE_DIR/call-$((n + 1))"; echo claude >> "$FAKE_LOG"
[ -z "${TYPESAFE_API_KEY:-}" ] || { echo 'Jev credential reached a code worker' >&2; exit 19; }
[ -n "${FAKE_CLAUDE_FAIL:-}" ] && exit "$FAKE_CLAUDE_FAIL"
echo "change $RANDOM" >> impl.txt
echo '{"result":"done: impl.txt","usage":{"input_tokens":11,"cache_read_input_tokens":22,"output_tokens":33},"total_cost_usd":0.5,"num_turns":3}'
C
cat > "$T/bin/codex" <<'C'
#!/usr/bin/env bash
echo "codex $*" >> "$FAKE_LOG"; echo "session id: 00000000-0000-0000-0000-000000000000"; echo "change" >> impl.txt
C
chmod +x "$T/bin/claude" "$T/bin/codex"
mkdir -p "$T/calls"
export PATH="$T/bin:$PATH" FAKE_LOG="$T/calls.log" FAKE_DIR="$T/calls" COOK2_SPRINT=S9 COMPOSE_PROJECT_NAME=cook3-phase-test
export TYPESAFE_API_KEY=not-for-code-workers
unset COOK2_IMPLEMENTER COOK2_OC_MODEL COOK2_OC_PROVIDER COOK2_OC_PROVIDERS COOK2_OC_ENV COOK2_OC_SCRIPT COOK2_AUTO_FIX COOK3_COMPLEXITY COOK3_RISK COOK3_MODEL COOK3_EFFORT COOK3_BUDGET_USD COOK2_RESUME COOK2_RESUME_KIND   # a runner's or lane's own environment must not change what these tests prove
# The tests below prove the opt-in per-phase check (COOK2_PHASE_VERIFY=1); the default (no check) is tested at the end.
export COOK2_PHASE_VERIFY=1
echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01a.md
echo '{"complexity": "medium"}' > .cook2/S9/state.json

out=$(bash scripts/workflow-stable/phase.sh S9-01 S9-01a cook2/S9-01a-x 2>&1); rc=$?
W=.cook2/S9/S9-01
check "the Claude implementer is the only one and passes after one automatic round" '[ "$rc" = 0 ] && grep -q "implementer: claude" <<<"$out" && grep -q "VERIFY: pass after 1 automatic rounds" <<<"$out"'
check "never calls codex" '! grep -q "^codex" "$FAKE_LOG"'
check "first run: complexity from state.json -> sonnet, effort medium, \$10, json output, no session kept" \
  'grep -q -- "--model sonnet --effort medium --max-budget-usd 10 --permission-mode bypassPermissions --no-session-persistence --output-format json" "$T/calls/call-1"'
check "first run carries the phase prompt and the no-commit rule" 'grep -q "write impl.txt" "$T/calls/call-1" && grep -q "Do NOT commit, push" "$T/calls/call-1"'
check "automatic round is a follow-up run with the verify excerpt, half budget" \
  'grep -q "FOLLOW-UP run of phase S9-01a" "$T/calls/call-2" && grep -q "FAKE-RED" "$T/calls/call-2" && grep -q -- "--max-budget-usd 5 " "$T/calls/call-2" && ! grep -q "write impl.txt" "$T/calls/call-2"'
check "report and usage recorded" 'grep -q "done: impl.txt" "$W/claude-S9-01a.log" && grep -q "cost_usd=0.5" "$W/metrics.md" && [ -f "$W/claude-S9-01a-2.json" ]'

# Session fix round 2 on an R3 phase: opus, effort capped at medium.
rm -f "$W/verify-count" "$T"/calls/*; : > "$FAKE_LOG"; echo 1 > "$W/fix-rounds-S9-01a"
out=$(COOK2_RESUME="fix the null check" COOK3_RISK=R3 bash scripts/workflow-stable/phase.sh S9-01 S9-01a cook2/S9-01a-x 2>&1)
check "session fix round 2 escalates to opus, caps effort and counts the round" 'grep -q -- "--model opus --effort medium" "$T/calls/call-1" && grep -q "fix the null check" "$T/calls/call-1" && [ "$(cat "$W/fix-rounds-S9-01a")" = 2 ]'

check "a wrong complexity is refused, not turned into medium" \
  '! COOK2_RESUME_KIND=continue COOK2_RESUME="x" COOK3_COMPLEXITY=High bash scripts/workflow-stable/phase.sh S9-01 S9-01a cook2/S9-01a-x >/dev/null 2>&1'

git checkout -q -- . 2>/dev/null; git clean -qfd -e .cook2 >/dev/null; git switch -q dev 2>/dev/null || git switch -q -c dev origin/dev
rm -f "$W/verify-count" "$W/fix-rounds-S9-01a"; : > "$FAKE_LOG"; echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01b.md
out=$(bash scripts/workflow-stable/phase.sh S9-01 S9-01b cook2/S9-01b-y 2>&1)


# OpenCode implementer (make workflow-stable-oc): the file .cook2/<target>/implementer selects it; a fake opencode.sh stands in.
git checkout -q -- . 2>/dev/null; git clean -qfd -e .cook2 >/dev/null; git switch -q dev 2>/dev/null || git switch -q -c dev origin/dev
cat > "$T/bin/oc.sh" <<'O'
#!/usr/bin/env bash
echo "oc $* model=$COOK2_OC_MODEL provider=${COOK2_OC_PROVIDER:-} key=${THIRDPARTY_API_KEY:+set} keyenv=${COOK2_OC_KEY_ENV:-} pkey=${OC_PROVIDER_KEY:-}" >> "$FAKE_LOG"; echo "change" >> impl.txt
[ -z "${TYPESAFE_API_KEY:-}" ] || { echo 'Jev credential reached OpenCode wrapper' >&2; exit 19; }
echo "session id: ses_abcdefgh12"; echo "tokens used"; echo 4321
O
chmod +x "$T/bin/oc.sh"; echo "THIRDPARTY_API_KEY=k-test" > "$T/oc.env"
export COOK2_OC_SCRIPT="$T/bin/oc.sh" COOK2_OC_ENV="$T/oc.env"
echo opencode > .cook2/S9/implementer; printf 'gpt-6.1-sol\nxingchi\n' > .cook2/S9/oc-model
printf '{"opencode-go":{"type":"api","key":"go-key-1"},"openai":{"type":"oauth","access":"x"}}' > "$T/auth.json"; export COOK2_OC_AUTH="$T/auth.json"
rm -f "$W/verify-count" "$W/fix-rounds-S9-01a" "$T"/calls/*; : > "$FAKE_LOG"; echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01c.md
out=$(bash scripts/workflow-stable/phase.sh S9-01 S9-01c cook2/S9-01c-z 2>&1); rc=$?
check "the implementer file selects OpenCode; an owner-pinned model (oc-model: model, provider) and the env key reach it; Claude is not called" \
  '[ "$rc" = 0 ] && grep -q "implementer: opencode" <<<"$out" && grep -q "^oc exec --sandbox workspace-write" "$FAKE_LOG" && grep -q "model=gpt-6.1-sol provider=xingchi key=set" "$FAKE_LOG" && ! grep -q "^claude" "$FAKE_LOG"'
check "automatic round resumes the OpenCode session" 'grep -q "^oc exec resume ses_abcdefgh12" "$FAKE_LOG" && [ "$(cat "$W/opencode-S9-01c.session")" = ses_abcdefgh12 ] && grep -q "opencode exec" "$W/metrics.md"'
# No pinned model: the phase's Claude tier picks the OpenCode model of models.json, with the provider key from the owner's login.
rm -f .cook2/S9/oc-model
for cx in medium high; do
  git checkout -q -- . 2>/dev/null; git clean -qfd -e .cook2 >/dev/null
  rm -f "$W/verify-count" "$W/fix-rounds-S9-01d" "$W/opencode-S9-01d.session"; : > "$FAKE_LOG"; echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01d.md
  COOK3_COMPLEXITY=$cx bash scripts/workflow-stable/phase.sh S9-01 S9-01d cook2/S9-01d-$cx >/dev/null 2>&1
  cp "$FAKE_LOG" "$T/oc-$cx.log"
done
check "a medium phase (sonnet tier) runs DeepSeek Flash on opencode-go with the login key in a variable" \
  'grep -q "model=deepseek-v4.1-flash provider=opencode-go key=set keyenv=OC_PROVIDER_KEY pkey=go-key-1" "$T/oc-medium.log"'
check "a high phase (opus tier) runs GLM 5.3 on opencode-go" 'grep -q "model=glm-5.3 provider=opencode-go" "$T/oc-high.log"'
check "the provider key never appears on the command line" '! grep -q "^oc .*go-key-1.* model=" "$T/oc-medium.log"'
# A one-line oc-model of before 09/12/2026 (no provider) keeps the old provider order: no provider is pinned.
git checkout -q -- . 2>/dev/null; git clean -qfd -e .cook2 >/dev/null
echo gpt-6.1-sol > .cook2/S9/oc-model; rm -f "$W/verify-count" "$W/fix-rounds-S9-01e"; : > "$FAKE_LOG"; echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01e.md
bash scripts/workflow-stable/phase.sh S9-01 S9-01e cook2/S9-01e-x >/dev/null 2>&1
check "a legacy one-line oc-model pins the model but no provider (openai, then xingchi as before)" 'grep -q "model=gpt-6.1-sol provider= key=set keyenv= " "$FAKE_LOG"'
# opencode-go without a login: refused before OpenCode starts, the xingchi key is never handed to it.
git checkout -q -- . 2>/dev/null; git clean -qfd -e .cook2 >/dev/null
rm -f .cook2/S9/oc-model "$W/verify-count" "$W/fix-rounds-S9-01f"; : > "$FAKE_LOG"; echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01f.md
echo '{"openai":{"type":"oauth"}}' > "$T/auth-none.json"
nl=$(COOK2_OC_AUTH="$T/auth-none.json" bash scripts/workflow-stable/phase.sh S9-01 S9-01f cook2/S9-01f-x 2>&1); nlrc=$?
check "no opencode-go login: refused (78), OpenCode is not called" '[ "$nlrc" = 78 ] && grep -q "no opencode-go login" <<<"$nl$(cat "$W/opencode-S9-01f.log" 2>/dev/null)" && ! grep -q "^oc " "$FAKE_LOG"'
check "a bad implementer is refused" '! COOK2_IMPLEMENTER=codex bash scripts/workflow-stable/phase.sh S9-01 S9-01c cook2/S9-01c-z >/dev/null 2>&1'

# Default since 10/12/2026: verify.sh runs in LIGHT mode (gen, fmt, migrate when needed), red still goes back automatically.
git checkout -q -- . 2>/dev/null; git clean -qfd -e .cook2 >/dev/null
rm -f "$W/verify-count" "$W/verify-modes" "$W/fix-rounds-S9-01g" "$T"/calls/*; : > "$FAKE_LOG"; echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01g.md
nv=$(COOK2_PHASE_VERIFY= COOK2_IMPLEMENTER=claude bash scripts/workflow-stable/phase.sh S9-01 S9-01g cook2/S9-01g-x 2>&1); nvrc=$?
check "default: verify.sh in light mode only, one automatic round, exit 0" '[ "$nvrc" = 0 ] && ! grep -qv "^light=1$" "$W/verify-modes" && grep -q "VERIFY: pass after 1 automatic rounds (light" <<<"$nv"'
check "default: the implementer is told no lint or test runs before review" 'grep -q "No test runs before review" "$T/calls/call-1" && ! grep -q "runs migrate, gen, fmt, lint" "$T/calls/call-1"'
check "COOK2_PHASE_VERIFY=1: full verify and the old prompt" 'grep -q "^light=0$" <(rm -f "$W/verify-count" "$W/verify-modes"; COOK2_IMPLEMENTER=claude bash scripts/workflow-stable/phase.sh S9-01 S9-01g cook2/S9-01g-x >/dev/null 2>&1; cat "$W/verify-modes")'
# Default mode, implementer fails: its exit code, verify.sh never runs.
git checkout -q -- . 2>/dev/null; git clean -qfd -e .cook2 >/dev/null
rm -f "$W/verify-count" "$W/verify-modes" "$W/fix-rounds-S9-01h"; echo "write impl.txt" > .cook2/S9/S9-01/prompt-S9-01h.md
COOK2_PHASE_VERIFY= COOK2_IMPLEMENTER=claude FAKE_CLAUDE_FAIL=7 bash scripts/workflow-stable/phase.sh S9-01 S9-01h cook2/S9-01h-x >/dev/null 2>&1; frc=$?
check "default: a failed implementer exits with its own code, no verify" '[ "$frc" = 7 ] && [ ! -f "$W/verify-count" ]'

[ "$fails" = 0 ] && echo "phase.test.sh: all ok" || { echo "phase.test.sh: $fails failed"; exit 1; }
