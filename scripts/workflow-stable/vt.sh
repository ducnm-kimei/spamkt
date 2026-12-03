#!/usr/bin/env bash
# Web tests (Vitest, project @spamkt/web) without network or database, summary lines only
# (.claude/skills/workflow-stable/SKILL.md §6.4). Uses `make web-test` (tools container, the Compose project's own
# node_modules volume), so it runs under this worktree's COMPOSE_PROJECT_NAME.
#
#   scripts/workflow-stable/vt.sh [lines]      # default 40 summary lines
# Exit: make's exit code. Full log: .cook2/vt-last.log
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
LINES=${1:-40}
mkdir -p .cook2
make web-test > .cook2/vt-last.log 2>&1
rc=$?
CLEAN=$(sed -E $'s/\x1b\\[[0-9;]*m//g' .cook2/vt-last.log)
# Detail lines are capped, but the totals (Test Files / Tests) are always printed last, even past the cap.
printf '%s\n' "$CLEAN" | grep -E 'FAIL|Error|failed|expected' | grep -vE '^ *(Test Files|Tests) ' | head -n "$LINES"
printf '%s\n' "$CLEAN" | grep -E '^ *(Test Files|Tests) '
exit "$rc"
