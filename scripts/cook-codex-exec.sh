#!/usr/bin/env bash
# Run Codex as the executor for one cook work item (T0-T2) inside an isolated git worktree.
# Usage: cook-codex-exec.sh <worktree-dir> <prompt-file> <out-dir> [low|medium|high] [timeout-seconds]
# Writes <out-dir>/codex.log (full log) and <out-dir>/result.md (Codex's final report, the only
# thing the Claude coordinator reads). Exit code = Codex exit code (142 = timed out).
set -u
wt=$1; prompt=$2; out=$3; effort=${4:-medium}; limit=${5:-5400}
mkdir -p "$out"
[ -d "$wt/.git" ] || [ -f "$wt/.git" ] || { echo "not a git worktree: $wt" >&2; exit 2; }
perl -e 'alarm shift; exec @ARGV' "$limit" \
  codex exec --dangerously-bypass-approvals-and-sandbox --ephemeral \
    -C "$wt" -c model_reasoning_effort="$effort" \
    -o "$out/result.md" - < "$prompt" > "$out/codex.log" 2>&1
rc=$?
grep -E "tokens used" "$out/codex.log" | tail -1 >> "$out/result.md" 2>/dev/null
exit $rc
