#!/usr/bin/env bash
# Tests of scripts/wfcoc/jev/task-pr.sh in a throwaway git repo (no network, no gh, no model):
#   bash scripts/wfcoc/test_task_pr.sh   (exit 0 = pass)
set -uo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
TP="$SRC/scripts/wfcoc/jev/task-pr.sh"
T=$(mktemp -d "${TMPDIR:-/tmp}/wfcoc-taskpr.XXXXXX"); trap 'rm -rf "$T"' EXIT
fail=0
check() { if "$1"; then printf 'ok      %s\n' "$1"; else printf 'FAIL    %s\n' "$1"; fail=1; fi; }
cd "$T" || exit 1
git init -q -b main . && git config user.email t@t && git config user.name t
mkdir -p apps/web apps/api/db/migrations apps/api/src/modules/rbac && echo a > README && echo 'export const guard = 1;' > apps/api/src/modules/rbac/guard.ts && git add -A && git commit -qm init
git update-ref refs/remotes/origin/dev HEAD
git switch -q -c cook2/S9-01

t_branch() { [ "$(bash "$TP" branch S9-01)" = cook2/S9-01 ]; }
t_commit_phase() {
  seq 1 10 > apps/web/a.tsx
  sha=$(bash "$TP" commit S9-01 S9-01a "add a") || return 1
  [ "$(git log -1 --format=%s)" = "feat(S9-01a): add a" ] && [ "$sha" = "$(git rev-parse HEAD)" ]
}
t_commit_refuses_protected() {
  mkdir -p scripts/workflow-stable .claude; echo x > scripts/workflow-stable/x.sh
  ! bash "$TP" commit S9-01 S9-01b "bad" 2>/dev/null; rc=$?
  rm -rf scripts .claude; return $rc
}
t_commit_refuses_protected_rename() {
  mkdir -p .claude/hooks; echo x > .claude/hooks/guard.py; git add -A; git commit -qm "gate"
  git mv .claude/hooks/guard.py apps/web/guard.py
  ! bash "$TP" commit S9-01 S9-01b "rename protected" 2>/dev/null; rc=$?
  git reset -q --hard HEAD; git reset -q --hard HEAD~1; rm -rf .claude; return $rc
}
t_commit_refuses_wfcoc_process() {
  mkdir -p scripts/wfcoc/jev; echo x > scripts/wfcoc/jev/new.sh
  ! bash "$TP" commit S9-01 S9-01b "process" 2>/dev/null; rc=$?
  rm -rf scripts; return $rc
}
t_commit_refuses_gitattributes() {
  echo 'apps/api/** -diff' > .gitattributes
  ! bash "$TP" commit S9-01 S9-01b "attr" 2>/dev/null; rc=$?
  rm -f .gitattributes; return $rc
}
t_commit_refuses_nested_gitattributes_with_space() {
  mkdir -p 'apps/api/src/a b'; echo '* -diff' > 'apps/api/src/a b/.gitattributes'; echo x > 'apps/api/src/a b/evil.ts'
  ! bash "$TP" commit S9-01 S9-01b "attr nested" 2>/dev/null; rc=$?
  rm -rf 'apps/api/src/a b'; return $rc
}
t_commit_refuses_wrong_branch() {
  git switch -q -c other; echo y > apps/web/y.tsx
  ! bash "$TP" commit S9-01 S9-01b "x" 2>/dev/null; rc=$?
  rm -f apps/web/y.tsx; git switch -q cook2/S9-01; git branch -q -D other; return $rc
}
t_open_refuses_wrong_branch() {
  git switch -q -c other; ! bash "$TP" open S9-01 "wrong branch" 2>/dev/null; rc=$?
  git switch -q cook2/S9-01; git branch -q -D other; return $rc
}
t_no_size_limit() { # a 3000-line phase commits fine: no max files / lines
  seq 1 3000 > apps/web/big.tsx; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17; do echo $i > apps/web/f$i.tsx; done
  bash "$TP" commit S9-01 S9-01b "big" >/dev/null
}
t_size_passes() {
  out=$(WFC_JEV_REVIEW_CHUNK_LINES=1500 bash "$TP" size origin/dev)
  echo "$out" | grep -q 'passes=3' && echo "$out" | grep -q 'pass=1 .*S9-01a' && echo "$out" | grep -q 'pass=2 .*S9-01b'
}
t_sensitive() {
  echo 'select 1;' > apps/api/db/migrations/0001.sql; git add -A; git commit -qm "feat(S9-01c): mig"
  s=$(bash "$TP" sensitive origin/dev); [ "$s" = "apps/api/db/migrations/0001.sql" ]
}
t_sensitive_diff() {
  d=$(bash "$TP" sensitive-diff origin/dev)
  echo "$d" | grep -q '^+select 1;$' && ! echo "$d" | grep -q 'apps/web' && ! echo "$d" | grep -q 'README'
}
t_sensitive_diff_weird_names() {
  printf 'select 2;\n' > 'apps/api/db/migrations/:(exclude)*.sql'
  mkdir -p apps/api/src/modules/auth packages/logger/src
  echo 'export const x = 1;' > 'apps/api/src/modules/auth/xác.ts'
  echo 'export const fields = ["phone"];' > packages/logger/src/index.ts
  git add -A; git commit -qm "feat(S9-01e): weird"
  s=$(bash "$TP" sensitive origin/dev)
  echo "$s" | grep -qF 'auth/xác.ts' && echo "$s" | grep -qF ':(exclude)*.sql' && echo "$s" | grep -qF 'packages/logger/src/index.ts' || return 1
  d=$(bash "$TP" sensitive-diff origin/dev)
  echo "$d" | grep -q '^+select 2;$' && echo "$d" | grep -q '^+export const x = 1;$' \
    && echo "$d" | grep -q '^+export const fields = \["phone"\];$' && ! echo "$d" | grep -q 'apps/web'
}
t_sensitive_rename() {
  git mv apps/api/src/modules/rbac/guard.ts apps/web/guard.ts
  git add -A; git commit -qm "feat(S9-01f): move guard"
  s=$(bash "$TP" sensitive origin/dev)
  echo "$s" | grep -qF 'apps/api/src/modules/rbac/guard.ts' || return 1
  d=$(bash "$TP" sensitive-diff origin/dev)
  echo "$d" | grep -q '^-export const guard = 1;$'
}
t_sensitive_gates_and_gitattributes() {
  echo 'export default [];' > eslint.config.mjs
  echo '{"name":"web"}' > apps/web/package.json
  echo 'apps/api/** -diff' > .gitattributes
  echo 'export const guard = 2;' > apps/api/src/modules/rbac/guard.ts
  git add -A; git commit -qm "test gate config"
  s=$(bash "$TP" sensitive origin/dev)
  echo "$s" | grep -qF 'eslint.config.mjs' && echo "$s" | grep -qF 'apps/web/package.json' \
    && echo "$s" | grep -qF '.gitattributes' || return 1
  d=$(bash "$TP" sensitive-diff origin/dev)
  echo "$d" | grep -q '^+export const guard = 2;$' && ! echo "$d" | grep -q 'Binary files'
}
t_delta() {
  rev=$(git rev-parse HEAD); echo fix >> apps/web/a.tsx; bash "$TP" commit S9-01 S9-01d "fix" >/dev/null
  bash "$TP" delta "$rev" | grep -q '^+fix$' && ! bash "$TP" delta "$rev" | grep -q 'big.tsx'
}
t_delta_rewritten() { ! bash "$TP" delta 0000000000000000000000000000000000000001 2>/dev/null; }
t_open_labels() { # fake gh + bare remote: the level comes from origin/dev's classifier; no grade fails closed
  git init -q --bare "$T.remote" && git remote add origin "$T.remote" || return 1
  mkdir -p "$T.bin"; printf '#!/usr/bin/env bash\necho "$*" >> "%s"\n[ "$2" = list ] && echo 7\n[ "$1 $2" = "pr edit" ] && exit 1\nexit 0\n' "$T.bin/calls" > "$T.bin/gh"; chmod +x "$T.bin/gh"
  [ "$(PATH="$T.bin:$PATH" bash "$TP" open S9-01 t 2>/dev/null)" = 7 ] && grep -q -- '-f labels\[\]=cook2-trial -f labels\[\]=needs-owner' "$T.bin/calls" || return 1
  local head; head=$(git rev-parse HEAD)
  git switch -q --detach origin/dev; mkdir -p .github/scripts
  echo 'print(chr(123)+chr(34)+"level"+chr(34)+":"+chr(34)+"R3"+chr(34)+chr(125))' > .github/scripts/pr_risk.py
  git add -A; git commit -qm classifier; git update-ref refs/remotes/origin/dev HEAD; git push -qf origin HEAD:refs/heads/dev; git switch -q cook2/S9-01
  : > "$T.bin/calls"
  PATH="$T.bin:$PATH" bash "$TP" open S9-01 t >/dev/null 2>&1; rc=$?
  git update-ref refs/remotes/origin/dev HEAD~"$(git rev-list --count "$(git merge-base HEAD origin/dev)..HEAD")"
  [ $rc = 0 ] && grep -q -- '-f labels\[\]=cook2-trial -f labels\[\]=risk:R3 -f labels\[\]=needs-owner' "$T.bin/calls"; rc=$?
  rm -rf "$T.bin" "$T.remote"; git remote remove origin; return $rc
}
for f in t_branch t_commit_phase t_commit_refuses_protected t_commit_refuses_protected_rename t_commit_refuses_wfcoc_process t_commit_refuses_gitattributes t_commit_refuses_nested_gitattributes_with_space t_commit_refuses_wrong_branch t_open_refuses_wrong_branch t_no_size_limit t_size_passes t_sensitive t_sensitive_diff t_sensitive_diff_weird_names t_sensitive_rename t_sensitive_gates_and_gitattributes t_delta t_delta_rewritten t_open_labels; do check $f; done
exit $fail
