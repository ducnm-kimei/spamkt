#!/usr/bin/env bash
# Tests of scripts/workflow-stable/leader-tick.sh: events of a normal sprint and of a sprint in PREP mode (PLAN/OPEN/PREP),
# no Docker, no network. A throwaway repo with its own copy of the scripts; the task table comes from COOK2_TICK_TABLE.
#   bash scripts/workflow-stable/leader-tick.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); SRC=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
git init -q --bare -b dev "$T/origin.git"; git clone -q "$T/origin.git" "$T/spamkt" 2>/dev/null; cd "$T/spamkt" || exit 1
git config user.email t@example.invalid; git config user.name t
mkdir -p scripts docs/plan/tasks; cp -R "$SRC/scripts/workflow-stable" scripts/; cp "$SRC"/scripts/cook2-*.sh scripts/ 2>/dev/null; cp "$SRC/scripts/cook-heavy.sh" scripts/ 2>/dev/null
printf '.cook2/\n.cook/\n' > .gitignore
mkdir -p "$T/pt"; cat > "$T/pt/S9.md" <<'M'
| ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Trạng thái |
| --- | --- | --- | --- | --- | --- |
| S9-01 | a | — | — | R1 | todo |
| S9-02 | b | S9-01 | — | R1 | todo |
M
cat > "$T/pt/S9done.md" <<'M'
| ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Trạng thái |
| --- | --- | --- | --- | --- | --- |
| S9-01 | a | — | — | R1 | done |
M
git add -A && git commit -qm init && git push -q origin HEAD:dev
tick() { COOK2_TICK_TABLE="$1" COOK2_TICK_FREE="${2:-2}" bash scripts/workflow-stable/leader-tick.sh S9 >/dev/null 2>&1; cat .cook2/boards/S9.events.md 2>/dev/null; }

