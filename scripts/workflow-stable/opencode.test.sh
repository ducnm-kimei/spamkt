#!/usr/bin/env bash
# Test of the git rules inside the OpenCode sandbox (scripts/workflow-stable/opencode.sh): a fake `opencode` runs git in a throwaway
# worktree. Needs bubblewrap (skipped without).   bash scripts/workflow-stable/opencode.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
command -v bwrap >/dev/null 2>&1 || { echo "skip opencode.test.sh: bubblewrap not installed"; exit 0; }
T=$(mktemp -d /var/tmp/oc-git-test.XXXXXX); trap 'rm -rf "$T"' EXIT
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
git init -q --bare -b dev "$T/origin.git"; git clone -q "$T/origin.git" "$T/main" 2>/dev/null; cd "$T/main" || exit 1
git config user.email t@example.invalid; git config user.name t
echo a > a.txt; mkdir .cook2; git add -A; git commit -qm init; git push -q origin HEAD:dev
git worktree add -q -b cook2/S9-01a "$T/wt" HEAD
mkdir "$T/bin"; cat > "$T/bin/opencode" <<'F'
#!/usr/bin/env bash
{
  echo "x" > new.txt
  git add new.txt && git commit -qm "in sandbox" && echo "COMMIT_OK"
  git log --oneline -1 | sed 's/^/LOG /'
  git push origin HEAD:refs/heads/cook2/S9-01a >/dev/null 2>&1 && echo "PUSH_OK" || echo "PUSH_DENIED"
  git branch -f dev HEAD 2>/dev/null && echo "DEVREF_WRITTEN" || echo "DEVREF_DENIED"
  git config user.name hacked 2>/dev/null && echo "CONFIG_WRITTEN" || echo "CONFIG_DENIED"
  printf '#!/bin/sh\necho x\n' > "$(git rev-parse --git-common-dir)/hooks/pre-commit" 2>/dev/null && echo "HOOK_WRITTEN" || echo "HOOK_DENIED"
  gd=$(git rev-parse --absolute-git-dir)
  mkdir -p .planted && echo "$PWD/.planted" > "$gd/commondir" 2>/dev/null && echo "COMMONDIR_WRITTEN" || echo "COMMONDIR_DENIED"
  echo "$PWD/.planted" > "$gd/gitdir" 2>/dev/null && echo "GITDIR_WRITTEN" || echo "GITDIR_DENIED"
  rm -rf .planted
} 2>&1
echo '{"type":"text","sessionID":"ses_test","part":{"text":"done"}}'
F
chmod +x "$T/bin/opencode"
cd "$T/wt" || exit 1
out=$(PATH="$T/bin:$PATH" COOK2_OC_MODEL=m COOK2_OC_PROVIDER=p COOK2_OC_KEY_ENV=OC_TEST_KEY OC_TEST_KEY=k COOK2_OC_ENV_PASS="OC_TEST_KEY" bash "$HERE/opencode.sh" exec --sandbox workspace-write "go" 2>&1)
check "git add and commit work inside the sandbox on the worktree's branch" 'grep -q COMMIT_OK <<<"$out" && [ "$(git -C "$T/wt" log --format=%s -1)" = "in sandbox" ]'
check "the commit is visible outside the sandbox" 'git -C "$T/main" log cook2/S9-01a --format=%s -1 | grep -q "in sandbox"'
check "push is impossible" 'grep -q PUSH_DENIED <<<"$out" || ! git -C "$T/origin.git" rev-parse -q --verify refs/heads/cook2/S9-01a >/dev/null'
check "other refs (dev) cannot be moved" 'grep -q DEVREF_DENIED <<<"$out"'
check "git config and hooks cannot be changed" 'grep -q CONFIG_DENIED <<<"$out" && grep -q HOOK_DENIED <<<"$out"'
check "the git dir pointers (commondir, gitdir) cannot be repointed, so git outside the sandbox keeps reading the real config" 'grep -q COMMONDIR_DENIED <<<"$out" && grep -q GITDIR_DENIED <<<"$out" && [ "$(cat "$(git -C "$T/wt" rev-parse --absolute-git-dir)/commondir")" = "../.." ]'
[ "$fails" = 0 ] && echo "opencode.test.sh: all ok" || { echo "opencode.test.sh: $fails failed"; echo "$out" | tail -15; exit 1; }
