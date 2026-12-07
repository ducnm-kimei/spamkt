#!/usr/bin/env bash
# Is this task / sprint already finished? Exit 0 = finished (never open a session for it), 1 = not finished.
#   scripts/workflow-stable/finished.sh task   <S6-03>  # done mark <main>/.cook2/done/<task>, OR the row is `done` on origin/dev
#   scripts/workflow-stable/finished.sh sprint <S6>     # sprint-gate.json ok:true AND every task row of the sprint `done` on origin
# The done mark is written by a green TASK gate (mark-done.sh); the table on origin is the source of truth, the mark only a
# fast path that also covers the window before the docs PR merges (ported from workshopman-crm, 24/11/2026).
set -uo pipefail
KIND=${1:-}; ID=${2:-}; BASE=dev # spamkt has only dev; an inherited COOK2_BASE is ignored
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/../cook2-lib.sh"
main=$(cook_main); [ -n "$main" ] || exit 1
[ -n "$ID" ] || { echo "usage: finished.sh task|sprint <id>" >&2; exit 2; }
table() { # $1 sprint -> table text on origin/<base> ("" when unreadable)
  [ -n "${COOK2_FIN_TABLE:-}" ] && { cat "$COOK2_FIN_TABLE"; return; }   # tests
  timeout 20 git -C "$main" fetch -q origin "$BASE" 2>/dev/null
  git -C "$main" show "origin/$BASE:docs/plan/tasks/$1.md" 2>/dev/null
}
# Rows: "| <id> | ... | <status> |"; status is the last cell. Here-strings, not pipes (grep -q + pipefail = SIGPIPE).
case "$KIND" in
  task)
    cook2_is_task "$ID" || exit 1
    [ -e "$main/.cook2/done/$ID" ] && exit 0
    t=$(table "${ID%%-*}"); grep -qE "^\| $ID \| .*\| *done( |\(|\|)" <<<"$t" ;;
  sprint)
    cook2_is_sprint "$ID" || exit 1
    grep -q '"ok":true' "$(cook2_wt "$ID")/.cook2/$ID/sprint-gate.json" 2>/dev/null \
      || grep -q '"ok":true' "$main/.cook2/$ID/sprint-gate.json" 2>/dev/null || exit 1
    t=$(table "$ID"); [ -n "$t" ] || exit 1
    rows=$(grep -cE "^\| $ID-[0-9]+[a-z]? \|" <<<"$t"); [ "$rows" -gt 0 ] || exit 1
    open=$(grep -E "^\| $ID-[0-9]+[a-z]? \|" <<<"$t" | grep -vcE '\| *done( |\(|\|)')
    [ "$open" -eq 0 ] ;;
  *) echo "usage: finished.sh task|sprint <id>" >&2; exit 2 ;;
esac