ev=$(tick "$T/pt/S9.md")
check "normal sprint: SLOT lists only the task whose dependencies are done" 'grep -q "^SLOT free=2 candidates=S9-01$" <<<"$ev" && ! grep -q "^PLAN" <<<"$ev"'
mkdir -p .cook2/prep && : > .cook2/prep/S9
ev=$(tick "$T/pt/S9.md")
check "PREP mode: PLAN lists every todo task (dependencies need not be done) and there is no SLOT" 'grep -q "^PLAN free=2 candidates=S9-01,S9-02$" <<<"$ev" && ! grep -q "^SLOT" <<<"$ev"'
mkdir -p .cook2/planned && echo planned > .cook2/planned/S9-01
ev=$(tick "$T/pt/S9.md")
check "PREP mode: a planned task is no longer offered" 'grep -q "^PLAN free=2 candidates=S9-02$" <<<"$ev"'
rm -rf .cook2/prep .cook2/planned
ev=$(tick "$T/pt/S9done.md")
check "every row done: GATE" 'grep -q "^GATE$" <<<"$ev"'
mkdir -p docs/plan/tasks; printf '| ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Trạng thái |\n| --- | --- | --- | --- | --- | --- |\n| S10-01 | x | — | — | R1 | todo |\n' > docs/plan/tasks/S10.md
git add -A && git commit -qm s10 && git push -q origin HEAD:dev
ev=$(tick "$T/pt/S9done.md")
check "GATE with the next sprint's table on origin: PREP S10" 'grep -q "^GATE$" <<<"$ev" && grep -q "^PREP S10$" <<<"$ev"'
# RED: only for a task whose lane runner is not alive (a live lane repairs its own red gate)
mkdir -p .cook/ci-red; echo deadbeef > .cook/ci-red/S9-01
ev=$(tick "$T/pt/S9.md"); check "RED without a lane runner: leader is told" 'grep -q "^RED S9-01$" <<<"$ev"'
PFX=$(bash -c '. scripts/cook2-lib.sh; cook2_wt_prefix')
mkdir -p "${PFX}s9-01/.cook2/S9-01/runner/lock"; echo $$ > "${PFX}s9-01/.cook2/S9-01/runner/lock/pid"
ev=$(tick "$T/pt/S9.md"); check "RED with a live lane runner: no event" '! grep -q "^RED" <<<"$ev"'
echo 99999999 > "${PFX}s9-01/.cook2/S9-01/runner/lock/pid"
ev=$(tick "$T/pt/S9.md"); check "RED with a dead runner pid: leader is told" 'grep -q "^RED S9-01$" <<<"$ev"'
rm -rf "${PFX}s9-01" .cook/ci-red
# FIX / waits / RERUN (owner rule 11/12/2026)
mkdir -p .cook2/claims/S9-02; echo needs_fix > .cook2/claims/S9-02/status; echo "4 test đỏ của S9-01" > .cook2/claims/S9-02/result
ev=$(tick "$T/pt/S9.md"); check "needs_fix: FIX event for the leader" 'grep -q "^FIX S9-02: 4 test đỏ của S9-01" <<<"$ev"'
mkdir -p .cook2/waits .cook/ci-red; echo S9-16 > .cook2/waits/S9-02; echo x > .cook/ci-red/S9-02
ev=$(tick "$T/pt/S9.md"); check "waiting for its fix task: no FIX, no RED" '! grep -qE "^(FIX|RED) S9-02" <<<"$ev"'
rm -f .cook2/waits/S9-02
ev=$(tick "$T/pt/S9.md"); check "needs_fix and red, no wait yet: FIX only, no RED (no lane reopen)" 'grep -q "^FIX S9-02" <<<"$ev" && ! grep -q "^RED S9-02" <<<"$ev"'
echo S9-16 > .cook2/waits/S9-02
mkdir -p .cook2/done; echo "abc t" > .cook2/done/S9-16
ev=$(tick "$T/pt/S9.md"); check "fix task done: RERUN only (no FIX, no RED for the same task)" 'grep -q "^RERUN S9-02: fix S9-16 done$" <<<"$ev" && ! grep -qE "^(FIX|RED) S9-02" <<<"$ev"'
rm -rf .cook2/claims/S9-02 .cook/ci-red .cook2/done/S9-16
echo S9-16 > .cook2/waits/S9-02
printf '| ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Trạng thái |\n| --- | --- | --- | --- | --- | --- |\n| S9-01 | a | — | — | R1 | done |\n| S9-02 | b | S9-01 | — | R1 | todo |\n' > "$T/pt/S9b.md"
rm -f .cook2/waits/S9-02; ev=$(tick "$T/pt/S9b.md" 2); check "(control) S9-02 is a SLOT candidate when not waiting" 'grep -q "candidates=S9-02" <<<"$ev"'
echo S9-16 > .cook2/waits/S9-02
ev=$(tick "$T/pt/S9b.md" 2); check "a waiting task is never a SLOT candidate" '! grep -q "candidates=.*S9-02" <<<"$ev"'
echo "abc t" > .cook2/done/S9-02
ev=$(tick "$T/pt/S9.md"); check "blocked task done meanwhile: wait dropped, no RERUN" '[ ! -e .cook2/waits/S9-02 ] && ! grep -q "^RERUN" <<<"$ev"'
rm -rf .cook2/waits .cook2/done/S9-02
# LOCK: a lane runner waits for the session holding its task's session lock and reports it to the leader
mkdir -p .cook2/locks; echo "phiên abc còn sống, chưa nhả khóa phiên" > .cook2/locks/S9-01; echo "x" > .cook2/locks/S10-01
ev=$(tick "$T/pt/S9.md"); check "LOCK of a task of this sprint wakes the leader (not another sprint's)" 'grep -q "^LOCK S9-01: phiên abc" <<<"$ev" && ! grep -q "S10-01" <<<"$ev"'
rm -rf .cook2/locks
ev=$(tick "$T/pt/S9.md"); check "lock freed: no LOCK event" '! grep -q "^LOCK" <<<"$ev"'
# Wake-up identity: a SLOT/PLAN line is the same event whatever free=N says (S21 woke the leader 12 times for free=1 <-> free=2)
tickrc() { COOK2_TICK_TABLE="$1" COOK2_TICK_FREE="$2" bash scripts/workflow-stable/leader-tick.sh S9 >/dev/null 2>&1; echo $?; }
rm -f .cook2/boards/S9.events.acked
check "SLOT seen the first time wakes the leader (exit 10)" '[ "$(tickrc "$T/pt/S9.md" 1)" = 10 ]'
bash scripts/workflow-stable/leader-tick.sh S9 --ack >/dev/null 2>&1
check "acked SLOT, same candidates, only free=N changed: no wake-up (exit 0)" '[ "$(tickrc "$T/pt/S9.md" 2)" = 0 ] && grep -q "^SLOT free=2 candidates=S9-01$" .cook2/boards/S9.events.md'
check "no free slot: the line is gone, no wake-up (exit 0)" '[ "$(tickrc "$T/pt/S9.md" 0)" = 0 ] && ! grep -q "^SLOT" .cook2/boards/S9.events.md'
check "slot free again for the same candidate after it vanished: wakes the leader again (exit 10)" '[ "$(tickrc "$T/pt/S9.md" 1)" = 10 ]'
bash scripts/workflow-stable/leader-tick.sh S9 --ack >/dev/null 2>&1
check "a different candidate set is a new event (exit 10)" '[ "$(tickrc "$T/pt/S9b.md" 1)" = 10 ]'
[ "$fails" = 0 ] && echo "leader-tick.test.sh: all ok" || { echo "leader-tick.test.sh: $fails failed"; exit 1; }
