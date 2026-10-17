#!/usr/bin/env bash
# Push one cook notification to the phone through ntfy (agent-workflow.md §8).
#
#   scripts/cook-notify.sh "Cần review PR #12 S0-01a (RLS, 3 file, +120/−0)"
#
# The URL comes from COOK_NTFY_URL, or from .cook/notify.env written by cook-runner.sh
# (a `claude --bg` session may not inherit the runner's environment). No URL → no-op.
# Never put customer personal data in a message: an ntfy topic is readable by anyone who knows it.
set -u
msg=${1:?usage: scripts/cook-notify.sh <message>}
cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" || exit 0
url=${COOK_NTFY_URL:-}
if [ -z "$url" ] && [ -f .cook/notify.env ]; then
  url=$(sed -n 's/^COOK_NTFY_URL=//p' .cook/notify.env | head -1)
fi
[ -n "$url" ] || exit 0
args=(-s -m 10 -H "Title: ${COOK_NTFY_TITLE:-cook}")
[ -n "${COOK_NTFY_CLICK:-}" ] && args+=(-H "Click: $COOK_NTFY_CLICK")   # tap the notification → open the PR
curl "${args[@]}" --data-raw "$msg" "$url" >/dev/null 2>&1 || true
