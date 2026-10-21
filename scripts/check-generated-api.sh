#!/bin/sh
# Drift gate for generated API files (S0-05). `make gen-check` runs it in the tools container right
# after `make gen`, on a clean checkout. Everything is compared with the commit (HEAD), not the index:
#   1. each listed file must exist in HEAD and match it (a stale, deleted, never-committed or ignored
#      output fails);
#   2. the working tree must have no other change and no new untracked file, so output from any
#      generator (including ones added later) has to be committed too.
#
#   scripts/check-generated-api.sh apps/api/openapi.json apps/web/lib/api/schema.d.ts
set -u
[ "$#" -gt 0 ] || { echo "usage: scripts/check-generated-api.sh <generated file>..." >&2; exit 2; }
git rev-parse --verify -q HEAD >/dev/null ||
  { echo "check-generated-api: no git commit here (in a git worktree, run it from the main checkout)" >&2; exit 2; }
fail=0
for f in "$@"; do
  if ! git cat-file -e "HEAD:$f" 2>/dev/null; then
    echo "::error file=$f::$f is not committed. Run make gen and commit the generated file." >&2
    fail=1
  elif ! git diff --quiet HEAD -- "$f"; then
    git --no-pager diff --stat HEAD -- "$f" >&2
    echo "::error file=$f::$f is out of date. Run make gen and commit the regenerated file." >&2
    fail=1
  fi
done
changed=$(git status --porcelain --untracked-files=all) || exit 2
if [ -n "$changed" ]; then
  printf '%s\n' "$changed" >&2
  echo "::error::make gen left the files above changed or untracked. Run make gen and commit them." >&2
  fail=1
fi
exit "$fail"
