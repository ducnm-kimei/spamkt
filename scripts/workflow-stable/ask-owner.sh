#!/usr/bin/env bash
# The run needs the owner: record it and notify (SKILL.md §7). The runner parks and stops the stack.
#
#   scripts/workflow-stable/ask-owner.sh "<one line, no customer data>"
# The event is logged and shown as a desktop notification (cook2-progress.sh); no Remote Control, no ntfy. Then end the turn. The next state.json write, after the owner answers, clears the wait.
set -uo pipefail
# shellcheck source=common.sh
. "$(dirname "$0")/common.sh"
MSG=${1:?usage: ask-owner.sh "<message>"}
python3 - ".cook2/$COOK2_SPRINT/state.json" <<'PY'
import datetime as dt, json, sys
p = sys.argv[1]
try:
    s = json.load(open(p))
except (OSError, ValueError):
    s = {}
s["step_before_owner"] = s.get("step", "")
s["step"] = "needs_owner"
s["updated_at"] = dt.datetime.now(dt.timezone.utc).strftime("%FT%TZ")
json.dump(s, open(p, "w"), ensure_ascii=False)
PY
scripts/cook2-progress.sh event "$COOK2_SPRINT" "Cần bạn: $MSG"
echo "recorded; add it to OWNER-REPORT.md if it needs a decision, then end the turn"
