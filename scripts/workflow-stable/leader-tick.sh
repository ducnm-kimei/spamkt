#!/usr/bin/env bash
# Mechanical pass of the sprint leader (ported from workshopman-crm, 24/11/2026), run by the leader's runner while the leader
# session is parked, so the session wakes ONLY when something needs judgment (every wake-up re-reads the whole context).
#   scripts/workflow-stable/leader-tick.sh <S6>           # refresh board + events; exit 10 = NEW events for the leader, 0 = nothing new
#   scripts/workflow-stable/leader-tick.sh <S6> --show    # print the current events (what the woken leader reads)
#   scripts/workflow-stable/leader-tick.sh <S6> --ack     # the leader handled them: do not wake for the same events again
#   scripts/workflow-stable/leader-tick.sh <S6> --record  # also record `done` lanes in the task table first (record-done.sh)
# Events (one line each, in <main>/.cook2/boards/<S6>.events.md):
#   RESULT <task> <needs_owner|blocked|stopped>: <text>   a lane reported something only the leader/owner can decide
#   DONE <task>: <sha>                                    a lane is done and its table row is not `done` yet
#   LANE <task> <TREO|chỉ-phiên>                          a lane is hung/at risk for 40+ minutes (the board already tried to heal)
#   RED <task>                                            the task gate of a lane is red (.cook/ci-red/<task>): a fix PR is needed
#                                                         (only when that lane's runner is not alive: a live lane repairs its own red gate)
#   FIX <task>: <text>                                    the task gate of <task> is red because of code that is not its own (claim status
#                                                         needs_fix): open ONE fix task in the same sprint (fix-task.sh new, or join one
#                                                         already fixing the same failure); the blocked task then waits, silently
#   RERUN <task>: fix <F> done                            the fix task <task> waited for is done: the runner reopens the lane (gate again)
#   LOCK <task>: <text>                                   the lane's runner cannot open its next session: the session holding the
#                                                         task's session lock is still alive (<main>/.cook2/locks/<task>, cook2-runner.sh lock_wait)
#   SLOT free=<n> candidates=<ids>                        free slot(s) and todo tasks whose dependencies are done and have no claim
#                                                         (the leader still checks code overlap with running lanes and open questions)
#   GATE                                                  every task row is `done`: run the sprint gate and write the final report
#   PREP <next sprint>                                    (with GATE) the next sprint's table exists and nothing is being prepared: open it in PREP mode
#                                                         (`cook2-lanes.sh prep <next>`): brainstorm + plan only, while this sprint runs its gate
#   PLAN free=<n> candidates=<ids>                        (leader in PREP mode) todo tasks to PLAN (no coding, dependencies need not be done)
#   OPEN <sprint>                                         (one-shot) the previous sprint is finished: PREP mode ended, open lanes for coding
# Nothing here opens a lane or edits the plan: that stays with the leader; this only decides WHEN to wake it.
# Tests: COOK2_TICK_TABLE=<file> replaces the table on origin, COOK2_TICK_FREE=<n> the free slots.
set -uo pipefail
S=${1:?usage: leader-tick.sh <S6> [--show|--ack|--record]}; MODE=${2:-}
[[ "$S" =~ ^S[0-9]+$ ]] || { echo "sprint must look like S6" >&2; exit 2; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/../cook2-lib.sh"
MAIN=$(cook_main); BASE=dev # spamkt has only dev; an inherited COOK2_BASE is ignored
B="$MAIN/.cook2/boards"; mkdir -p "$B"
EV="$B/$S.events.md"; PEND="$B/$S.events.digest"; ACK="$B/$S.events.acked"
case "$MODE" in
  --show) if [ -s "$EV" ]; then cat "$EV"; else echo "(không có sự kiện)"; fi; exit 0 ;;
  --ack)  [ -f "$PEND" ] && cp "$PEND" "$ACK"; grep -qs '^OPEN ' "$PEND" && rm -f "$MAIN/.cook2/prep-opened/$S"; exit 0 ;;   # the OPEN event is one-shot
