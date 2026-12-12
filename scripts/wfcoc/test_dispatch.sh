#!/usr/bin/env bash
# Tests of scripts/wfcoc/dispatch.sh with fake `claude` and `opencode.sh` binaries (no Docker, no real model):
#   bash scripts/wfcoc/test_dispatch.sh   (exit 0 = pass)
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
DISPATCH="$SRC/scripts/wfcoc/dispatch.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/wfcoc-dispatch.XXXXXX")
trap 'rm -rf "$T"' EXIT
fail=0
check() { if "$1"; then printf 'ok      %s\n' "$1"; else printf 'FAIL    %s\n' "$1"; fail=1; fi; }

MARK="$T/mark"; export MARK
WFC_CLAUDE_BIN="$T/fake-claude"; WFC_OPENCODE_SH="$T/fake-opencode.sh"; WFC_OC_AUTH="$T/none.json"
export WFC_CLAUDE_BIN WFC_OPENCODE_SH WFC_OC_AUTH

cat > "$WFC_CLAUDE_BIN" <<'SH'
#!/usr/bin/env bash
printf 'claude %s\n' "$*" >> "$MARK"
if [ "${FAKE_CLAUDE:-0}" = quota ]; then echo "Claude usage limit reached; resets 3pm (Asia/Saigon)" >&2; exit 1; fi
if [ "${FAKE_CLAUDE:-0}" = edit ]; then echo "edited by reviewer" >> tracked.txt; fi
exit "${FAKE_CLAUDE_RC:-0}"
SH
cat > "$WFC_OPENCODE_SH" <<'SH'
#!/usr/bin/env bash
printf 'opencode %s\n' "$*" >> "$MARK"
if [ "${FAKE_OC:-0}" = quota ]; then echo "opencode error: 429 rate limit" >&2; exit 1; fi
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
  "$DISPATCH" brainstorm --complexity low --prompt x --log "$T/log1" >/dev/null 2>&1 || return 1
  grep -q '^claude ' "$MARK" && grep -q -- '--model sonnet' "$MARK" && ! grep -q '^opencode' "$MARK"
}
t_fallback() {
  rm -f "$MARK"
  FAKE_CLAUDE=quota "$DISPATCH" brainstorm --complexity low --prompt x --log "$T/log2" >/dev/null 2>&1 || return 1
  grep -q '^claude ' "$MARK" && grep -q -- '--model sonnet' "$MARK" && grep -q '^opencode' "$MARK" && grep -qi 'fallback' "$T/log2"
}
t_never_downgrade() {
  rm -f "$MARK"
  FAKE_CLAUDE=quota "$DISPATCH" review --risk R3 --prompt x --log "$T/log3" >/dev/null 2>&1
  [ $? -eq 3 ] && grep -q '^claude ' "$MARK" && grep -q -- '--model opus' "$MARK" && ! grep -q '^opencode' "$MARK"
}
t_orchestrate() {
  rm -f "$MARK"
  "$DISPATCH" orchestrate --prompt x --log "$T/log4" >/dev/null 2>&1 || return 1
  grep -q '^opencode' "$MARK" && ! grep -q '^claude' "$MARK"
}
t_missing_prompt() {
  "$DISPATCH" brainstorm --complexity low >/dev/null 2>&1
  [ $? -eq 2 ]
}
t_real_failure_not_retried() {
  rm -f "$MARK"
  FAKE_CLAUDE_RC=9 "$DISPATCH" brainstorm --complexity low --prompt x --log "$T/log5" >/dev/null 2>&1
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

check t_dry
check t_claude_ok
check t_fallback
check t_never_downgrade
check t_orchestrate
check t_missing_prompt
check t_real_failure_not_retried
check t_artifacts_copied_from_opencode
check t_artifacts_cleaned_on_failure
check t_review_isolated
check t_log_dir_created

[ "$fail" = 0 ] && echo "PASS" || { echo "FAIL"; exit 1; }
