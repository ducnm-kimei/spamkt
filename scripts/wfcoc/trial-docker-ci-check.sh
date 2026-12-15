#!/usr/bin/env bash
# Opt-in integration check (NOT part of make wfcoc-test): the REAL task tier of cook-local-ci.sh, exactly as trial-gate.sh
# invokes it, in Docker, on an ISOLATED synthetic fixture. Nothing of the live repository, target worktrees, GitHub or a
# model provider is touched:
#   - fixture remote  = a bare clone of this repository (real app code), inside a new temporary directory;
#   - candidate C     = a fixture-only commit of this checkout's working tree (the uncommitted tooling) on top of HEAD;
#   - feature base B  = feat/jev-trial-base on the fixture remote at C, plus one docs-only "recorded trial merge" commit;
#   - the check runs the pinned cook-local-ci.sh read from C (`git show C:...`, as trial-gate.sh does) with the trial env
#     (COOK_CI_TIER=task, COOK_CI_FILES, COOK_CI_BASE_BRANCH=B, COOK_CI_OUT=<fixture main>/.cook/trial-ci/S11-01).
# Its Compose project is spa-localci-<hash of the fixture checkout> (asserted != spamkt); owner volumes are never named.
# Bounded: `timeout` (default 600 s, CHECK_TIMEOUT). The medium-queue load wait is capped (COOK_MEDIUM_LOAD_WAIT, a knob of
# cook-medium.sh) so the run does not sit behind other CI. Exit: 0 green + every isolation assertion held, 1 red CI or a
# failed assertion, 2 infrastructure (timeout/docker/clone), with the exact output kept under the fixture directory.
#   bash scripts/wfcoc/trial-docker-ci-check.sh [fixture-parent-dir]
set -uo pipefail
SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
PARENT=${1:-${TMPDIR:-/tmp}}
FIX=$(mktemp -d "$PARENT/jev-trial-dockerci.XXXXXX") || exit 2
LOGS="$FIX/evidence"; mkdir -p "$LOGS"
say() { echo "trial-docker-ci: $*" | tee -a "$LOGS/check.log"; }
fail() { say "FAIL: $*"; exit "${2:-1}"; }
command -v docker >/dev/null && docker info --format '{{.ServerVersion}}' > "$LOGS/docker-version.txt" 2>&1 || fail "docker is not reachable" 2
LIVE_CACHE="$(git -C "$SRC" worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')/.cook/local-ci"
live_before=$(ls -la --time-style=full-iso "$LIVE_CACHE" 2>/dev/null | sha256sum)

B=feat/jev-trial-base T=S11-01 NOTE=docs/qa/trial-docker-note.md
export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.invalid
git clone -q --bare "$SRC" "$FIX/origin.git" || fail "bare clone" 2
git clone -q "$FIX/origin.git" "$FIX/main" || fail "clone" 2
cd "$FIX/main" || exit 2
git checkout -q --detach "$(git -C "$SRC" rev-parse HEAD)" || fail "checkout HEAD" 2
# candidate C: the working tree of the maintenance checkout (modified + untracked, never ignored files)
( cd "$SRC" && git ls-files -z --modified --others --exclude-standard ) | while IFS= read -r -d '' f; do
  mkdir -p "$(dirname "$f")"; if [ -e "$SRC/$f" ]; then cp -p "$SRC/$f" "$f"; else rm -f "$f"; fi