esac
if command -v flock >/dev/null 2>&1; then exec 9>"$B/.lock-tick-$S"; flock -n 9 || exit 0; fi
[ -z "${COOK2_TICK_TABLE:-}" ] && cook2_timeout 20 git -C "$MAIN" fetch -q origin "$BASE" 2>/dev/null
"$HERE/sprint-board.sh" "$S" >/dev/null 2>&1 9>&-
if [ "$MODE" = "--record" ]; then cook2_timeout 400 "$HERE/record-done.sh" "$S" >/dev/null 2>&1 9>&-; cook2_timeout 20 git -C "$MAIN" fetch -q origin "$BASE" 2>/dev/null; fi
# workflow-stable pipeline (owner 25/11/2026): while sprint N runs its gate, sprint N+1 is PREPARED (brainstorm + plan only, markers in
# <main>/.cook2/prep/<sprint>); only when sprint N is finished (green gate, every row done) does N+1 open for coding.
NUM=${S#S}; NEXT="S$((NUM + 1))"; PREV="S$((NUM - 1))"
PREP_MODE=0; [ -e "$MAIN/.cook2/prep/$S" ] && PREP_MODE=1
if [ "$PREP_MODE" = 1 ] && [ "$NUM" -gt 1 ] && "$HERE/finished.sh" sprint "$PREV" 2>/dev/null; then
  rm -f "$MAIN/.cook2/prep/$S"; mkdir -p "$MAIN/.cook2/prep-opened"; : > "$MAIN/.cook2/prep-opened/$S"; PREP_MODE=0   # previous sprint done: open for coding
fi
OPENED=0; [ -e "$MAIN/.cook2/prep-opened/$S" ] && OPENED=1
NEXT_OK=0   # PREP is offered when the next sprint's table exists, it is neither prepared nor finished, and no other sprint is being prepared
if [ "$PREP_MODE" = 0 ] && [ ! -e "$MAIN/.cook2/prep/$NEXT" ] && [ ! -d "$(cook2_wt "$NEXT")" ] && ! ls "$MAIN"/.cook2/prep/S* >/dev/null 2>&1; then
  git -C "$MAIN" show "origin/$BASE:docs/plan/tasks/$NEXT.md" >/dev/null 2>&1 && ! "$HERE/finished.sh" sprint "$NEXT" 2>/dev/null && NEXT_OK=1
fi
read -r _ _ FREE <<<"$("$HERE/../cook2-lanes.sh" slots 2>/dev/null)"; FREE=${COOK2_TICK_FREE:-${FREE:-0}}

TF=$(mktemp); trap 'rm -f "$TF"' EXIT
if [ -n "${COOK2_TICK_TABLE:-}" ]; then cat "$COOK2_TICK_TABLE"; else git -C "$MAIN" show "origin/$BASE:docs/plan/tasks/$S.md" 2>/dev/null; fi > "$TF"
python3 -I - "$S" "$MAIN" "$(cook2_wt_prefix)" "$FREE" "$HERE" "$EV" "$PEND" "$ACK" "$TF" "$PREP_MODE" "$OPENED" "$NEXT_OK" "$NEXT" <<'PY'
import os, re, subprocess, sys
S, MAIN, PREFIX, FREE, HERE, EV, PEND, ACK, TF, PREP_MODE, OPENED, NEXT_OK, NEXT = sys.argv[1:14]
FREE = int(FREE or 0); PREP_MODE = PREP_MODE == "1"; OPENED = OPENED == "1"; NEXT_OK = NEXT_OK == "1"
rows, dep_from_end = {}, 4   # spamkt layout: | ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Trạng thái |
for line in open(TF, encoding="utf-8").read().splitlines():
    if re.match(r"^\| (ID|Task) \|", line):   # header: locate "Phụ thuộc" counted from the end (layouts differ per sprint)
        hdr = [c.strip() for c in line.strip().strip("|").split("|")]
        if "Phụ thuộc" in hdr: dep_from_end = len(hdr) - hdr.index("Phụ thuộc")
        continue
    m = re.match(r"^\| (S\d+-\d+[a-z]?) \|", line)
    if not m: continue
    cells = [c.strip() for c in line.strip().strip("|").split("|")]
    if len(cells) < dep_from_end: continue
    rows[m.group(1)] = {"deps": cells[-dep_from_end], "status": cells[-1]}   # from the end: a description may hold a stray "|"
if not rows:
    sys.exit(0)   # table unreadable (offline): say nothing, never wake on a hiccup
def deps(text):
    # "S6-01, S6-03" and ranges "S6-09…S6-14" / "S6-09..S6-14" / "S6-09–S6-14" (every task in between)
    out = []
    for a, sep, b in re.findall(r"(S\d+-\d+[a-z]?)(?:\s*(…|\.\.\.?|–|—|đến)\s*(S\d+-\d+[a-z]?))?", text):
        out.append(a)
        if sep and b:
            pa, na = a.rsplit("-", 1); pb, nb = b.rsplit("-", 1)
            ia, ib = int(re.match(r"\d+", na).group()), int(re.match(r"\d+", nb).group())
            if pa == pb and ia < ib:
                out += ["%s-%0*d" % (pa, len(re.match(r"\d+", na).group()), i) for i in range(ia + 1, ib)]
            out.append(b)
    return out
planned = lambda t: os.path.exists(f"{MAIN}/.cook2/planned/{t}")
def mark(t): return os.path.exists(f"{MAIN}/.cook2/done/{t}")
def isdone(st): return st.startswith("done")
def done(t):
    r = rows.get(t)
    if r is not None: return isdone(r["status"]) or mark(t)
    return subprocess.run([f"{HERE}/finished.sh", "task", t], capture_output=True).returncode == 0
lines, claims, cdir = [], {}, f"{MAIN}/.cook2/claims"
for t in sorted(os.listdir(cdir)) if os.path.isdir(cdir) else []:
    if not t.startswith(S + "-"): continue
    rd = lambda n: (open(f"{cdir}/{t}/{n}").read().strip() if os.path.exists(f"{cdir}/{t}/{n}") else "")
    claims[t] = (rd("status"), rd("result"))
# Waits (fix-task.sh): a blocked task waits silently for its fix task, then RERUN (owner rule 11/12/2026)
wdir = f"{MAIN}/.cook2/waits"
waiting = {}   # blocked task -> its fix task, fix not done yet; or done: RERUN (handled by the runner, nothing else for it)
for t in sorted(os.listdir(wdir)) if os.path.isdir(wdir) else []:
    if not t.startswith(S + "-"): continue
    f = open(f"{wdir}/{t}").read().split()
    if not f: continue
    if done(t):   # the blocked task finished meanwhile: the wait is over, nothing to rerun
        try: os.remove(f"{wdir}/{t}")
        except OSError: pass
        continue
    waiting[t] = f[0]
    if done(f[0]): lines.append(f"RERUN {t}: fix {f[0]} done")
for t, (st, res) in claims.items():
    if isdone(rows.get(t, {}).get("status", "")): continue
    if t in waiting: continue   # waits for its fix task, or RERUN above: no FIX/RESULT for it
    if st == "needs_fix":
        lines.append(f"FIX {t}: {res[:300]}")
    elif st in ("needs_owner", "blocked", "stopped"):
        lines.append(f"RESULT {t} {st}: {res[:300]}")
    elif st == "done":
        sha = open(f"{MAIN}/.cook2/done/{t}").read().split()[0][:7] if mark(t) else ""
        lines.append(f"DONE {t}: {sha or 'chưa có dấu cổng task'}")
red = f"{MAIN}/.cook/ci-red"
for t in sorted(os.listdir(red)) if os.path.isdir(red) else []:
    if not t.startswith(S + "-") or t in waiting: continue   # waiting for a fix task, or RERUN: never also a RED
    if claims.get(t, ("", ""))[0] == "needs_fix": continue   # reported FIX: the leader opens a fix task, no lane reopen
    # A lane whose runner is alive repairs its own red task gate (it opens the fix PR itself); one that hangs shows up as LANE TREO.
    # Waking the leader for it only re-reads the whole context to answer "the lane handles it" (S15, 11/12/2026, 09:28).
    # A red task with no live runner (ended, killed, never reopened) still needs the leader.
    try: os.kill(int(open(f"{PREFIX}{t.lower()}/.cook2/{t}/runner/lock/pid").read().strip()), 0); continue
    except (OSError, ValueError): pass
    lines.append(f"RED {t}")
ldir = f"{MAIN}/.cook2/locks"
for t in sorted(os.listdir(ldir)) if os.path.isdir(ldir) else []:
    if t.startswith(S + "-"):
        lines.append(f"LOCK {t}: {open(f'{ldir}/{t}', encoding='utf-8').read().strip()[:200]}")
try: board = open(f"{MAIN}/.cook2/boards/{S}.md", encoding="utf-8").read()
except Exception: board = ""
for m in re.finditer(r"^\| (S\d+-\d+[a-z]?) \| (TREO|chỉ-phiên) \| .*? \| (\d+) \|", board, re.M):
    if int(m.group(3)) >= 40: lines.append(f"LANE {m.group(1)} {m.group(2)}")
if OPENED: lines.append(f"OPEN {S}")   # previous sprint finished: this sprint now opens for coding (planned tasks resume from their plan)
if FREE > 0:
    cands = []
    for t, r in rows.items():
        if not r["status"].startswith("todo"): continue
        if PREP_MODE:
            # preparing: plan only, so dependencies need not be done; skip tasks already planned or claimed
            if t in claims or planned(t) or os.path.isdir(PREFIX + t.lower()): continue
            cands.append(t); continue
        if claims.get(t, ("", ""))[0] != "planned" and t in claims: continue
        if t in waiting: continue   # waits for its fix task (fix-task.sh): RERUN reopens it, never a SLOT
        if os.path.isdir(PREFIX + t.lower()): continue
        if all(done(d) for d in deps(r["deps"]) if d != t): cands.append(t)
    if cands: lines.append(f"{'PLAN' if PREP_MODE else 'SLOT'} free={FREE} candidates={','.join(cands)}")
if not PREP_MODE and all(isdone(r["status"]) for r in rows.values()):
    lines.append("GATE")
    if NEXT_OK: lines.append(f"PREP {NEXT}")
lines = sorted(set(lines))
open(EV, "w", encoding="utf-8").write("\n".join(lines) + ("\n" if lines else ""))
open(PEND, "w", encoding="utf-8").write("\n".join(lines))
# "new" = a line the leader has not acknowledged. An acknowledged line that disappears is forgotten, so the same situation
# coming back later wakes the leader again, while a line merely going away never does.
# The number of free slots is not part of an event's identity: it moves 1 <-> 2 as other lanes enter and leave their task gate,
# and each move used to wake the leader again for the same candidates it had already seen (S21: 12 of 22 wake-ups were a
# SLOT line whose only change was free=N). Compare SLOT/PLAN lines by their candidates; the line still shows free=N.
# A line that disappears (no free slot, or no candidate) is still forgotten, so the same situation coming back wakes it.
def key(line): return re.sub(r"^(SLOT|PLAN) free=\d+ ", r"\1 ", line)
current = {key(l): l for l in lines}
acked = {key(a) for a in (open(ACK, encoding="utf-8").read().split("\n") if os.path.exists(ACK) else []) if a}
acked &= set(current)
open(ACK, "w", encoding="utf-8").write("\n".join(sorted(current[k] for k in acked)))
sys.exit(10 if set(current) - acked else 0)
PY
rc=$?
[ "$rc" -ne 0 ] && [ "$rc" -ne 10 ] && exit 0   # a parsing failure must never wake the leader
exit "$rc"
