#!/usr/bin/env bash
# Record finished lanes in the task table WITHOUT waking the leader (leader-tick.sh --record calls it from the leader's runner;
# ported from workshopman-crm, 24/11/2026).
#   scripts/workflow-stable/record-done.sh <S6> [--dry-run]
# For every claim of the sprint with status `done`:
#   - row already `done` on origin/$COOK2_BASE -> release the claim;
#   - else, when the green task gate left its mark (.cook2/done/<task>: "<sha> <iso time>") -> mark-done.sh (one-row docs PR,
#     merged through merge-pr.sh --auto R1), then release the claim.
# Anything unusual (no mark, PR already open, merge refused) leaves the claim alone: leader-tick.sh keeps reporting
# `DONE <task>` and the leader handles it.
set -uo pipefail
S=${1:?usage: record-done.sh <S6> [--dry-run]}; DRY=0; [ "${2:-}" = "--dry-run" ] && DRY=1
[[ "$S" =~ ^S[0-9]+$ ]] || { echo "sprint must look like S6" >&2; exit 2; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/../cook2-lib.sh"
MAIN=$(cook_main); BASE=dev # spamkt has only dev; an inherited COOK2_BASE is ignored
cook2_timeout 20 git -C "$MAIN" fetch -q origin "$BASE" 2>/dev/null || exit 0
git -C "$MAIN" worktree prune 2>/dev/null
TBL="docs/plan/tasks/$S.md"
for c in "$MAIN"/.cook2/claims/"$S"-*; do
  [ -d "$c" ] || continue; t=${c##*/}
  [ "$(cat "$c/status" 2>/dev/null)" = "done" ] || continue
  if git -C "$MAIN" show "origin/$BASE:$TBL" 2>/dev/null | grep -qE "^\| $t \| .*\| *done( |\(|\|)"; then
    [ "$DRY" = 1 ] && { echo "would release $t (row done)"; continue; }
    "$HERE/../cook2-lanes.sh" release "$t" >/dev/null 2>&1; echo "record-done: $t already done, claim released"; continue
  fi
  mark="$MAIN/.cook2/done/$t"; [ -s "$mark" ] || continue
  read -r sha _ < "$mark"
  [ "$DRY" = 1 ] && { echo "would mark $t done (gate ${sha:0:7})"; continue; }
  if (cd "$MAIN" && cook2_timeout 400 bash "$HERE/mark-done.sh" "$t" "$sha" 2>&1 | tail -2) \
     && git -C "$MAIN" fetch -q origin "$BASE" 2>/dev/null \
     && git -C "$MAIN" show "origin/$BASE:$TBL" 2>/dev/null | grep -qE "^\| $t \| .*\| *done( |\(|\|)"; then
    "$HERE/../cook2-lanes.sh" release "$t" >/dev/null 2>&1; echo "record-done: $t recorded"
  else
    echo "record-done: $t not recorded yet (PR docs/$t-done open or refused); the leader decides" >&2
  fi
done