done
git add -A && git commit -q -m "fixture: candidate tooling C (working tree of the maintenance branch)" || fail "commit C" 2
C=$(git rev-parse HEAD)
git push -q origin "$C:refs/heads/$B" || fail "publish fixture base" 2
mkdir -p "$(dirname "$NOTE")" && printf 'trial docker fixture note\n' > "$NOTE"
git add -A && git commit -q -m "docs(S11-01): fixture recorded trial merge" || fail "commit task" 2
TIP=$(git rev-parse HEAD)
git push -q origin "$TIP:refs/heads/$B" || fail "advance fixture base" 2
git checkout -q --detach "origin/dev" 2>/dev/null || git checkout -q --detach "$C"
GATES=$(mktemp -d); git show "$C:scripts/cook-local-ci.sh" > "$GATES/cook-local-ci.sh" || fail "read pinned cook-local-ci.sh" 2
OUT="$FIX/main/.cook/trial-ci/$T"
PROJECT=spa-localci-$(python3 -c 'import hashlib,sys;print(hashlib.sha1(sys.argv[1].encode()).hexdigest()[:6])' "$FIX/main")
[ "$PROJECT" != spamkt ] && [[ "$PROJECT" == spa-localci-* ]] || fail "compose project would be $PROJECT" 2
printf '{"fixture":"%s","candidate_c":"%s","feature_base":"%s","tip":"%s","project":"%s"}\n' "$FIX" "$C" "$B" "$TIP" "$PROJECT" > "$LOGS/fixture.json"
say "fixture $FIX: C=${C:0:7} tip=${TIP:0:7} project=$PROJECT; real task tier, timeout ${CHECK_TIMEOUT:-600}s"
start=$(date +%s)
env -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE COOK_HEAVY_LABEL="trial-docker-fixture" COOK_MEDIUM_LOAD_WAIT="${COOK_MEDIUM_LOAD_WAIT:-60}" \
  COOK_CI_TIER=task COOK_CI_FILES="$NOTE" COOK_CI_BASE_BRANCH="$B" COOK_CI_OUT="$OUT" \
  timeout --kill-after=30 "${CHECK_TIMEOUT:-600}" bash "$GATES/cook-local-ci.sh" "$TIP" > "$LOGS/cook-local-ci.out" 2>&1
rc=$?
say "cook-local-ci.sh exit $rc after $(( $(date +%s) - start ))s"
cp -p "$OUT/$TIP.log" "$LOGS/ci-step.log" 2>/dev/null
# leftovers of our own project only (the script's cleanup normally removes them)
docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" > "$LOGS/leftover-containers.txt" 2>&1
[ "$rc" = 124 ] || [ "$rc" = 137 ] && fail "timed out after ${CHECK_TIMEOUT:-600}s (infrastructure, no verdict); see $LOGS/cook-local-ci.out" 2
[ "$rc" = 0 ] || [ "$rc" = 1 ] || fail "infrastructure exit $rc; see $LOGS/cook-local-ci.out" 2
python3 - "$OUT/$TIP.json" "$TIP" "$rc" > "$LOGS/result-check.txt" 2>&1 <<'PY' || fail "result JSON assertions failed: $(cat "$LOGS/result-check.txt")"
import json, sys
doc, tip, rc = json.load(open(sys.argv[1])), sys.argv[2], int(sys.argv[3])
assert doc['sha'] == tip, ('result is for another sha', doc['sha'])
assert doc['mode'] == 'task', ('not the task tier', doc['mode'])
assert list(doc['steps']) [:1] == ['gen-check'], doc['steps']
assert doc['ok'] is (rc == 0), ('verdict and exit disagree', doc['ok'], rc)
print(json.dumps(doc))
PY
[ ! -e "$FIX/main/.cook/local-ci" ] || fail "the production CI cache dir was created in the fixture"
for p in .cook/ci-red .cook/task-gate-green .cook2/done; do [ ! -e "$FIX/main/$p" ] || fail "production state $p was written"; done
[ -z "$(git -C "$FIX/main" status --porcelain --untracked-files=all -- docs)" ] || fail "docs changed in the fixture checkout"
[ "$(git --git-dir "$FIX/origin.git" rev-parse "refs/heads/$B")" = "$TIP" ] || fail "fixture feature base moved"
[ "$(ls -la --time-style=full-iso "$LIVE_CACHE" 2>/dev/null | sha256sum)" = "$live_before" ] || fail "the LIVE production CI cache changed"
ls "$OUT" > "$LOGS/trial-ci-listing.txt"
if [ "$rc" = 0 ]; then say "OK real task tier green on ${TIP:0:7}; isolation assertions held (evidence $LOGS)"; exit 0; fi
say "RED real task tier on ${TIP:0:7} (a real CI verdict; isolation assertions held; evidence $LOGS)"; exit 1
