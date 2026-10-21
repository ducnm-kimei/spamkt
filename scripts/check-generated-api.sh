#!/bin/sh
# Drift gate for generated API files (S0-05). Run right after `make gen` (`make gen-check` does both):
# every listed file must be tracked by git and identical to its committed version. A stale, missing,
# deleted or untracked output fails, so CI never accepts a regenerated file nobody committed.
#
#   scripts/check-generated-api.sh apps/api/openapi.json apps/web/lib/api/schema.d.ts
set -u
[ "$#" -gt 0 ] || { echo "usage: scripts/check-generated-api.sh <generated file>..." >&2; exit 2; }
fail=0
for f in "$@"; do
  if ! git ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
    echo "::error file=$f::$f is not committed. Run make gen and commit the generated file." >&2
    fail=1
  elif ! git diff --quiet -- "$f"; then
    git --no-pager diff --stat -- "$f" >&2
    echo "::error file=$f::$f is out of date. Run make gen and commit the regenerated file." >&2
    fail=1
  fi
done
exit "$fail"
