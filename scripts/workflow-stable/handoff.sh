#!/usr/bin/env bash
# End this session's work: the runner closes it and starts a new one from state.json (SKILL.md §5).
#
#   scripts/workflow-stable/handoff.sh "<why>"            # save state.json first, end the turn right after
#   scripts/workflow-stable/handoff.sh --budget "<why>"   # full OpenCode near its 100-call limit, summary in .cook2/<T>/handoff-notes.md
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
TAG=""; [ "${1:-}" = --budget ] && { TAG="[budget] "; shift; }
WHY=${1:?usage: handoff.sh [--budget] "<why>"}
[ -z "$TAG" ] || [ -s ".cook2/$COOK2_SPRINT/handoff-notes.md" ] || cook2_die "--budget: write .cook2/$COOK2_SPRINT/handoff-notes.md first"
[ -f ".cook2/$COOK2_SPRINT/state.json" ] || cook2_die "no state.json; save the state first"
mkdir -p ".cook2/$COOK2_SPRINT/runner"
printf '%s%s\n' "$TAG" "$WHY" | head -1 | cut -c1-120 > ".cook2/$COOK2_SPRINT/runner/handoff"
echo "handoff recorded; end your turn now, the runner will open a new session"
