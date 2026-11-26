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
sed -E $'s/\x1b\\[[0-9;]*m//g' .cook2/vt-last.log | grep -E 'FAIL|Test Files|Tests |Error|failed|expected' | head -n "$LINES"
exit "$rc"
