#!/usr/bin/env bash
# Keeps /workflow-stable running in the background across Claude usage-limit resets and network errors
# (.claude/skills/workflow-stable/SKILL.md §10). The only flow: Claude plays every role (brainstorm, plan, code, review).
#
#   scripts/cook2-runner.sh S2            # a sprint, merge mode auto
#   scripts/cook2-runner.sh S2-03 owner   # one task, never auto-merge
#   scripts/cook2-runner.sh --check       # only check the required tools
#   make workflow-stable T=S2 [MERGE=owner]   # same, kept awake by caffeinate (macOS) or systemd-inhibit (Linux)
#
set -uo pipefail
unset COOK2_FULL_OC   # set by oc-backend.sh for the OpenCode orchestrator only: never inherited by a runner or Claude session it starts
export PYTHONPYCACHEPREFIX=/dev/null PYTHONDONTWRITEBYTECODE=1 PYTHONSAFEPATH=1   # no foreign bytecode or cwd-module imports in trusted helpers
TARGET=${1:?usage: scripts/cook2-runner.sh <sprint|task-id> [auto|owner] | --check [<target>]}

if [ "$TARGET" = "--check" ]; then
  ok=1
  tools="claude gh docker python3 curl git perl"
  for c in $tools; do
    if command -v "$c" >/dev/null 2>&1; then printf 'ok      %s\n' "$c"; else printf 'MISSING %s\n' "$c"; ok=0; fi
  done
  gh auth status >/dev/null 2>&1 && echo "ok      gh auth" || { echo "FAIL    gh auth status"; ok=0; }
  docker info >/dev/null 2>&1 && echo "ok      docker daemon (no sudo)" || { echo "FAIL    docker info (daemon down or needs sudo)"; ok=0; }
  . "$(dirname "$0")/cook2-lib.sh"   # read-only here: --check never writes the account pin
  [ -n "${COOK2_LANE_OF:-}" ] || [ -z "${CLAUDE_CONFIG_DIR:-}" ] && { _pin=$(cat "$(cook_account_file)" 2>/dev/null); [ -n "$_pin" ] && export CLAUDE_CONFIG_DIR=$_pin; }
  cook_account_logged_in && echo "ok      claude login (${CLAUDE_CONFIG_DIR:-default config dir})" || { echo "FAIL    claude login (${CLAUDE_CONFIG_DIR:-default config dir}): scripts/cook2-account.sh switch <account>"; ok=0; }
  python3 -c 'import zoneinfo; zoneinfo.ZoneInfo("Asia/Ho_Chi_Minh")' 2>/dev/null && echo "ok      python3 zoneinfo + tzdata" || { echo "FAIL    python3 >= 3.9 and tzdata needed (apt install tzdata)"; ok=0; }
  [ "$ok" = 1 ] || { echo "cook2-runner: fix the items above first"; exit 1; }
  exit 0
fi
MERGE_MODE=${2:-auto}
case "$MERGE_MODE" in auto|owner) ;; *) echo "cook2-runner: merge mode must be auto or owner" >&2; exit 2 ;; esac
COOK_MODEL=${COOK2_MODEL:-sonnet}
case "$COOK_MODEL" in *fable*) echo "cook2-runner: fable is not allowed (max opus)" >&2; exit 2 ;; esac
MODE=${COOK_PERMISSION_MODE:-bypassPermissions}
MAX_HOURS=${COOK_MAX_HOURS:-48}       # give up after this long in total
MAX_FAILS=${COOK_MAX_FAILS:-3}        # consecutive stops that are neither done, a limit, nor a network error
MAX_NET=${COOK_MAX_NET_RETRIES:-10}   # consecutive network/API-error stops
POLL=${COOK_POLL_SECONDS:-60}
FALLBACK_WAIT=${COOK_FALLBACK_WAIT:-1800}   # when the reset time cannot be parsed
BUFFER=${COOK_RESET_BUFFER:-120}            # extra seconds after the reset time

# shellcheck source=scripts/cook2-lib.sh
. "$(cd "$(dirname "$0")" && pwd)/cook2-lib.sh"
cook2_is_target "$TARGET" || { echo "cook2-runner: target must look like S2 or S2-03 (a letter may follow: S2-03a)" >&2; exit 2; }
# One Claude account per repo, the same for the runner, every lane and every session.
cook_account_apply || exit 1
cook_account_logged_in || { echo "cook2-runner: Claude account ${CLAUDE_CONFIG_DIR:-default} is not logged in; scripts/cook2-account.sh switch <account>" >&2; exit 1; }
[ -n "${COOK2_LANE_OF:-}" ] && ! cook2_is_task "$TARGET" && { echo "cook2-runner: a lane takes one task id, got $TARGET" >&2; exit 2; }
# A finished task or sprint never gets a new session: task = done mark (green task gate) or `done` row on origin/dev;
# sprint = green sprint gate and every row `done` (scripts/workflow-stable/finished.sh).
FIN_KIND=""; cook2_is_task "$TARGET" && FIN_KIND=task; cook2_is_sprint "$TARGET" && FIN_KIND=sprint
if bash "$(dirname "$0")/workflow-stable/finished.sh" "$FIN_KIND" "$TARGET" 2>/dev/null; then
  echo "cook2-runner: $TARGET đã xong ($FIN_KIND: dấu done hoặc dòng done trên origin, cổng xanh); không mở phiên mới" >&2; exit 0
fi
# At most COOK2_MAX_PARALLEL (default 3) TASK runners of this repo at once: each owns a Docker stack. A task runner over the
# limit waits here (re-checked every 5 minutes); a sprint runner (the leader) holds no slot and never waits. A runner that only
# waits for its task gate (queued behind the repo's CI lock and the medium queue) holds no slot. Serialized by flock (Linux) until this runner has its lock.
MAX_PAR=${COOK2_MAX_PARALLEL:-3}
if cook2_is_task "$TARGET" && command -v flock >/dev/null 2>&1; then
  exec 8>"${XDG_RUNTIME_DIR:-/tmp}/$(basename "$(cook_main)")-cook2-parallel.lock"
  _waited=0
  while :; do
    flock 8
    _live=0; _who=""
    while IFS=$'\t' read -r _pid _t; do
      [ -n "$_t" ] && [ "$_pid" != $$ ] && [ "$_t" != "$TARGET" ] && cook2_is_task "$_t" || continue
      pgrep -f "workflow-stable/task-gate\.sh $_t( |\$)" >/dev/null 2>&1 && continue
      _live=$((_live + 1)); _who="$_who $_t"
    done < <(cook2_runners)
    [ "$_live" -lt "$MAX_PAR" ] && break
    flock -u 8
    [ "$_waited" = 0 ] && echo "$(date '+%F %T') cook2-runner $TARGET: đã có $_live luồng task chạy (${_who# }), tối đa $MAX_PAR; chờ chỗ trống (kiểm mỗi 5 phút)" >&2
    _waited=1; sleep 300
  done
fi   # fd 8 is released once this runner holds its own lock (below)

# --- control worktree -------------------------------------------------------------------------------
SRC=$(cd "$(dirname "$0")/.." && pwd)                       # checkout holding this script
MAIN=$(git -C "$SRC" worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
LOWER=$(printf '%s' "$TARGET" | tr '[:upper:]' '[:lower:]')
WT=$(cook2_control_wt "$TARGET" "${WFC_TRIAL_GRANT:-}") || exit 2
[ ! -L "$WT" ] || { echo "cook2-runner: control worktree must not be a symlink" >&2; exit 2; }
PROJECT="$(basename "$MAIN" | tr '[:upper:]' '[:lower:]')-cook2-$LOWER"
if [ "$WT" = "$(wfcoc_jev_wt "$TARGET")" ]; then
  PROJECT="spamkt-wfcoc-jev-$LOWER"
  if [ -z "${WFC_TRIAL_GRANT:-}" ] && [ ! -f "$WT/.cook2/$TARGET/trial/config.json" ]; then
    echo "cook2-runner: dedicated Jev trial worktree requires a trial grant; refusing" >&2; exit 2
  fi
fi
# Candidate-branch trial (make wfcoc T=S11-01|S11-02 TRIAL_GRANT=<owner-private trial grant>; scripts/wfcoc/trial-runner.sh): the checkout
# base comes from the validated grant (the feature branch), a reused worktree must be clean, idle, detached and behind it. COOK2_BASE,
# lanes and non-wfcoc runs are refused. Without a grant or a sticky trial config TRIAL_REF stays empty and everything below is unchanged.
TRIAL_GRANT="" TRIAL_REF=""
if [ -n "${WFC_TRIAL_GRANT:-}" ] || cook2_trial_marker "$WT" "$TARGET"; then
  [ -r "$SRC/scripts/wfcoc/trial-runner.sh" ] || { echo "cook2-runner: a trial needs $SRC/scripts/wfcoc/trial-runner.sh" >&2; exit 2; }
  . "$SRC/scripts/wfcoc/trial-runner.sh"
  trial_runner_start || { echo "cook2-runner: the trial was refused; nothing was changed" >&2; exit 2; }
fi
if [ ! -d "$WT" ]; then
  git -C "$MAIN" fetch -q origin || { echo "cook2-runner: git fetch failed" >&2; exit 1; }
  git -C "$MAIN" worktree add -q --detach "$WT" "${TRIAL_REF:-origin/dev}" || { echo "cook2-runner: cannot create $WT" >&2; exit 1; }
  echo "control worktree: $WT"
  # A lane closed by cook2-lane-close.sh left its state in the main checkout: continue from it.
  if [ -d "$MAIN/.cook2/lanes/$TARGET-state" ]; then
    mkdir -p "$WT/.cook2" && cp -a "$MAIN/.cook2/lanes/$TARGET-state" "$WT/.cook2/$TARGET" && rm -rf "$WT/.cook2/$TARGET/runner"
    echo "lane state restored from $MAIN/.cook2/lanes/$TARGET-state"
  fi
fi
# Copy the workflow-stable skill and scripts when origin/dev does not have them yet (never overwrite). The copies stay
# untracked and are excluded, so a phase commit never picks them up.
for f in .claude/skills/workflow-stable .claude/skills/wfcoc scripts/workflow-stable scripts/wfcoc scripts/cook2-runner.sh scripts/cook2-progress.sh \
         scripts/cook2-lib.sh scripts/cook2-lanes.sh scripts/cook2-lane-close.sh scripts/cook2-account.sh \
         scripts/workflow-stable/finished.sh scripts/workflow-stable/mark-done.sh scripts/workflow-stable/record-done.sh \
         scripts/workflow-stable/leader-tick.sh scripts/workflow-stable/sprint-board.sh scripts/workflow-stable/restart-runner.sh; do
  if [ -e "$SRC/$f" ] && [ ! -e "$WT/$f" ]; then
    mkdir -p "$WT/$(dirname "$f")" && cp -R "$SRC/$f" "$WT/$f"
    ex="$(git -C "$WT" rev-parse --git-common-dir)/info/exclude"
    grep -qx "/$f" "$ex" 2>/dev/null || printf '/%s\n' "$f" >> "$ex"
  fi
done
# Own .env: copy of the main one (or .env.example), own Compose project and host ports. Kept if present:
# deleting it mid-run would point make at another stack.
if [ ! -f "$WT/.env" ]; then
  if [ -f "$MAIN/.env" ]; then cp "$MAIN/.env" "$WT/.env"; else cp "$WT/.env.example" "$WT/.env"; fi
  base=$(cook2_port_base "$TARGET") || { echo "cook2-runner: cannot derive ports from $TARGET" >&2; exit 2; }   # S2 → 42000, S2-03 → 42030, S2-03a → 42330
  sed -i.bak -E '/^(COMPOSE_PROJECT_NAME|POSTGRES_HOST_PORT|REDIS_HOST_PORT|S3_HOST_PORT|HTTP_HOST_PORT|ZALO_HOST_PORT)=/d' "$WT/.env"
  rm -f "$WT/.env.bak"
  {
    echo ""
    echo "# cook2 $TARGET: own Compose project and host ports (scripts/cook2-runner.sh)"
    echo "COMPOSE_PROJECT_NAME=$PROJECT"
    echo "POSTGRES_HOST_PORT=$((base + 1))"
    echo "REDIS_HOST_PORT=$((base + 2))"
    echo "S3_HOST_PORT=$((base + 3))"
    echo "HTTP_HOST_PORT=$((base + 4))"
    echo "ZALO_HOST_PORT=$((base + 5))"
  } >> "$WT/.env"
fi
grep -qx "COMPOSE_PROJECT_NAME=$PROJECT" "$WT/.env" || { echo "cook2-runner: $WT/.env has another COMPOSE_PROJECT_NAME; fix it by hand" >&2; exit 1; }
export COMPOSE_PROJECT_NAME=$PROJECT
cd "$WT" || exit 1
if [ -n "$TRIAL_GRANT" ]; then   # the full grant must bind the existing plan (an archived planned state was restored above)
  trial_runner_register || { echo "cook2-runner: the trial grant does not bind this target's registered plan (see jev-trial.py register); nothing was started" >&2; exit 2; }
  echo "TRIAL: $TARGET on feature base origin/$WFC_TRIAL_BASE (candidate tooling pinned); nothing here marks dev done"
fi
DIR=".cook2/$TARGET/runner"
mkdir -p "$DIR"
# A lane: the marker tells cook2-lanes.sh reap / sprint-board.sh --heal that this worktree belongs to a lane of that sprint
# (a single-task run of the owner has none and is never reaped). A restarted runner takes the lane over again.
if [ -n "${COOK2_LANE_OF:-}" ]; then printf '%s\n' "$COOK2_LANE_OF" > ".cook2/$TARGET/lane-of"; fi
if [ -n "${WFC_JEV_PARENT_STATE:-}" ]; then
  python3 "$SRC/scripts/wfcoc/jev-runner.py" --root "$WT" --target "$TARGET" \
    --parent-state "$WFC_JEV_PARENT_STATE" --spawn-run "${WFC_JEV_SPAWN_RUN:?missing explicit parent run}" >/dev/null || exit 1
  unset WFC_JEV_PARENT_STATE WFC_JEV_SPAWN_RUN
fi
rm -f "$DIR/no-close"
# Started by a sprint leader as a parallel lane: the session must know. A sprint target is the leader: it coordinates only.
LANE_ARG=""; [ -n "${COOK2_LANE_OF:-}" ] && LANE_ARG=" lane $COOK2_LANE_OF"
FILL_HINT=""
cook2_is_sprint "$TARGET" && FILL_HINT=" Bạn là LUỒNG ĐIỀU PHỐI (đọc .claude/skills/workflow-stable/ref/leader.md trước khi làm gì khác): không tự làm task nào (không brainstorm, executor hay PR code). Chỉ xử lý MỘT lượt rồi đỗ, không lặp và không dùng cook2-lanes.sh wait: scripts/workflow-stable/leader-tick.sh $TARGET --show, xử lý từng dòng sự kiện (RESULT, DONE, RED, LANE, SLOT, GATE, và với /workflow-stable: PREP, PLAN, OPEN; mở luồng phụ bằng cook2-lanes.sh spawn khi đủ điều kiện), leader-tick.sh $TARGET --ack, rồi dòng CUỐI là COOK_RESULT: stopped kèm danh sách luồng đang chạy (kể cả khi chỉ vừa trả lời chat của chủ dự án). Hết chỗ thì đỗ, runner sẽ đánh thức khi có sự kiện."
# PREP mode (workflow-stable pipeline): the next sprint is prepared while the previous one runs its gate. The marker
# <main>/.cook2/prep/<sprint> is set by `cook2-lanes.sh prep` and removed by leader-tick once the previous sprint is finished.
# Computed at every session start (prompt), so a restarted runner keeps the mode and a session opened after OPEN does not get it.
prep_hint() {
  local sp="${COOK2_LANE_OF:-$TARGET}"; sp=${sp%%-*}
  [ -e "$MAIN/.cook2/prep/$sp" ] || return 0
  if [ -n "${COOK2_LANE_OF:-}" ]; then
    printf '%s' " CHẾ ĐỘ CHUẨN BỊ (sprint trước đang chạy cổng): chỉ làm Bước 0–2 (đọc task, brainstorm + cổng G1, kế hoạch + cổng G2, prompt từng phase). Mọi câu hỏi dùng đề xuất mặc định, ghi vào brainstorm.md mục Open points là 'mặc định, chưa xác nhận bởi chủ dự án'. Riêng câu hỏi thuộc docs/plan/open-questions.md chưa có đáp án thật: không tự chọn, task blocked. KHÔNG viết code, KHÔNG tạo nhánh hay PR, KHÔNG chạy Docker. Xong: ghi state.json step=planned, chạy scripts/cook2-lanes.sh planned <task> '<tóm tắt>', rồi in COOK_RESULT: stopped."
  elif cook2_is_sprint "$TARGET"; then
    printf '%s' " CHẾ ĐỘ CHUẨN BỊ: sprint trước đang chạy cổng. Sự kiện của bạn là PLAN (không phải SLOT): mở luồng phụ chuẩn bị bằng cook2-lanes.sh spawn (chỉ brainstorm + kế hoạch, spawn tự nhận chế độ này), không cần phụ thuộc đã done, không mở luồng viết code, không merge, không đánh dấu done. Khi leader-tick báo OPEN thì sprint mở: làm như leader bình thường (task đã planned được mở lại để viết code từ kế hoạch có sẵn)."
  fi
}
WAKE_HINT=""
FLOW="/workflow-stable"
# Implementer of the phases: claude (default) or opencode (OpenCode, models by role from models.json "opencode"; COOK2_OC_MODEL
# overrides them; make workflow-stable-oc). Recorded per target in .cook2/<target>/implementer (+ oc-model, only for an
# override) once the lock is held;
# phase.sh reads it (the Claude background session does not inherit this environment), lanes inherit it from the leader, and a
# restart without COOK2_IMPLEMENTER keeps what was recorded.
IMPL_FILE=".cook2/$TARGET/implementer"; OC_MODEL_FILE=".cook2/$TARGET/oc-model"; IMPL_WRITE=""
if [ -n "${COOK2_IMPLEMENTER:-}" ]; then
  case "$COOK2_IMPLEMENTER" in claude|opencode) ;; *) echo "cook2-runner: COOK2_IMPLEMENTER must be claude or opencode, got '$COOK2_IMPLEMENTER'" >&2; exit 2 ;; esac
  IMPL=$COOK2_IMPLEMENTER; IMPL_WRITE=1
else
  IMPL=$(cat "$IMPL_FILE" 2>/dev/null || true)
  # a target started by the retired cook4 flow (.cook2/<T>/flow = 4: Codex on the sol API profile) continues on OpenCode, same model
  if [ -z "$IMPL" ] && [ "$(cat ".cook2/$TARGET/flow" 2>/dev/null)" = 4 ]; then
    IMPL=opencode; IMPL_WRITE=1; echo "cook2-runner: $TARGET ran cook4 (flow 4): continuing with the OpenCode implementer" >&2
  fi
  IMPL=${IMPL:-claude}
fi
# Orchestrator: claude (default) or opencode ("full OpenCode": OpenCode plays every role, see scripts/workflow-stable/oc-backend.sh).
# Set by make workflow-stable-ocfull (COOK2_ORCH=opencode) or by the automatic fallback when the Claude usage limit is hit; recorded in
# .cook2/<target>/orchestrator, and for a fallback in .cook2/<target>/fallback ("<until epoch> <previous implementer>"): once the Claude
# limit has reset, the next session goes back to Claude.
ORCH_FILE=".cook2/$TARGET/orchestrator"; FALLBACK_FILE=".cook2/$TARGET/fallback"; ORCH_WRITE=""
if [ -n "${COOK2_ORCH:-}" ]; then
  case "$COOK2_ORCH" in claude|opencode) ;; *) echo "cook2-runner: COOK2_ORCH must be claude or opencode, got '$COOK2_ORCH'" >&2; exit 2 ;; esac
  ORCH=$COOK2_ORCH; ORCH_WRITE=1
else
  ORCH=$(cat "$ORCH_FILE" 2>/dev/null || echo claude)
fi
if [ "$ORCH" = opencode ]; then IMPL=opencode; [ -n "${COOK2_ORCH:-}" ] && IMPL_WRITE=1; fi
# wfcoc flow (owner 12/12/2026): a DeepSeek-Flash OpenCode coordinator dispatches every role through scripts/wfcoc/
# (router.py picks the model, dispatch.sh/phase-wfcoc.sh run it). The marker .cook2/<target>/flow=wfcoc keeps it sticky;
# WFC_FLOW=0 clears it (and the OpenCode markers it set) so the target returns to workflow-stable.
if [ "${WFC_FLOW:-}" = 0 ]; then
  if [ "$(cat ".cook2/$TARGET/flow" 2>/dev/null)" = wfcoc ]; then
    rm -f ".cook2/$TARGET/orchestrator" ".cook2/$TARGET/implementer" ".cook2/$TARGET/oc-model" ".cook2/$TARGET/fallback" ".cook2/$TARGET/oc-orchestrator-model"
  fi
  rm -f ".cook2/$TARGET/flow"; WFC_FLOW=""
fi
case "$(cat ".cook2/$TARGET/flow" 2>/dev/null)" in wfcoc) WFC_FLOW=1 ;; esac
WFC_PROMPT=""
if [ -n "${WFC_FLOW:-}" ]; then
  WFC_FLOW=1; ORCH=opencode; IMPL=opencode; ORCH_WRITE=1; IMPL_WRITE=1; FLOW="/wfcoc"
  WFC_PROMPT="$SRC/scripts/wfcoc/orchestrator-addendum.md"
  [ -r "$WFC_PROMPT" ] && [ -r "$SRC/scripts/wfcoc/router.py" ] \
    || { echo "cook2-runner: wfcoc needs $SRC/scripts/wfcoc/{router.py,orchestrator-addendum.md}; not readable" >&2; exit 2; }
  mkdir -p ".cook2/$TARGET" && printf 'wfcoc\n' > ".cook2/$TARGET/flow"
fi
if [ "$IMPL" = opencode ] || [ "$ORCH" = opencode ]; then
  bash "$SRC/scripts/workflow-stable/opencode.sh" --check >&2 || { echo "cook2-runner: the opencode implementer cannot start (see above)" >&2; exit 2; }
fi
LOG="$DIR/runner.log"
DEADLINE=$(($(date +%s) + MAX_HOURS * 3600))

log() { printf '%s %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG"; }
notify() {
  log "NOTIFY: $1"
  if command -v osascript >/dev/null 2>&1; then
    osascript -e "display notification \"${1//\"/\'}\" with title \"cook2-runner\"" >/dev/null 2>&1 || true
  elif command -v notify-send >/dev/null 2>&1 && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    notify-send "cook2-runner" "$1" >/dev/null 2>&1 || true
  fi
}
strip_ansi() { sed -E $'s/\x1b\\[[0-9;?]*[a-zA-Z]//g; s/\x1b\\][^\x07]*\x07//g'; }

# shellcheck source=scripts/workflow-stable/oc-backend.sh
. "$SRC/scripts/workflow-stable/oc-backend.sh"
session_field() { # $1 short id, $2 field
  case "$1" in oc-*) oc_field "$1" "$2"; return ;; esac
  claude agents --json --all 2>/dev/null | python3 -c '
import json, sys
for s in json.load(sys.stdin):
    if s.get("id") == sys.argv[1]:
        print(s.get(sys.argv[2], "")); break' "$1" "$2"
}

# Seconds to wait if the tail of the session output is a usage-limit stop, else nothing.
limit_wait() { # $1 file with stripped output
  grep -v '^[[:space:]]*$' "$1" | tail -n 6 | python3 -c '
import re, sys, datetime as dt
text = sys.stdin.read()
if not re.search(r"(?i)(usage limit|limit reached|out of (extra )?usage|rate limit|hit your [^.\n]{0,40}limit).{0,120}(reset|try again)", text, re.S):
    sys.exit(0)
import os
from zoneinfo import ZoneInfo
tzm = re.search(r"\(([A-Za-z_]+/[A-Za-z_/+-]+|UTC)\)", text)   # e.g. "resets 3pm (Asia/Saigon)"
ALIASES = {"Asia/Saigon": "Asia/Ho_Chi_Minh", "Asia/Calcutta": "Asia/Kolkata", "Asia/Rangoon": "Asia/Yangon"}
tz = None
for name in (tzm.group(1) if tzm else "", os.environ.get("COOK_TZ", "")):
    if not name:
        continue
    try:
        tz = ZoneInfo(ALIASES.get(name, name)); break
    except Exception:
        pass
now = dt.datetime.now(tz) if tz else dt.datetime.now().astimezone()
m = re.search(r"(?i)(?:in|after)\s+(\d+)\s*(minute|min|hour|hr)", text)
if m:
    n = int(m.group(1)); print(n * (3600 if m.group(2).lower().startswith("h") else 60)); sys.exit(0)
m = re.search(r"(?i)resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?", text)
if m:
    h, mi, ap = int(m.group(1)), int(m.group(2) or 0), (m.group(3) or "").lower()
    if ap == "pm" and h < 12: h += 12
    if ap == "am" and h == 12: h = 0
    t = now.replace(hour=h % 24, minute=mi, second=0, microsecond=0)
    if t <= now:
        # Just past the printed reset: go now. Otherwise it means tomorrow.
        if (now - t).total_seconds() < 900:
            print(0); sys.exit(0)
        t += dt.timedelta(days=1)
    print(int((t - now).total_seconds())); sys.exit(0)
print(-1)'
}

# True if the tail of the session output is a network or transient API error.
is_net_error() { # $1 file with stripped output
  grep -v '^[[:space:]]*$' "$1" | tail -n 6 | grep -qiE "ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|can't reach the api|overloaded|API Error: (5[0-9][0-9]|Connection)|socket hang up|fetch failed"
}

# Block until the Claude API host answers (any HTTP status), polling every 30s.
wait_for_network() {
  until curl -s -o /dev/null -m 10 https://api.anthropic.com; do
    [ "$(date +%s)" -ge "$DEADLINE" ] && return 1
    sleep 30
  done
}

# COOK_RESULT must be on one of the last non-empty lines, alone: SKILL.md and the workflow doc
# contain the literal string, and the session may print them.
cook_result() { # $1 file with stripped output → prints done|stopped or nothing
  # Last 15 non-empty lines; the marker may carry markup/prefix (⏺, *, `) but nothing meaningful after it,
  # which rejects the skill's own text ("`COOK_RESULT: done`: hết task…"). One exception: a note after a spaced dash
  # ("COOK_RESULT: stopped — luồng đang chạy: S8-17", the habit of full OpenCode sessions, 04/12/2026), which the
  # runner counted as an abnormal end until the third one stopped the leader: only for a marker that opens its line
  # (⏺ or ** bold allowed; no backtick, no list marker - or *) and a note without backticks, so a line explaining the rule is not taken.
  # Same for a note in parentheses ("COOK_RESULT: stopped (luồng đang chạy: S15-13)", the leader's habit, S15 11/12/2026: read as
  # an abnormal end, it opened a fresh leader session instead of parking). A `stopped` note in parentheses may also carry backticks
  # ("COOK_RESULT: stopped (đang chạy: S21-01 — lane `cook2-S21-01`)", S21 17/12/2026: read as an abnormal end, the runner waited
  # 5 minutes and opened a fresh leader session that lost the whole sprint context): a wrongly taken `stopped` only parks the
  # leader, while `done` keeps rejecting backticks so a line that merely explains the rule cannot end a sprint.
  # The same holds after a dash (S32, 23/12/2026: "COOK_RESULT: stopped — lane `S32-04` ..." counted as an abnormal end three times in a
  # row, 4 leader sessions per wake-up, each re-reading the whole prompt).
  grep -v '^[[:space:]]*$' "$1" | tail -n 15 \
    | sed -nE -e 's/^[^[:alnum:]]*COOK_RESULT: (done|stopped)[`*_.[:space:]]*$/\1/p' \
        -e 's/^[[:space:]]*(⏺[[:space:]]*)?(\*\*|__)?COOK_RESULT: (done|stopped)(\*\*|__)? (—|–|-) [^`]*$/\3/p' \
        -e 's/^[[:space:]]*(⏺[[:space:]]*)?(\*\*|__)?COOK_RESULT: (done|stopped)(\*\*|__)? \([^`()]*\)[.[:space:]]*$/\3/p' \
        -e 's/^[[:space:]]*(⏺[[:space:]]*)?(\*\*|__)?COOK_RESULT: stopped(\*\*|__)? \([^()]*\)[.[:space:]]*$/stopped/p' \
        -e 's/^[[:space:]]*(⏺[[:space:]]*)?(\*\*|__)?COOK_RESULT: stopped(\*\*|__)? (—|–|-) .*$/stopped/p' | tail -1
}

oc_budget_rotates() { # $1 cook_result, $2 state step, $3 claim status -> 0: a spent OpenCode session is rotated in place
  [ "$1" = done ] && return 1
  case "$2" in needs_owner|blocked) return 1 ;; esac
  case "$3" in needs_owner|needs_fix|blocked|done|stopped|planned) return 1 ;; esac   # stopped/planned: a lane's own end (waits for a dependency, PREP plan done)
  return 0
}

# One task = one PR (make wf / wfcoc): the marker tells the session which rules replace "one PR per phase". wfcoc has its own
# (addendum §J: phase-wfcoc.sh, routed reviewers); ref/task-pr.md is the workflow-stable version.
task_pr_note() {
  [ -f ".cook2/$TARGET/task-pr" ] || return 0
  if [ "${WFC_FLOW:-}" = 1 ]; then
    printf '%s' " Target này chạy chế độ MỘT TASK = MỘT PR (.cook2/$TARGET/task-pr): làm theo §J của $WFC_PROMPT thay cho 'mỗi phase một PR' (nhánh cook2/<task>, phase-wfcoc.sh, mỗi phase một commit, một PR, review một lần)."
  else
    printf '%s' " Target này chạy chế độ MỘT TASK = MỘT PR (.cook2/$TARGET/task-pr): đọc .claude/skills/workflow-stable/ref/task-pr.md và làm theo đó thay cho 'mỗi phase một PR' (nhánh cook2/<task>, mỗi phase một commit, một PR, review một lần)."
  fi
}

# A new session starts from files: state lives in .cook2/<target>/state.json. Lanes always start fresh (one session per phase,
# SKILL.md §5); a woken leader continues its own session when that is cheaper (wake_leader below).
start_session() { # no args
  LEADER_IDLE_POLLS=0
  local prompt out
  local report=".cook2/$TARGET/sprint-report.md" fresh=""
  # SKILL.md §5: the session resumes from this report, but only when it was just built; a missing helper (old
  # worktree) or a failed build keeps the old resume prompt, so a stale report is never read as fresh.
  if [ "$(python3 scripts/workflow-stable/sprint-report.py "$TARGET" 2>/dev/null)" = "$report" ] \
    && ! head -1 "$report" 2>/dev/null | grep -q 'LỖI khi sinh'; then fresh=1; fi
  if [ -f ".cook2/$TARGET/state.json" ]; then
    if [ -n "$fresh" ]; then
      prompt="$FLOW $TARGET $MERGE_MODE$LANE_ARG tiếp tục: khôi phục trạng thái từ $report (§5); không làm lại bước đã xong."
    else
      prompt="$FLOW $TARGET $MERGE_MODE$LANE_ARG tiếp tục: khôi phục trạng thái từ .cook2/$TARGET/state.json, docs/plan/tasks và các PR đang mở; không làm lại bước đã xong."
    fi
  else
    prompt="$FLOW $TARGET $MERGE_MODE$LANE_ARG"
  fi
  prompt="$prompt$(task_pr_note)"
  # The previous session handed off with a summary (OpenCode call budget, or any handoff that wrote one): read it first.
  if [ -n "$NOTES_HINT" ] && [ -s ".cook2/$TARGET/handoff-notes.md" ]; then
    prompt="$prompt Phiên trước bàn giao ($NOTES_HINT): đọc .cook2/$TARGET/handoff-notes.md TRƯỚC TIÊN và làm tiếp đúng bước kế ghi ở đó; chỉ đọc thêm phần skill/ref và file cần cho bước đó, không đọc lại những gì bản tóm tắt đã nêu."
  fi
  NOTES_HINT=""
  prompt="$prompt${JEV_LEADER_HINT:-}"   # Jev commission/authorization turn (scripts/wfcoc/jev-runner.sh jev_leader_hint)
  prompt="$prompt$FILL_HINT$(prep_hint)${WAKE_HINT:+ $WAKE_HINT}"; WAKE_HINT=""
  orch_quota_wait
  if [ "$ORCH" = opencode ]; then
    local orch_prompt
    orch_prompt=$(cat "$SRC/scripts/workflow-stable/opencode-orchestrator.md")
    if [ -n "${WFC_PROMPT:-}" ] && [ -r "$WFC_PROMPT" ]; then
      orch_prompt="$orch_prompt

$(cat "$WFC_PROMPT")"
    fi
    oc_start "$orch_prompt ${prompt#"$FLOW "}$(oc_budget_note)" || { log "không khởi động được phiên OpenCode"; return 1; }
    printf '0/%s\n' "$OC_MAX_CALLS" > "$DIR/oc-calls"
    log "phiên OpenCode $SHORT: $prompt"; STARTED=$(date +%s); return 0
  fi
  # wfcoc leader on Claude (OpenCode out of quota): it needs the same coordinator addendum the OpenCode session gets appended
  if [ "${WFC_FLOW:-}" = 1 ] && [ -n "${WFC_PROMPT:-}" ]; then
    prompt="$prompt Bạn là leader wfcoc chạy bằng Claude vì OpenCode hết quota: đọc $WFC_PROMPT TRƯỚC TIÊN và điều phối đúng như đó (dispatch mọi vai qua scripts/wfcoc/); ngân sách lượt OpenCode không áp dụng."
  fi
  launch_claude "$prompt" || return 1
  RESUME_SIG=""
  log "phiên $SHORT ($SESSION): $prompt"
}
# The sprint leader's session id survives a runner restart in $DIR/leader-session, so a restarted runner can resume it (start_leader)
# instead of always opening a fresh one: "one leader session per sprint" used to hold only on the wake-up path (S15, 10/12/2026).
# Only the sprint leader writes it: a lane (COOK2_LANE_OF set) keeps one session per phase and never does.
is_leader() { [ -z "${COOK2_LANE_OF:-}" ] && cook2_is_sprint "$TARGET"; }
# A Claude LEADER turn that ended without a readable COOK_RESULT (state done: `claude --bg` marks a session "done" when its
# turn ends, yet it still takes chat) is a park, not an abnormal end: the leader answered the owner's chat, or wrote the marker in a
# form cook_result does not read. Rotating opened a fresh leader session (≈40k tokens of rules) and counted towards MAX_FAILS
# (S15, 11/12/2026: twice in one hour, runner at 2/3); parked, leader-tick resumes this same session on the next event.
# Only "done": "stopped" (killed, OOM, stopped from outside) and "failed" stay abnormal ends, so a leader that really died is still
# reported and counted; lanes and OpenCode sessions keep the old path.
leader_turn_parks() { # $1 state -> 0: park
  is_leader || return 1
  case "${SHORT:-}" in ""|oc-*) return 1 ;; esac
  [ "$1" = done ]
}

# ONE NATIVE LEADER SESSION FOR THE WHOLE SPRINT (OpenCode, owner 14/12/2026). The leader used to be forced fresh on every
# wake: leader_plan answered "fresh orchestrator opencode" and oc_sweep deleted the previous native session. The runner now
# records exactly ONE native SID in $DIR/leader-native.json (provider/model/version/account identity plus the cumulative unique
# calls and context of that session) and resumes it by id -- never --continue/--last, which could pick another task's session.
# It renews (a fresh session from state.json / sprint-report.md) only when the retained session is gone, incompatible with the
# current route/account, past COOK2_OC_LEADER_MAX_CALLS (default COOK2_OC_MAX_CALLS, 100) or past COOK2_OC_LEADER_CTX
# (default COOK2_LEADER_COMPACT_CTX, 120000) context tokens, or when the session reached its budget handoff point (the one
# rotation that must not resume a nearly exhausted conversation). Task coordinators keep their own registry under
# .cook2/<task>/jev/sessions: the two identities are separate and neither resumes the other.
LEADER_NATIVE="$DIR/leader-native.json"
LEADER_NATIVE_MAX_CALLS=${COOK2_OC_LEADER_MAX_CALLS:-$OC_MAX_CALLS}
LEADER_NATIVE_CONTEXT=${COOK2_OC_LEADER_CTX:-${COOK2_LEADER_COMPACT_CTX:-120000}}
[[ "$LEADER_NATIVE_MAX_CALLS" =~ ^[0-9]+$ ]] && [ "$LEADER_NATIVE_MAX_CALLS" -gt 0 ] || LEADER_NATIVE_MAX_CALLS=$OC_MAX_CALLS
[[ "$LEADER_NATIVE_CONTEXT" =~ ^[0-9]+$ ]] && [ "$LEADER_NATIVE_CONTEXT" -gt 0 ] || LEADER_NATIVE_CONTEXT=120000
leader_native() { COOK2_OC_BIN="${COOK2_OC_BIN:-}" python3 "$SRC/scripts/wfcoc/jev-session.py" "$@"; }   # trusted bridge, no model calls
leader_native_account() { # $1 short id of a finished leader run: add its calls/context once (idempotent)
  case "${1:-}" in oc-*) ;; *) return 0 ;; esac
  is_leader || return 0
  [ -e "$DIR/oc/$1.accounted" ] && return 0
  [ -s "$DIR/oc/$1.jsonl" ] || return 0
  local sid; sid=$(oc_field "$1" sessionId)
  [ -n "$sid" ] || return 0
  if ! leader_native leader-retained --file "$LEADER_NATIVE" --target "$TARGET" --sid "$sid" >/dev/null 2>&1; then
    : > "$DIR/oc/$1.accounted"   # not the retained leader session (a pre-upgrade run): nothing to add
    return 0
  fi
  leader_native leader-account --file "$LEADER_NATIVE" --target "$TARGET" --turn "$1" --sid "$sid" \
    --events "$DIR/oc/$1.jsonl" >/dev/null 2>&1 && : > "$DIR/oc/$1.accounted"
  return 0
}
leader_native_account_all() { # before a wake decision: every finished run of this leader is accounted (killed turns included)
  local f short
  for f in "$DIR"/oc/oc-*.jsonl; do
    [ -e "$f" ] || continue
    short=$(basename "$f" .jsonl)
    oc_alive "$short" && continue
    leader_native_account "$short"
  done
}
leader_native_plan() { # -> "resume <sid>" | "fresh <reason>"
  [ "${COOK2_LEADER_RESUME:-on}" = off ] && { echo "fresh off"; return 0; }
  local route provider model version
  route=$(oc_orch_route) || { echo "fresh route"; return 0; }
  read -r provider model <<<"$route"
  version=$("${COOK2_OC_BIN:-opencode}" --version 2>/dev/null | tr -d '\r\n')
  [ -n "$provider" ] && [ -n "$model" ] && [ -n "$version" ] || { echo "fresh route"; return 0; }
  leader_native leader-plan --file "$LEADER_NATIVE" --target "$TARGET" --provider "$provider" --model "$model" \
    --version "$version" --max-calls "$LEADER_NATIVE_MAX_CALLS" --context-limit "$LEADER_NATIVE_CONTEXT" \
    2>/dev/null || echo "fresh registry"
}
leader_native_bind() { # $1 native sid, $2 short id: its .identity.json holds the trusted provider/model of that run
  local version
  version=$("${COOK2_OC_BIN:-opencode}" --version 2>/dev/null | tr -d '\r\n')
  [ -n "$version" ] || return 1
  leader_native leader-bind --file "$LEADER_NATIVE" --target "$TARGET" --sid "$1" \
    --identity "$DIR/oc/$2.identity.json" --version "$version" >/dev/null 2>&1
}
leader_native_forget() { [ -e "$LEADER_NATIVE" ] && leader_native leader-forget --file "$LEADER_NATIVE" --target "$TARGET" >/dev/null 2>&1; return 0; }
leader_native_calls() { # cumulative model calls of the retained session (0 when unbound/unreadable)
  local usage
  usage=$(leader_native leader-usage --file "$LEADER_NATIVE" --target "$TARGET" 2>/dev/null) || { echo 0; return 0; }
  python3 -I -c 'import json,sys; print(int(json.loads(sys.argv[1]).get("calls") or 0))' "$usage" 2>/dev/null || echo 0
}
leader_native_continue() { # $1 prompt -> 0 resumed the retained native session, 1 renew (the caller opens ONE fresh session)
  local plan why sid native_rc
  leader_native_account_all
  read -r plan why <<<"$(leader_native_plan)"
  if [ "$plan" != resume ] || [ -z "$why" ]; then
    leader_native_forget                      # released: oc_sweep may now delete the old identity
    log "leader: mở phiên OpenCode mới (${why:-fresh})"
    return 1
  fi
  sid=$why
  case "${SHORT:-}" in oc-*) oc_close "$SHORT" ;; esac   # never two turns of the same leader beside each other
  if oc_start "$(leader_prompt "$1")$(oc_budget_note)" "$sid"; then
    SESSION=$sid LEADER_IDLE_POLLS=0 STARTED=$(date +%s)
    # an adopted leader resumed after a rules change: the hint handed over the diff, so the new rules are now known
    [ -n "${RULES_HINT:-}" ] && { rules_mark; RULES_HINT=""; }
    log "leader: tiếp tục phiên OpenCode $sid → $SHORT"
    return 0
  else
    native_rc=$?
    [ "$native_rc" != 75 ] || return 0
  fi
  log "leader: không mở tiếp được phiên OpenCode $sid; mở phiên mới"
  SESSION="" SHORT="" leader_native_forget
  return 1
}
# Hash of the rules a leader session loaded (SKILL.md + CLAUDE.md), with the commit they came from (leader-rules-rev): a restart that
# pulled new rules from origin/dev resumes the same session and hands it the diff since that commit, instead of a fresh session.
# python3 hashlib, not sha1sum (absent on macOS); prints nothing if it cannot hash, and callers treat that as "rules unknown".
rules_hash() { cat "$WT/.claude/skills/workflow-stable/SKILL.md" "$WT/CLAUDE.md" 2>/dev/null | python3 -c 'import hashlib,sys; print(hashlib.sha1(sys.stdin.buffer.read()).hexdigest())' 2>/dev/null; }
rules_mark() { rules_hash > "$DIR/leader-rules"; git -C "$WT" rev-parse HEAD > "$DIR/leader-rules-rev" 2>/dev/null || rm -f "$DIR/leader-rules-rev"; }
remember_leader_session() { # $1 = session id this one was resumed from (optional)
  is_leader && [ -n "${SESSION:-}" ] || return 0
  case "${SHORT:-}" in
    oc-*)
      # A fresh OpenCode leader turn: record its native SID (and the rules it just loaded) for every later wake.
      if leader_native_bind "$SESSION" "$SHORT"; then rules_mark; else log "leader: không ghi được phiên OpenCode $SESSION"; fi
      return 0 ;;
    ""|saved) return 0 ;;
  esac
  # A Claude leader is a different identity: never resume an older OpenCode conversation after it.
  leader_native_forget
  mkdir -p "$DIR" || return 0
  # A resumed session carries the rules of the conversation it continues: keep the hash taken when they were loaded (a hash taken
  # now would hide rules that a refresh from origin/dev brought in since). Same for the same session id seen again.
  local saved; saved=$(cat "$DIR/leader-session" 2>/dev/null)
  if [ -s "$DIR/leader-rules" ] && [ -n "$saved" ] && { [ "$saved" = "$SESSION" ] || [ "$saved" = "${1:-}" ]; }; then
    printf '%s\n' "$SESSION" > "$DIR/leader-session"; return 0
  fi
  printf '%s\n' "$SESSION" > "$DIR/leader-session"; rules_mark
  return 0
}

# ONE SESSION PER WORKTREE (owner rule 11/12/2026, whole project). Every background Claude session of this worktree, on every
# account, as "<config dir>\t<short id>\t<state>\t<status>\t<pid>". Interactive sessions (the owner's terminal) are not listed.
wt_sessions() {
  local d
  for d in $(cook_account_dirs); do
    CLAUDE_CONFIG_DIR=$d claude agents --json --all 2>/dev/null | python3 -c '
import json, os, sys
try: data = json.load(sys.stdin)
except Exception: data = []
here = os.path.realpath(os.getcwd())
for s in data:
    c = s.get("cwd") or ""
    if not c:
        continue
    c = os.path.realpath(c)
    if (c == here or c.startswith(here + "/")) and s.get("kind") == "background" and s.get("id"):
        # "-" for an empty field: IFS=tab read merges empty columns and would shift status into pid
        print("\t".join([sys.argv[1], s["id"], s.get("state") or "-", s.get("status") or "-", str(s.get("pid") or "-")]))' "$d"
  done
}
# Before a session is opened or resumed (launch_claude), and every ~5 minutes while the runner polls: every OTHER background
# session of this worktree is stopped AND removed from the list (`claude rm` keeps the transcript, so the leader's conversation
# can still be resumed by id). A stopped entry left in the list is not harmless: a message the owner sends to it from the
# chat brings it back to life next to the runner's session (S15, 11/12/2026: old leader e0af7491 woke on a chat
# and reopened two lanes while a fresh leader handled the same events). A foreign session that is working right now (the
# owner chatting in it) is left alone and removed on a later pass, once it is idle. Returns 1 when such a session was seen.
REAP_BUSY_SEEN=""
reap_sessions() { # $@ short ids to keep
  local cfg id st stt pid k busy="" i
  while IFS=$'\t' read -r cfg id st stt pid; do
    [ -n "$id" ] || continue
    [ "$pid" = - ] && pid=""
    for k in "$@"; do [ "$id" = "$k" ] && continue 2; done
    # the session holding the target's session lock is closed only by whoever closes it on purpose (close_session,
    # leader_continue, leader_compact, the owner), never swept here: while it lives no other session opens (lock_wait)
    if [ "$id" = "$(lock_holder_short)" ]; then continue; fi
    if [ "$st" = working ] && [ "$stt" = busy ]; then
      busy=1; [ "$REAP_BUSY_SEEN" = "$id" ] || log "phiên $id đang chạy trong worktree mà không phải của runner: để yên, dọn khi nó rảnh"
      REAP_BUSY_SEEN=$id; continue
    fi
    [ "$st" = stopped ] || CLAUDE_CONFIG_DIR=$cfg claude stop "$id" >/dev/null 2>&1
    CLAUDE_CONFIG_DIR=$cfg claude rm "$id" >/dev/null 2>&1 && log "dọn phiên $id ($st/$stt) khỏi worktree: chỉ giữ một phiên"
    # stopped means its process is gone, not only its entry: wait for it, then end it
    if [ -n "$pid" ] && [ "$pid" != "$$" ]; then
      for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
      kill -0 "$pid" 2>/dev/null && { kill -TERM "$pid" 2>/dev/null; log "tiến trình $pid của phiên $id chưa thoát sau stop: gửi TERM"; }
    fi
  done < <(wt_sessions)
  [ -z "$busy" ]
}
# SESSION LOCK, one per target (owner rule 11/12/2026: one coordinator session per task, and per sprint). $DIR/session.lock names
# the session that holds it ("<short> <config dir> <pid> <since>"). It is released only once that session is closed (stopped,
# removed from the list, its process gone); while it is held, NO new session is opened: the runner waits, and reports it, a lane
# to its leader (<main>/.cook2/locks/<task>, the LOCK event of leader-tick), a leader to the owner. No timeout: a session still
# alive is either working (wait for it) or stuck (the leader or the owner stops it, and the lock frees within a minute).
LOCKF="$DIR/session.lock"
lock_holder_alive() { # -> 0 while the process of the session named in the lock still runs
  # by process, not by state: `claude stop` ends the process at once but leaves the entry "done" with pid None (tested 11/12/2026)
  local short cfg pid _r
  read -r short cfg pid _r < "$LOCKF" 2>/dev/null || return 1
  [ -n "$short" ] || return 1
  [ "$cfg" = - ] && cfg=""
  # a pid of the lock may have been reused (runner killed, machine up for long): it counts only while it is a claude process
  [ -n "$pid" ] && [ "$pid" != - ] && kill -0 "$pid" 2>/dev/null && ps -o command= -p "$pid" 2>/dev/null | grep -q claude && return 0
  { if [ -n "$cfg" ]; then CLAUDE_CONFIG_DIR=$cfg claude agents --json --all; else claude agents --json --all; fi; } 2>/dev/null | python3 -c '
import json, os, sys
try: data = json.load(sys.stdin)
except Exception: sys.exit(0)   # the list cannot be read: count it as alive (never two sessions on a hiccup)
for s in data:
    if s.get("id") == sys.argv[1] and s.get("pid"):
        try: os.kill(int(s["pid"]), 0); sys.exit(0)   # listed under this id: the claude process itself
        except (OSError, ValueError): pass
sys.exit(1)' "$short"
}
lock_holder_short() { # short id of the lock holder while it is alive, else nothing
  [ -s "$LOCKF" ] && lock_holder_alive && cut -d' ' -f1 "$LOCKF"
  return 0
}
# A runner that starts while the session lock is held by a live session of this same target (the previous runner died or was
# restarted without closing it, or a second `make wf T=<T>` ran) does not open another one: it ADOPTS that session (same account)
# and watches it like its own. Another account: lock_wait (report, wait until it is closed).
lock_adopt() {
  local short cfg _r
  [ -s "$LOCKF" ] && lock_holder_alive || return 1
  read -r short cfg _r < "$LOCKF"
  [ "$cfg" = "${CLAUDE_CONFIG_DIR:--}" ] || return 1
  SHORT=$short SESSION=$(session_field "$short" sessionId) STARTED=$(date +%s)
  [ -n "$SESSION" ] || { SHORT=""; return 1; }
  is_leader && echo "$SESSION" > "$DIR/leader-session"
  log "phiên $short còn sống và đang giữ khóa phiên $TARGET: dùng lại, không mở phiên mới"
  return 0
}
lock_take() { # after a successful launch: the new session holds the lock
  local pid; pid=$(session_field "$SHORT" pid)
  printf '%s %s %s %s\n' "$SHORT" "${CLAUDE_CONFIG_DIR:--}" "${pid:--}" "$(date '+%FT%T')" > "$LOCKF"
  rm -f "$MAIN/.cook2/locks/$TARGET"
}
lock_release() { # after the holder was stopped: free the lock once it is really gone; 1 (lock kept) if it is still alive
  local i
  [ -s "$LOCKF" ] || return 0
  for i in $(seq 1 "${COOK2_LOCK_RELEASE_WAIT:-20}"); do
    lock_holder_alive || { rm -f "$LOCKF"; return 0; }
    sleep 1
  done
  CLOSED_BY_ME=$(cut -d' ' -f1 "$LOCKF")
  log "phiên giữ khóa ($CLOSED_BY_ME) vẫn còn sống sau khi dừng: chưa nhả khóa"
  return 1
}
CLOSED_BY_ME=""
lock_wait() { # before a launch: wait until the lock is free (no timeout), reporting once
  local short cfg pid since msg reported=""
  while [ -s "$LOCKF" ] && lock_holder_alive; do
    # a session this runner closed itself whose stop did not take: close it again (never someone else's session)
    if [ -n "${CLOSED_BY_ME:-}" ] && [ "$(cut -d' ' -f1 "$LOCKF")" = "$CLOSED_BY_ME" ]; then
      claude stop "$CLOSED_BY_ME" >/dev/null 2>&1; claude rm "$CLOSED_BY_ME" >/dev/null 2>&1
      sleep 5; lock_holder_alive || break
    fi
    if [ -z "$reported" ]; then
      read -r short cfg pid since < "$LOCKF"
      msg="phiên $short (tài khoản $(basename "${cfg/#-/default}"), từ $since) còn sống, chưa nhả khóa phiên: chưa mở phiên mới cho $TARGET"
      log "$msg"
      if [ -n "${COOK2_LANE_OF:-}" ]; then mkdir -p "$MAIN/.cook2/locks" && printf '%s\n' "$msg" > "$MAIN/.cook2/locks/$TARGET"
      else notify "$msg. Phiên đó xong việc hoặc được dừng (CLAUDE_CONFIG_DIR=${cfg/#-/} claude stop $short) thì runner tự mở tiếp."; fi
      reported=1
    fi
    sleep "${COOK2_LOCK_POLL:-60}"
  done
  rm -f "$LOCKF" "$MAIN/.cook2/locks/$TARGET"
  [ -n "$reported" ] && log "khóa phiên $TARGET đã nhả: mở phiên mới"
  return 0
}
launch_claude() { # $1 prompt, $2 session uuid to resume (optional) -> sets SHORT, SESSION, STARTED
  local out
  # never two sessions: idle leftovers of this worktree go first (the session being resumed included: its transcript stays), and
  # nothing is opened while the session lock is held by a session that is still alive
  reap_sessions || true
  lock_wait
  out=$(claude --bg ${2:+--resume "$2"} --model "$COOK_MODEL" --permission-mode "$MODE" "$1" </dev/null 2>&1)
  SHORT=$(printf '%s' "$out" | strip_ansi | grep -oE 'claude stop [a-z0-9]+' | awk '{print $3}' | head -1)
  if [ -z "$SHORT" ]; then
    log "không khởi động được phiên: $(printf '%s' "$out" | strip_ansi | tail -3)"; SESSION=""
    sleep 5; reap_sessions || true   # a half-started session whose id we could not read must not live on next to the next one
    return 1
  fi
  SESSION=$(session_field "$SHORT" sessionId)
  STARTED=$(date +%s)
  lock_take
  # kept for the main loop: when the id is read later, the resumed conversation must keep the rules hash it was loaded with
  RESUMED_FROM=${2:-}
  remember_leader_session "$RESUMED_FROM"
}

# ONE LEADER SESSION FOR THE WHOLE SPRINT (owner decisions 10/12 and 11/12/2026). Whatever brings the leader back (a leader-tick
# event, a runner restart, a session that died, a usage limit, a network error), the runner continues the SAME conversation
# (`claude --bg --resume <id>` after `claude rm` keeps the id: tested 11/12/2026) with a short prompt, never a fresh session that
# reads CLAUDE.md and SKILL.md again. A large conversation is compacted in place first (`/compact`, sent through the same resume:
# tested 11/12/2026) once its context passes COOK2_LEADER_COMPACT_CTX tokens (120k). Fresh only when there is nothing to resume
# (no saved id, no transcript, OpenCode orchestrator, COOK2_LEADER_RESUME=off) or the resume itself failed; the old entry is
# removed first either way (launch_claude). Lanes keep one session per phase from a short sprint report (SKILL.md §5).
RESUME_SIG=""
leader_plan() { # $1 session uuid -> "resume|compact|fresh <why>"
  [ "${COOK2_LEADER_RESUME:-on}" = off ] && { echo "fresh COOK2_LEADER_RESUME=off"; return; }
  is_leader || { echo "fresh không phải leader"; return; }
  [ "$ORCH" = claude ] || { echo "fresh orchestrator $ORCH"; return; }
  [ -n "$1" ] || { echo "fresh chưa có phiên leader"; return; }
  python3 "$SRC/scripts/workflow-stable/resume-check.py" "$PROJDIR/$1.jsonl" "${COOK2_LEADER_COMPACT_CTX:-120000}" 2>&1 || true
}
# Compact the leader conversation $1 in place; on success SESSION is the id to resume next. The focus keeps what the leader needs.
boundaries() { local n; n=$(grep -c 'compact_boundary' "$1" 2>/dev/null); echo "${n:-0}"; }   # grep -c prints 0 and exits 1 on no match
leader_compact() { # $1 session uuid
  local i before
  # the same id is resumed every time, so the transcript may already hold an older boundary: a NEW one is required
  before=$(boundaries "$PROJDIR/$1.jsonl")
  launch_claude "/compact Giữ: vai trò leader $TARGET và luật đã nạp (SKILL.md, ref/leader.md, CLAUDE.md), chế độ merge $MERGE_MODE, quyết định và lời dặn của chủ dự án, luồng phụ đang chạy, việc đang dở. Bỏ: output lệnh, nội dung file đã đọc, sự kiện đã --ack." "$1" || return 1
  for i in $(seq 1 60); do
    sleep 10
    [ -n "$SESSION" ] || SESSION=$(session_field "$SHORT" sessionId)
    [ -n "$SESSION" ] && [ "$(boundaries "$PROJDIR/$SESSION.jsonl")" -gt "$before" ] \
      && [ "$(session_field "$SHORT" status)" != busy ] && break
  done
  if [ -z "$SESSION" ] || [ "$(boundaries "$PROJDIR/$SESSION.jsonl")" -le "$before" ] \
     || [ "$(session_field "$SHORT" status)" = busy ]; then
    log "nén phiên leader $1 không xong"
    # never leave the compacting session running: it holds the session lock
    claude stop "$SHORT" >/dev/null 2>&1; claude rm "$SHORT" >/dev/null 2>&1; lock_release || true; SHORT=""
    return 1
  fi
  claude stop "$SHORT" >/dev/null 2>&1; claude rm "$SHORT" >/dev/null 2>&1; lock_release; SHORT=""
  log "đã nén phiên leader $1 → $SESSION"
}
# Continue the ONE leader conversation with prompt $1. 0 = continued; 1 = nothing to continue or the resume failed (the caller
# then opens exactly one fresh session, after launch_claude removed every other one).
leader_continue() { # $1 prompt
  local uuid plan why old_sig was=$ORCH
  # a sprint leader is only ever resumed here, so the route (OpenCode quota hold, Claude limit fallback) is refreshed here too
  orch_quota_wait
  if [ "$was" = claude ] && [ "$ORCH" = opencode ]; then   # the parked Claude leader must not live on beside the new OpenCode one
    case "$SHORT" in ''|oc-*|saved) ;; *) claude stop "$SHORT" >/dev/null 2>&1; claude rm "$SHORT" >/dev/null 2>&1; lock_release ;; esac
    SHORT=""
    leader_native_forget   # a conversation led by Claude in between is not the OpenCode one
  fi
  if [ "$ORCH" = opencode ]; then
    leader_native_continue "$1" || return 1
    return 0
  fi
  uuid=${SESSION:-$(cat "$DIR/leader-session" 2>/dev/null)}
  read -r plan why <<<"$(leader_plan "$uuid")"
  case "$plan" in resume|compact) ;; *) log "leader: không tiếp tục được phiên cũ (${why:-$plan}), mở phiên mới"; return 1 ;; esac
  # the transcript still ends with the reply the leader parked on: the main loop waits for a NEW reply (RESUME_SIG)
  old_sig=$(SESSION=$uuid SHORT=saved dump_output 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 3 | cksum)
  # no usage line here: the continued conversation carries these messages, recorded once when it ends
  [ -n "$SHORT" ] && case "$SHORT" in oc-*|saved) ;; *) claude stop "$SHORT" >/dev/null 2>&1; claude rm "$SHORT" >/dev/null 2>&1; lock_release ;; esac
  if [ "$plan" = compact ]; then
    SESSION=$uuid
    if leader_compact "$uuid"; then uuid=$SESSION; else log "leader: nén không xong, tiếp tục phiên chưa nén"; fi
  fi
  if launch_claude "$1" "$uuid"; then
    RESUME_SIG=$old_sig LEADER_IDLE_POLLS=0
    # the rules hint of an adopted leader was delivered with this prompt: mark the rules as loaded (only then)
    [ -n "${RULES_HINT:-}" ] && { rules_mark; RULES_HINT=""; }
    log "leader: tiếp tục phiên $uuid → $SHORT ($SESSION) ($why)"
    return 0
  fi
  log "leader: resume phiên $uuid không được"
  SESSION="" SHORT=""
  return 1
}
RULES_HINT=""
leader_prompt() { echo "Tiếp tục phiên leader $TARGET $MERGE_MODE (không gọi lại /workflow-stable, luật đã có ở trên).${RULES_HINT:-}$(prep_hint) $1${JEV_LEADER_HINT:-}"; }
# Wake the parked leader with $1: continue its session; a fresh one only when it cannot be continued.
wake_leader() { # $1 hint
  if leader_continue "$(leader_prompt "$1")"; then return 0; fi
  close_session "leader-tick"; SHORT="" SESSION=""
  WAKE_HINT=$1
  start_session
}

# No Remote Control (owner decision 12/12/2026): a parked leader is woken by leader-tick only; the owner is reached by
# notify (runner.log, desktop notification) and OWNER-REPORT.md, and acts from the shell.
unpark() { parked=""; }
# True if another Claude session in this checkout is working (e.g. one the owner opened by hand).
other_busy() {
  claude agents --json 2>/dev/null | python3 -c '
import json, os, sys
here = os.path.realpath(os.getcwd())
for s in json.load(sys.stdin):
    c = s.get("cwd") or ""
    if not c:
        continue
    if os.path.realpath(c) == here and s.get("status") == "busy" and s.get("sessionId") != sys.argv[1]:
        sys.exit(0)
sys.exit(1)' "$SESSION"
}

# One runner per checkout: a second `make cook` would start a second autonomous /cook on the same PRs.
# (Locks are per machine: never run cook on two machines at once.)
LOCK="$DIR/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  other=$(cat "$LOCK/pid" 2>/dev/null); [ -z "$other" ] && { sleep 2; other=$(cat "$LOCK/pid" 2>/dev/null); }
  if [ -z "$other" ] || kill -0 "$other" 2>/dev/null; then
    echo "cook2-runner $TARGET đang chạy (pid ${other:-?}). Dừng nó trước: make cook2-stop T=$TARGET; chắc chắn không còn runner thì: rm -rf $LOCK" >&2; exit 1
  fi
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 1     # stale lock from a dead runner
fi
echo $$ > "$LOCK/pid.tmp" && mv "$LOCK/pid.tmp" "$LOCK/pid"
exec 8>&-   # parallel-limit lock: this runner now counts as live
# A second runner for the same target outside this lock (another checkout, a stale copy): refuse.
# Skips itself, its parent (caffeinate from make cook2) and its own subshells.
other=$(ps -axo pid=,ppid=,command= | awk -v me=$$ -v pp=$PPID -v t="$TARGET" '
  $1 != me && $1 != pp && $2 != me && $0 !~ /awk/ && $0 ~ ("cook2-runner\\.sh " t "( |$)") && $0 !~ /caffeinate|systemd-inhibit/ {print $1}' | head -1)
# A runner of another repo on this machine (workshopman-crm also has an S15) must not block this one: ignore it when its
# git common dir differs from ours (needs /proc, i.e. Linux; elsewhere the old behaviour stays).
if [ -n "$other" ] && [ -d "/proc/$other/cwd" ]; then
  _mine=$(cd "$(git rev-parse --git-common-dir)" && pwd -P)
  _theirs=$(cd "/proc/$other/cwd" 2>/dev/null && cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P)
  [ -n "$_theirs" ] && [ "$_theirs" != "$_mine" ] && other=""
fi
[ -z "$other" ] || { rm -rf "$LOCK"; echo "cook2-runner: another runner for $TARGET is running (pid $other); stop it first" >&2; exit 1; }
mkdir -p .cook

# A task with per-phase work (branch or merged/open PR cook2/<task><phase>-slug; the one-PR branch is exactly cook2/<task>)
# finishes per phase. 0: has it, 1: none, 2: GitHub did not answer.
per_phase_work() {
  local re="cook2/${TARGET}[-a-z]" prs
  git for-each-ref --format='%(refname)' refs/heads/cook2 refs/remotes/origin/cook2 2>/dev/null \
    | grep -E "^refs/(heads|remotes/origin)/$re" >/dev/null && return 0
  prs=$(gh pr list --state all --search "head:cook2/$TARGET" --limit 100 --json headRefName,state \
    --jq '.[] | select(.state != "CLOSED") | .headRefName' 2>/dev/null) || return 2
  printf '%s\n' "$prs" | grep -E "^$re" >/dev/null && return 0
  return 1
}
# make wf / wfcoc set COOK2_TASK_PR=1 (=0 clears it); sticky per target, lanes follow their leader. A target not yet in the mode
# enters it only when no per-phase work exists; a candidate-branch trial never does (its PRs go to the feature branch).
set_task_pr() {
  local marker=".cook2/$TARGET/task-pr" rc
  case "${COOK2_TASK_PR:-}" in
    0) rm -f "$marker" ;;
    1)
      [ -z "${TRIAL_GRANT:-}" ] && [ ! -f "$marker" ] || return 0
      if cook2_is_task "$TARGET"; then
        per_phase_work; rc=$?
        case $rc in
          0) log "$TARGET đã có nhánh/PR theo phase: giữ mỗi phase một PR"; return 0 ;;
          2) log "không đọc được PR của $TARGET (gh lỗi): giữ mỗi phase một PR"; return 0 ;;
        esac
      fi
      mkdir -p ".cook2/$TARGET" && : > "$marker" ;;
  esac
}

if [ -n "$IMPL_WRITE" ]; then
  # oc-model only records an owner override (COOK2_OC_MODEL); without one the models come from models.json by role
  if [ "$IMPL" = opencode ]; then printf '%s\n' opencode > "$IMPL_FILE"
    if [ -n "${COOK2_OC_MODEL:-}" ]; then printf '%s\n%s\n' "$COOK2_OC_MODEL" "${COOK2_OC_PROVIDER:-}" > "$OC_MODEL_FILE"; else rm -f "$OC_MODEL_FILE"; fi
  else rm -f "$IMPL_FILE" "$OC_MODEL_FILE"; fi
fi
set_task_pr
if [ -n "$ORCH_WRITE" ]; then
  if [ "$ORCH" = opencode ]; then
    if [ -n "${COOK2_OC_ORCH_MODEL:-}${COOK2_OC_ORCH_PROVIDER:-}" ]; then
      [[ "${COOK2_OC_ORCH_MODEL:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]*$ && "${COOK2_OC_ORCH_PROVIDER:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] \
        || { echo "cook2-runner: coordinator pin requires both model and provider identifiers" >&2; rm -rf "$LOCK"; exit 2; }
      printf '%s\n%s\n' "$COOK2_OC_ORCH_MODEL" "$COOK2_OC_ORCH_PROVIDER" > ".cook2/$TARGET/oc-orchestrator-model"
    fi
    printf '%s\n' opencode > "$ORCH_FILE"
    if [ -n "${COOK2_FALLBACK_UNTIL:-}" ]; then printf '%s %s\n' "$COOK2_FALLBACK_UNTIL" "${COOK2_FALLBACK_PREV:-claude}" > "$FALLBACK_FILE"; else rm -f "$FALLBACK_FILE"; fi
  else rm -f "$ORCH_FILE" "$FALLBACK_FILE"; fi
fi
PARK_HOURS=${COOK_PARK_HOURS:-12}        # parked this long with no chat: exit
IDLE_MIN=${COOK_IDLE_RESTART_MIN:-15}    # idle this long with nothing running: restart fresh
HANDOFF="$DIR/handoff"
PROJDIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd | sed 's#[^a-zA-Z0-9]#-#g')"   # the pinned account's transcripts
RUNNING=".cook2/$TARGET/running"
SESSION="" SHORT="" STARTED=0 fails=0 net_fails=0 empty=0 parked="" parked_at=0 handled="" hoff_wait=0 same_sig="" same_count=0
NOTES_HINT="" BUDGET_ROTATION="" budget_count=0 OC_MAX_ROTATIONS=${COOK2_OC_MAX_ROTATIONS:-12}

state_field() { python3 - "$1" ".cook2/$TARGET/state.json" <<'PY' 2>/dev/null
import json, sys
try:
    print(json.load(open(sys.argv[2])).get(sys.argv[1], ""))
except Exception:
    pass
PY
}

# The last assistant message of the session, from its transcript; `claude logs` is terminal output whose
# cursor moves eat spaces, and a session may not reach state "done" when its turn ends.
dump_output() {
  case "$SHORT" in oc-*) oc_dump "$SHORT"; return ;; esac
  local f="$PROJDIR/$SESSION.jsonl"
  if [ -n "$SESSION" ] && [ -f "$f" ]; then
    python3 - "$f" <<'PY' 2>/dev/null
import json, sys
last = ""
for line in open(sys.argv[1], errors="replace"):
    try:
        d = json.loads(line)
    except Exception:
        continue
    if d.get("type") != "assistant":
        continue
    text = "".join(b.get("text", "") for b in (d.get("message") or {}).get("content") or [] if isinstance(b, dict) and b.get("type") == "text")
    if text.strip():
        last = text
print(last)
PY
  else
    claude logs "$SHORT" 2>/dev/null | strip_ansi
  fi
}

helper_running() {
  local p n found=1
  for p in "$RUNNING"/*; do
    [ -e "$p" ] || continue
    n=$(basename "$p")
    if kill -0 "$n" 2>/dev/null; then found=0; else rm -f "$p"; fi
  done
  return "$found"
}
recent_activity() { [ -n "$(find "$PROJDIR" -type f -path "*$SESSION*" -mmin "-$IDLE_MIN" 2>/dev/null | head -1)" ]; }

kill_tree() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done; kill -TERM "$1" 2>/dev/null; }
# Whatever the finished session left behind: its helpers (with their children) and one-off containers.
cleanup_leftovers() {
  local p n
  for p in "$RUNNING"/*; do
    [ -e "$p" ] || continue
    n=$(basename "$p"); kill -0 "$n" 2>/dev/null && kill_tree "$n"; rm -f "$p"
  done
  docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.oneoff=True" 2>/dev/null | xargs -r docker rm -f >/dev/null 2>&1
}
stack_stop() { docker compose stop >/dev/null 2>&1 || true; }
# the seen file makes every line count only what is new: the leader records the same session several times (one session per sprint)
record_usage() { [ -n "$SESSION" ] && python3 scripts/cook2-usage.py "$PROJDIR" "$SESSION" "$(state_field task)" "$(state_field phase)" "$1" "$DIR/usage-seen-$SESSION" >> ".cook2/$TARGET/usage.md" 2>/dev/null; }
close_session() { # $1 why
  [ -n "$SHORT" ] || return 0
  case "$SHORT" in oc-*) is_leader && leader_native_account "$SHORT"; oc_close "$SHORT"; return 0 ;; esac
  record_usage "$1"
  claude stop "$SHORT" >/dev/null 2>&1 || true
  # and off the list: a stopped entry comes back to life when the owner messages it (one session per worktree, reap_sessions)
  claude rm "$SHORT" >/dev/null 2>&1 || true
  lock_release || true
}
# THE LEADER IS NEVER SHUT DOWN BY A SCRIPT WHILE ITS SPRINT IS NOT FINISHED (owner rule 11/12/2026). Everything that ends a lane
# runner (failures in a row, lost session, deadline, a session that cannot start, a long park) parks the leader instead: its
# current session is stopped, the runner stays, leader-tick keeps watching the lanes and wakes the SAME conversation on the next
# event (leader_continue). Only a finished sprint (finished.sh) or the owner (make cook2-stop T=<S> FORCE=1, SIGTERM) ends it.
# For a lane runner it returns 1 and the caller notifies and exits, as before.
leader_hold() { # $1 why (told to the owner); 1 for a non-leader (the caller notifies and exits as before)
  is_leader || return 1
  notify "$1 Leader $TARGET không thoát (sprint chưa xong): đỗ, leader-tick đánh thức lại đúng phiên này khi có sự kiện."
  close_session "giữ leader"; SHORT="" SESSION=""
  parked=hold parked_at=$(date +%s); fails=0 net_fails=0 same_count=0 empty=0
  DEADLINE=$(( $(date +%s) + MAX_HOURS * 3600 ))
  return 0
}

# Close the current session and start a new one from state.json.
rotate() { # $1 why, $2 "keep" to leave helpers running (limit, network)
  local sig budget_head=${BUDGET_ROTATION:-}
  sig="$(state_field task)|$(state_field phase)|$(state_field step)"
  # A summary written during the session that just ended: the next one starts from it.
  [ -s ".cook2/$TARGET/handoff-notes.md" ] && [ "$(python3 -c 'import os,sys; print(int(os.path.getmtime(sys.argv[1])))' ".cook2/$TARGET/handoff-notes.md" 2>/dev/null || echo 0)" -ge "$STARTED" ] && NOTES_HINT=$1
  if [ -n "$BUDGET_ROTATION" ]; then
    # One long phase may need several 100-call sessions in a row: those do not count toward the "same step" guard, but
    # sessions that keep running out (OC_MAX_ROTATIONS in a row) still stop the runner.
    BUDGET_ROTATION=""; budget_count=$((budget_count + 1))
    if [ "$budget_count" -gt "$OC_MAX_ROTATIONS" ]; then
      close_session "$1"; SHORT="" SESSION=""
      is_leader && { leader_hold "cook2 $TARGET cần bạn: $budget_count phiên OpenCode liền hết lượt gọi model (ở $sig)."; return 0; }
      notify "cook2 $TARGET cần bạn: $budget_count phiên OpenCode liền hết lượt gọi model (ở $sig). Runner dừng, xem .cook2/$TARGET/runner/runner.log"; exit 1
    fi
  else
    budget_count=0
    if [ "$sig" = "$same_sig" ]; then same_count=$((same_count + 1)); else same_sig=$sig same_count=1; fi
  fi
  is_leader || close_session "$1"   # the leader's session is stopped by leader_continue (closed below only if it cannot go on)
  [ "${2:-}" = keep ] || cleanup_leftovers
  rm -f "$HANDOFF"; unpark; handled="" hoff_wait=0
  if [ "$same_count" -gt 3 ]; then
    is_leader && { leader_hold "cook2 $TARGET cần bạn: $same_count phiên liền vẫn ở $sig (xem .cook2/$TARGET/runner/runner.log)."; return 0; }
    SHORT="" SESSION=""
    notify "cook2 $TARGET cần bạn: mở phiên mới $same_count lần mà vẫn ở $sig. Runner dừng, xem .cook2/$TARGET/runner/runner.log"; exit 1
  fi
  # The leader never rotates to a fresh session for an ordinary end: the same conversation goes on (network error, a session that
  # died). A budget handoff is the one exception: the session reached its configured call budget, so it renews from the handoff
  # notes instead of being resumed for a turn that would hit the hard limit.
  [ -n "$budget_head" ] && is_leader && leader_native_forget
  if is_leader && leader_continue "$(leader_prompt "Phiên vừa dừng ($1): chạy scripts/workflow-stable/leader-tick.sh $TARGET --show, xử lý từng dòng, rồi --ack và kết thúc bằng COOK_RESULT: stopped.")"; then
    log "đổi phiên ($1): tiếp tục phiên leader"; return 0
  fi
  is_leader && close_session "$1"
  log "đổi phiên ($1): $sig"
  start_session || { SHORT="" SESSION=""; is_leader && { leader_hold "cook2 $TARGET cần bạn: không mở được phiên leader."; return 0; }; notify "cook2 $TARGET cần bạn: không mở được phiên mới"; exit 1; }
}

# Safety net: the owner hears about every wait even if the session forgets its own notification.
notify_owner() {
  local step sig f="$DIR/last-owner-notify"
  step=$(state_field step)
  case "$step" in needs_owner|blocked) ;; *) return 0 ;; esac
  sig="$(state_field phase)|$step|$(state_field pr)"
  [ "$(cat "$f" 2>/dev/null)" = "$sig" ] && return 0
  printf '%s' "$sig" > "$f"
  notify "cook2 $TARGET cần bạn: $(state_field phase) $step, PR #$(state_field pr). Nhắn vào cook2-$TARGET"
}

# Parallel lane finished (done or stopped): stop its session, free its slot, stack and disk (scripts/cook2-lane-close.sh).
# The runner's own cwd (the lane worktree) may be removed: nothing relative runs after this.
LANE_CLOSED="" NO_LANE_CLOSE=""
# A trial that finished on its candidate branch (jev-runner exit 21): report it, never `close_lane done`, never a dev done.
trial_complete() {
  notify "wfcoc TRIAL $TARGET hoàn tất trên nhánh ứng viên origin/${WFC_TRIAL_BASE:-?} (không phải done trên dev: không ghi dấu done, không đóng luồng). Xem .cook2/$TARGET/trial/complete.json"
  rm -rf "$LOCK"; exit 0
}

close_lane() { # $1 done|stopped
  [ -n "${COOK2_LANE_OF:-}" ] || return 0
  # A lane Jev handed back to this legacy session reports its green task gate to the Jev sprint parent (jev/callbacks.py).
  if [ "$1" = done ] && [ -f "$WT/.cook2/$TARGET/jev/state.json" ]; then
    python3 "$SRC/scripts/wfcoc/jev-runner.py" --root "$WT" --target "$TARGET" --report-handback >> "$DIR/runner.log" 2>&1 \
      || log "Jev: không báo được task xong cho sprint cha (xem runner.log)"
  fi
  LANE_CLOSED=1
  case "$SHORT" in oc-*)   # an OpenCode orchestrator is no Claude session: lane-close cannot stop it by cwd
    oc_close "$SHORT"
    for _i in 1 2 3 4 5 6 7 8 9 10; do oc_alive "$SHORT" || break; sleep 1; done
    oc_sweep ;;             # the lane's sessions leave OpenCode's store with the lane (owner 05/12/2026)
  esac
  record_usage "lane $1"
  cleanup_leftovers
  log "đóng luồng phụ ($1)"
  rm -rf "$LOCK"
  bash "$SRC/scripts/cook2-lane-close.sh" "$TARGET" "$1" "$SHORT" 2>&1 | tail -6 >> "$MAIN/.cook2/lanes/$TARGET.log"
  rm -f "$MAIN/.cook2/locks/$TARGET"
  SHORT="" SESSION=""
}
# A runner whose worktree was removed (lane-close) and made again by a new spawn still runs in the deleted directory: it no
# longer sees its files, logs into nothing and holds no lock the others can read, yet keeps the task's name (S15-03,
# 11/12/2026: such a runner slept for 15 minutes next to the new lane). It must leave without touching anything: the Compose
# project, the claim and the lock belong to the new lane now.
ORPHAN=""
wt_orphaned() { command -v python3 >/dev/null 2>&1 || return 1; ! python3 -c 'import os,sys; a=os.stat("."); b=os.stat(sys.argv[1]); sys.exit(0 if (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino) else 1)' "$WT" 2>/dev/null; }
on_exit() {
  if [ -n "${JEV_OWNED:-}" ]; then
    # Supervised jobs outlive a model turn/runner crash. An explicit stop drains
    # only this target; never invoke legacy stopped-lane cleanup over live jobs.
    if [ -n "$NO_LANE_CLOSE" ]; then
      python3 "$SRC/scripts/wfcoc/jev-runner.py" --root "$WT" --target "$TARGET" --stop >> "$DIR/runner.log" 2>&1 || true
    fi
    rm -rf "$LOCK"
    return
  fi
  if [ -n "$ORPHAN" ] || wt_orphaned; then close_session "runner mồ côi"; return; fi
  # Whatever ends a lane (giving up after failures, lost session, deadline) closes it too, so no blocked session, stack and
  # worktree stay behind. NOT on a signal (the owner, cook2-account.sh pause or restart-runner.sh stopped it: no-close).
  if [ -n "${COOK2_LANE_OF:-}" ] && [ -z "$LANE_CLOSED$NO_LANE_CLOSE" ]; then close_lane stopped; return; fi
  [ -n "$LANE_CLOSED" ] && return
  close_session "runner exit"
  case "$SHORT" in oc-*) for _i in 1 2 3 4 5 6 7 8 9 10; do oc_alive "$SHORT" || break; sleep 1; done; oc_sweep ;; esac
  cleanup_leftovers
  stack_stop
  rm -rf "$LOCK"
}
trap on_exit EXIT
trap 'NO_LANE_CLOSE=1; touch "$DIR/no-close" 2>/dev/null; exit 143' TERM INT

# Check before any legacy reap/cleanup/start. A restarted owner adopts durable
# supervised jobs rather than opening a competing task coordinator.
JEV_OWNED=""
# `make wfcoc-jev T=<t>` configured this target in the main checkout: carry it into the control worktree first (wfcoc only,
# not a candidate-branch trial), so it wins over the checkout default below.
if [ -z "${TRIAL_GRANT:-}" ] && { [ "${WFC_FLOW:-}" = 1 ] || [ "$(cat "$WT/.cook2/$TARGET/flow" 2>/dev/null)" = wfcoc ]; } \
    && wfcoc_carry_jev_config "$MAIN" "$WT" "$TARGET"; then
  log "Jev theo cấu hình riêng của $TARGET (make wfcoc-jev) ở $MAIN/.cook2/$TARGET/jev/config.json"
fi
# A lane of a sprint configured with `make wfcoc-jev T=S25` inherits the sprint's config before its first session, so Jev
# is active from the start (model/code_model scopes and target Jev-active rules §J in the first plan prompt).
if [ -z "${TRIAL_GRANT:-}" ] && [ -n "${COOK2_LANE_OF:-}" ] \
    && { [ "${WFC_FLOW:-}" = 1 ] || [ "$(cat "$WT/.cook2/$TARGET/flow" 2>/dev/null)" = wfcoc ]; } \
    && wfcoc_inherit_parent_jev_config "$MAIN" "$WT" "$TARGET" "$COOK2_LANE_OF"; then
  log "Jev theo cấu hình sprint $COOK2_LANE_OF cho lane $TARGET ở $MAIN/.cook2/$COOK2_LANE_OF/jev/config.json"
fi
# `make wfcoc-jev-default`: Jev on for every new target of this checkout. A target with its own config (configured, or handed
# back to the legacy leader: mode off) and a candidate-branch trial keep theirs.
if [ -f "$MAIN/.cook2/jev-default/config.json" ] && [ ! -e "$WT/.cook2/$TARGET/jev/config.json" ] && [ -z "${TRIAL_GRANT:-}" ] \
    && { [ "${WFC_FLOW:-}" = 1 ] || [ "$(cat "$WT/.cook2/$TARGET/flow" 2>/dev/null)" = wfcoc ]; }; then   # wfcoc only
  mkdir -p "$WT/.cook2/$TARGET/jev" && cp "$MAIN/.cook2/jev-default/config.json" "$WT/.cook2/$TARGET/jev/config.json" \
    && log "Jev bật cho $TARGET theo mặc định của checkout ($MAIN/.cook2/jev-default/config.json)"
fi
. "$SRC/scripts/wfcoc/jev-runner.sh"
jev_runner_probe; _jrc=$?
case "$_jrc" in 10) jev_runner_loop ;; 0) ;; *) JEV_OWNED=1; jev_runner_loop ;; esac

# Single coordinator: every background session left in this worktree (any account) is stopped and removed; refuse if one is
# still working (never cut a lane whose session works, nor the owner's chat).
reap_sessions || { echo "cook2-runner: một phiên đang chạy trong worktree này (claude agents); đợi nó xong hoặc claude stop rồi chạy lại" >&2; NO_LANE_CLOSE=1; exit 1; }
# an adopted session keeps its helpers (phase.sh, claude -p) and its handoff: only a runner that opens a new session cleans them
if [ -z "$(lock_holder_short)" ]; then
  cleanup_leftovers
  rm -f "$HANDOFF"
fi
# A restarted leader runner continues the saved leader conversation (leader_continue), whatever changed meanwhile: sessions left
# in the worktree were removed above; new rules from origin/dev are handed over as a diff since the commit the session loaded them
# from, so the leader reads only what changed. An OpenCode leader continues its one retained native SID (no leader-session file).
# A fresh session only when there is nothing to continue or the resume failed.
start_leader() {
  local prev rev hint="" refresh=""
  prev=$(cat "$DIR/leader-session" 2>/dev/null)
  if is_leader; then
    orch_refresh
    if [ "$ORCH" = opencode ]; then
      # The OpenCode leader has no Claude leader-session file: its ONE retained native SID is what a restart continues.
      if [ "$(cat "$DIR/leader-rules" 2>/dev/null)" != "$(rules_hash)" ] || [ -z "$(rules_hash)" ]; then
        refresh=1; rev=$(cat "$DIR/leader-rules-rev" 2>/dev/null)
        if [ -n "$rev" ] && git -C "$WT" cat-file -e "$rev^{commit}" 2>/dev/null; then
          hint=" Luật đã đổi từ lúc phiên này nạp (commit ${rev:0:9}): chạy git diff $rev HEAD -- CLAUDE.md .claude/skills/workflow-stable/ và áp dụng đúng phần thay đổi, không đọc lại cả file."
        else
          hint=" Luật có thể đã đổi từ lúc phiên này nạp: đọc lại .claude/skills/workflow-stable/SKILL.md và ref/leader.md (chỉ hai file này)."
        fi
      fi
      RULES_HINT=$hint
      TICK_WOKE=$(date +%s)   # the park that follows is not news for the owner
      if leader_continue "$(leader_prompt "Runner vừa khởi động lại.$hint Chạy scripts/workflow-stable/leader-tick.sh $TARGET --show, xử lý từng dòng, rồi --ack và kết thúc bằng COOK_RESULT: stopped.")"; then
        log "runner khởi động lại: tiếp tục phiên leader OpenCode${refresh:+ (kèm thay đổi luật)}"
        return 0
      fi
      RULES_HINT="" SESSION="" SHORT=""
    elif [ -n "$prev" ]; then
      if [ "$(cat "$DIR/leader-rules" 2>/dev/null)" != "$(rules_hash)" ] || [ -z "$(rules_hash)" ]; then
        refresh=1; rev=$(cat "$DIR/leader-rules-rev" 2>/dev/null)
        if [ -n "$rev" ] && git -C "$WT" cat-file -e "$rev^{commit}" 2>/dev/null; then
          hint=" Luật đã đổi từ lúc phiên này nạp (commit ${rev:0:9}): chạy git diff $rev HEAD -- CLAUDE.md .claude/skills/workflow-stable/ và áp dụng đúng phần thay đổi, không đọc lại cả file."
        else
          hint=" Luật có thể đã đổi từ lúc phiên này nạp: đọc lại .claude/skills/workflow-stable/SKILL.md và ref/leader.md (chỉ hai file này)."
        fi
      fi
      SESSION=$prev SHORT=""
      TICK_WOKE=$(date +%s)   # the park that follows is not news for the owner
      if leader_continue "$(leader_prompt "Runner vừa khởi động lại.$hint Chạy scripts/workflow-stable/leader-tick.sh $TARGET --show, xử lý từng dòng, rồi --ack và kết thúc bằng COOK_RESULT: stopped.")"; then
        [ -n "$refresh" ] && rules_mark
        log "runner khởi động lại: tiếp tục phiên leader $prev${refresh:+ (kèm thay đổi luật)}"
        return 0
      fi
      SESSION="" SHORT=""
    fi
  fi
  start_session
}
if lock_adopt; then
  # the next wake of an adopted leader carries the rules hint start_leader would have given
  if is_leader && [ "$(cat "$DIR/leader-rules" 2>/dev/null)" != "$(rules_hash)" ]; then
    RULES_HINT=" Luật có thể đã đổi: đọc lại .claude/skills/workflow-stable/SKILL.md và ref/leader.md (chỉ phần thay đổi nếu biết commit đã nạp)."
  fi
  notify "Tiếp tục $FLOW $TARGET trên phiên đang mở $SHORT (không mở phiên mới)"
else
  start_leader || exit 1
  notify "Bắt đầu $FLOW $TARGET (phiên $SHORT)"
fi

# A red task gate whose lane runner is dead asks one thing of the leader: reopen the lane (cook2-lanes.sh spawn), which resumes from
# its sprint report and runs the gate again. When EVERY unacknowledged event is such a RED, do it here, with no leader wake (every
# wake re-reads the whole context; S15, 11/12/2026: three of the six useful wakes ended in exactly this spawn). Anything else
# (another event, no free slot, a task already respawned COOK2_RED_RESPAWN_MAX (2) times in the last 6 hours, a spawn that fails)
# returns 1 and the leader is woken as before. The RED line stays unacknowledged on purpose: a lane that dies red again is
# tried again up to the cap and then reaches the leader; COOK2_RED_AUTO_RESPAWN=off restores waking for every RED.
auto_respawn_red() { # -> 0: every pending event was a RED and its lane was reopened
  local ev="$MAIN/.cook2/boards/$TARGET.events.md" ack="$MAIN/.cook2/boards/$TARGET.events.acked" line t f n free _
  local -a reds=() reruns=(); local other=""
  [ "${COOK2_RED_AUTO_RESPAWN:-on}" = off ] && return 1
  [ -s "$ev" ] || return 1
  mkdir -p "$DIR/red-respawn" || return 1
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    grep -qxF -- "$line" "$ack" 2>/dev/null && continue
    case "$line" in
      RED\ S*) t=${line#RED }; cook2_is_task "$t" || return 1; reds+=("$t") ;;
      RERUN\ S*) t=${line#RERUN }; t=${t%%:*}; cook2_is_task "$t" || return 1; reruns+=("$t") ;;   # its fix task is done
      *) other=1 ;;
    esac
  done < "$ev"
  # other events need the leader; RERUN lines are still run here first (the leader may --ack them and forget the rerun)
  if [ -n "$other" ]; then
    for t in ${reruns[@]+"${reruns[@]}"}; do
      bash "$SRC/scripts/workflow-stable/fix-task.sh" rerun "$t" "$MERGE_MODE" >>"$DIR/red-respawn/spawn.log" 2>&1 \
        && log "RERUN $t: task sửa lỗi đã xong, runner mở lại luồng để chạy lại cổng"
    done
    return 1
  fi
  [ $(( ${#reds[@]} + ${#reruns[@]} )) -gt 0 ] || return 1
  mkdir -p "$DIR/red-respawn" || return 1
  local -a only=()   # a task in RERUN is reopened by that line: never a second spawn for its RED
  for t in ${reds[@]+"${reds[@]}"}; do case " ${reruns[*]+${reruns[*]}} " in *" $t "*) ;; *) only+=("$t") ;; esac; done
  reds=(${only[@]+"${only[@]}"})
  read -r _ _ free <<<"$("$SRC/scripts/cook2-lanes.sh" slots 2>/dev/null)"
  [ "${free:-0}" -ge $(( ${#reds[@]} + ${#reruns[@]} )) ] || return 1
  for t in ${reruns[@]+"${reruns[@]}"}; do
    if bash "$SRC/scripts/workflow-stable/fix-task.sh" rerun "$t" "$MERGE_MODE" >>"$DIR/red-respawn/spawn.log" 2>&1; then
      log "RERUN $t: task sửa lỗi đã xong, runner mở lại luồng để chạy lại cổng, không đánh thức leader"
    else
      log "RERUN $t: mở lại luồng không được (xem $DIR/red-respawn/spawn.log); đánh thức leader"; return 1
    fi
  done
  for t in ${reds[@]+"${reds[@]}"}; do
    f="$DIR/red-respawn/$t"
    find "$f" -maxdepth 0 -mmin +360 -exec rm -f {} + 2>/dev/null   # an old count no longer holds back a new failure
    n=$(cat "$f" 2>/dev/null); [ "${n:-0}" -lt "${COOK2_RED_RESPAWN_MAX:-2}" ] || return 1
  done
  for t in ${reds[@]+"${reds[@]}"}; do
    f="$DIR/red-respawn/$t"; n=$(cat "$f" 2>/dev/null); echo $(( ${n:-0} + 1 )) > "$f"
    if "$SRC/scripts/cook2-lanes.sh" spawn "$t" "$TARGET" "$MERGE_MODE" >>"$DIR/red-respawn/spawn.log" 2>&1; then
      log "RED $t: luồng phụ đã chết, runner mở lại luồng (lần $(( ${n:-0} + 1 ))), không đánh thức leader"
    else
      log "RED $t: mở lại luồng không được (xem $DIR/red-respawn/spawn.log); đánh thức leader"; return 1
    fi
  done
  return 0
}

IDLE_CHECK=0 FIN_CHECK=0 FIN="" TICK_CHECK=0 TICK_REWAKES=0 TICK_LASTDIG="" TICK_WOKE=${TICK_WOKE:-0} REAP_CHECK=$(date +%s)
while :; do
  sleep "$POLL"
  if wt_orphaned; then ORPHAN=1; log "worktree $WT đã bị xóa hoặc tạo lại: runner này mồ côi, thoát mà không đụng luồng mới"; exit 0; fi
  # A bootstrap/planning turn may have registered a controller manifest. Transfer
  # ownership only after its session and legacy helpers are idle; ordinary wfcoc
  # without an active scoped registration follows the original path unchanged.
  if [ "$(session_field "$SHORT" status)" != busy ] && ! helper_running; then
    jev_runner_probe; _jrc=$?
    case "$_jrc" in
      10)
        if cook2_is_task "$TARGET"; then
          case "$SHORT" in oc-*)
            python3 "$SRC/scripts/wfcoc/jev-runner.py" --root "$WT" --target "$TARGET" \
              --attach-oc "$WT/$DIR/oc/$SHORT.jsonl" >> "$DIR/runner.log" 2>&1 || true ;;
          esac
        fi
        close_session "Jev controller takeover"; SHORT="" SESSION=""; jev_runner_loop; start_leader || exit 1; continue ;;
      0) ;;
      *) JEV_OWNED=1; jev_runner_loop; start_leader || exit 1; continue ;;
    esac
  fi
  # Every ~5 minutes: one session per worktree (an old entry revived by a chat, a session left by a failed start).
  if [ -n "$SHORT" ] && [ $(( $(date +%s) - REAP_CHECK )) -ge 300 ]; then
    REAP_CHECK=$(date +%s)
    case "$SHORT" in oc-*) ;; *) reap_sessions "$SHORT" || true ;; esac
  fi
  # Every ~10 minutes: close lanes whose runner died, stop Compose stacks of this repo's cook2 worktrees that nothing uses.
  if [ $(( $(date +%s) - IDLE_CHECK )) -ge 600 ]; then
    IDLE_CHECK=$(date +%s)
    "$SRC/scripts/cook2-lanes.sh" idle-stop 2>/dev/null | while read -r l; do log "$l"; done
    "$SRC/scripts/cook2-lanes.sh" reap 2>/dev/null | while read -r l; do log "$l"; done
  fi
  # Idle LEADER without a COOK_RESULT (it answered the owner's chat and ended its turn without parking): nothing else would ever run
  # leader-tick for it, so after COOK2_LEADER_IDLE_POLLS consecutive idle polls treat it as parked (S16 of workshopman-crm, 25/11/2026:
  # idle 1 hour with a free slot and a ready task). A session that is busy again resets the count.
  if [ -z "$parked" ] && [ -z "${COOK2_LANE_OF:-}" ] && cook2_is_sprint "$TARGET" && [ -n "$SHORT" ]; then
    if [ "$(session_field "$SHORT" status)" = "idle" ]; then LEADER_IDLE_POLLS=$(( ${LEADER_IDLE_POLLS:-0} + 1 )); else LEADER_IDLE_POLLS=0; fi
    if [ "$LEADER_IDLE_POLLS" -ge "${COOK2_LEADER_IDLE_POLLS:-3}" ]; then
      log "leader $SHORT idle ${LEADER_IDLE_POLLS} lần poll không có COOK_RESULT: coi như đã đỗ, chạy leader-tick"
      # same signature the parked branch compares: an old COOK_RESULT still in the log tail must not read as a new result
      dump_output > "$DIR/last-$SHORT.txt" 2>/dev/null
      LEADER_IDLE_POLLS=0; parked=$(grep -v '^[[:space:]]*$' "$DIR/last-$SHORT.txt" | tail -n 3 | cksum); parked_at=$(date +%s)
    fi
  fi
  # Parked LEADER: every ~3 minutes the mechanical pass (leader-tick.sh: board, lane results, done rows, free slots with
  # candidates, a finished sprint). Exit 10 = something only the leader can judge: open ONE fresh session with a hint.
  # Never while another session of the worktree works (the owner may be chatting); after 2 wakes on the same unacknowledged
  # events, stop waking and tell the owner.
  # $DIR/hold (sprint-gate-run.sh while ANOTHER sprint's gate runs): the leader stays up but is not woken and opens no lane.
  # The file holds the gate's pid: a gate that died without its trap (KILL, reboot) does not hold the leader forever.
  if [ -e "$DIR/hold" ] && ! kill -0 "$(cat "$DIR/hold" 2>/dev/null)" 2>/dev/null; then rm -f "$DIR/hold"; log "bỏ hold: cổng sprint giữ leader đã không còn chạy"; fi
  if [ -n "$parked" ] && cook2_is_sprint "$TARGET" && [ ! -e "$DIR/hold" ] && [ $(( $(date +%s) - TICK_CHECK )) -ge 180 ]; then
    TICK_CHECK=$(date +%s)
    cook2_timeout 600 "$SRC/scripts/workflow-stable/leader-tick.sh" "$TARGET" --record >/dev/null 2>&1; _trc=$?
    _tdig=$(cksum < "$MAIN/.cook2/boards/$TARGET.events.md" 2>/dev/null)
    [ "$_tdig" != "$TICK_LASTDIG" ] && { TICK_LASTDIG=$_tdig; TICK_REWAKES=0; }
    if [ "$_trc" -eq 10 ] && [ "$TICK_REWAKES" -ge 2 ]; then
      [ "$TICK_REWAKES" -eq 2 ] && { notify "Leader $TARGET đã được đánh thức 2 lần mà chưa xác nhận (--ack) sự kiện; dừng đánh thức tự động. Xem: scripts/workflow-stable/leader-tick.sh $TARGET --show"; TICK_REWAKES=3; }
    elif [ "$_trc" -eq 10 ] && [ "$(session_field "$SHORT" status)" != busy ] && ! other_busy && auto_respawn_red; then
      continue   # only RED events of dead lanes: reopened above, the leader stays parked
    elif [ "$_trc" -eq 10 ] && [ "$(session_field "$SHORT" status)" != busy ] && ! other_busy; then
      log "leader-tick: có việc cần phán đoán ($(tr '\n' ';' < "$MAIN/.cook2/boards/$TARGET.events.md" 2>/dev/null | cut -c1-200)); mở phiên leader"
      TICK_REWAKES=$((TICK_REWAKES + 1)); TICK_WOKE=$(date +%s); budget_count=0   # a park in between: no longer "in a row"
      unpark; rm -f "$HANDOFF"; handled="" hoff_wait=0
      wake_leader "Phiên mở vì leader-tick có việc cần phán đoán: chạy scripts/workflow-stable/leader-tick.sh $TARGET --show, xử lý từng dòng (RESULT/DONE/RED/LANE/SLOT/GATE, và với /workflow-stable: PREP/PLAN/OPEN), rồi scripts/workflow-stable/leader-tick.sh $TARGET --ack và kết thúc bằng COOK_RESULT: stopped. Không chạy scripts/cook2-lanes.sh wait, không lặp vòng chờ." \
        || leader_hold "Không mở được phiên leader $TARGET."
      continue
    fi
  fi
  # Finished meanwhile (every ~5 minutes: it fetches origin): never reopen it.
  if [ $(( $(date +%s) - FIN_CHECK )) -ge 300 ]; then
    FIN_CHECK=$(date +%s)
    if bash "$SRC/scripts/workflow-stable/finished.sh" "$FIN_KIND" "$TARGET" 2>/dev/null; then FIN=1; else FIN=""; fi
  fi
  if [ -n "$FIN" ] && [ "$(session_field "$SHORT" status)" != busy ]; then
    is_leader && leader_native_forget   # the sprint is done: release its native session so oc_sweep can delete it
    if [ -n "${COOK2_LANE_OF:-}" ]; then notify "Luồng phụ $TARGET xong (cổng task xanh hoặc dòng done); đóng để nhả chỗ."; close_lane done; exit 0; fi
    notify "$FLOW $TARGET đã xong ($FIN_KIND: dòng done trên origin / cổng xanh); runner thoát, không mở lại."; exit 0
  fi
  # Never time out the park under a session the owner is using.
  [ -n "$parked" ] && other_busy && parked_at=$(date +%s)
  # a parked leader of an unfinished sprint costs nothing (no session runs) and must stay: no park timeout, no deadline
  if is_leader && [ -n "$parked" ]; then parked_at=$(date +%s); DEADLINE=$(( $(date +%s) + MAX_HOURS * 3600 )); fi
  if [ -n "$parked" ] && { [ "$(date +%s)" -ge "$DEADLINE" ] || [ $(( $(date +%s) - parked_at )) -ge $(( PARK_HOURS * 3600 )) ]; }; then
    notify "$FLOW $TARGET không có chat sau ${PARK_HOURS} giờ; runner thoát. Chạy lại make workflow-stable-bg T=$TARGET khi cần."; exit 0
  fi
  if [ -z "$parked" ] && [ "$(date +%s)" -ge "$DEADLINE" ]; then
    is_leader && { notify "Leader $TARGET đã chạy quá ${MAX_HOURS} giờ: không dừng (sprint chưa xong), gia hạn."; DEADLINE=$(( $(date +%s) + MAX_HOURS * 3600 )); }
    is_leader || { notify "Dừng: quá ${MAX_HOURS} giờ"; exit 1; }
  fi
  # held leader: no session to read (leader-tick above wakes it)
  [ -n "$parked" ] && [ -z "$SHORT" ] && continue

  status=$(session_field "$SHORT" status); state=$(session_field "$SHORT" state)
  # The identity of a new session is recorded before any HANDOFF/budget path can rotate it away: a retained leader must exist
  # before the first stop is processed, or a very short first turn would be renewed instead of continued.
  if [ -z "$SESSION" ]; then SESSION=$(session_field "$SHORT" sessionId); remember_leader_session "${RESUMED_FROM:-}"; fi
  case "$SHORT" in oc-*)
    [ "$status" = idle ] && leader_native_account "$SHORT"   # cumulative calls/context of the retained leader session
    if is_leader; then _calls=$(leader_native_calls); else _calls=$(oc_calls "$SHORT"); fi
    printf '%s/%s\n' "$_calls" "$OC_MAX_CALLS" > "$DIR/oc-calls"
    # OpenCode ended the session at its call limit without handing off: a new session in place (same lane, same step), not a
    # result, even if it printed COOK_RESULT: stopped. Not when it finished (COOK_RESULT: done) or waits for the owner
    # (needs_owner/blocked in state.json or in the lane's claim).
    if [ "$status" = idle ] && [ ! -f "$HANDOFF" ] && [ -z "$parked" ] && [ "$_calls" -ge "$OC_SPENT_CALLS" ]; then
      dump_output > "$DIR/last-$SHORT.txt"
      if oc_budget_rotates "$(cook_result "$DIR/last-$SHORT.txt")" "$(state_field step)" "$(cat "$MAIN/.cook2/claims/$TARGET/status" 2>/dev/null)"; then
        log "phiên $SHORT hết ngân sách ($_calls/$OC_MAX_CALLS lượt gọi model) mà chưa bàn giao: mở phiên mới tại chỗ"
        printf '[budget] hết ngân sách %s lượt gọi model OpenCode\n' "$_calls" > "$HANDOFF"
      fi
    fi ;;
  esac
  # The session said its phase is over: new phase, new session.
  if [ -f "$HANDOFF" ]; then
    if [ "$status" = busy ] && [ "$hoff_wait" -lt 10 ]; then hoff_wait=$((hoff_wait + 1)); continue; fi
    # Out of calls (handoff.sh --budget, or detected above): its own guard, see rotate. oc_close stops the session's whole process
    # group anyway, so a helper it left in the background dies with it: the prompt asks it to hand off with none running.
    case "$(head -1 "$HANDOFF")" in "[budget]"*) BUDGET_ROTATION=1 ;; esac
    rotate "$(cat "$HANDOFF")"; continue
  fi
  notify_owner
  if [ -z "$state$status" ]; then
    # Unknown is not "stopped": a CLI/JSON hiccup must never trigger a restart while the session still runs.
    empty=$((empty + 1))
    [ "$empty" -eq 10 ] && notify "Không đọc được trạng thái phiên $SHORT 10 phút liền; kiểm tra: claude agents"
    [ "$empty" -ge 30 ] && { leader_hold "Mất dấu phiên $SHORT 30 phút." && continue; notify "Mất dấu phiên $SHORT 30 phút; runner thoát, không tự tiếp tục."; exit 1; }
    continue
  fi
  empty=0
  if [ "$status" = busy ]; then
    if [ -n "$parked" ]; then log "phiên $SHORT chạy lại sau khi dừng"; unpark; STARTED=$(date +%s); fi
    # A long productive stretch resets the "consecutive" failure counters.
    [ $(( $(date +%s) - STARTED )) -gt 1800 ] && { fails=0; net_fails=0; }
    continue
  fi

  out="$DIR/last-$SHORT.txt"
  dump_output > "$out"
  tail_sig=$(grep -v '^[[:space:]]*$' "$out" | tail -n 3 | cksum)
  # A resumed leader whose transcript still ends with the reply it parked on has not answered yet: wait for the new reply
  # (at most 10 minutes; after that it is judged like any other idle session).
  if [ -n "$RESUME_SIG" ]; then
    # also while the copy has no transcript yet: `claude logs` output never matches RESUME_SIG and may replay the old reply
    if { [ "$tail_sig" = "$RESUME_SIG" ] || [ -z "$SESSION" ] || [ ! -f "$PROJDIR/$SESSION.jsonl" ]; } \
      && [ $(( $(date +%s) - STARTED )) -lt 600 ]; then continue; fi
    RESUME_SIG=""
  fi
  if [ -n "$parked" ]; then
    # A quick run between two polls: handle it only if it ended with a new message.
    [ "$parked" = "$tail_sig" ] && continue
    unpark
  fi

  case "$(cook_result "$out")" in
    done)
      notify "$FLOW $TARGET xong. Xem $DIR/runner.log"; close_lane done; exit 0 ;;
    stopped)
      # A lane does not park: its result is in its claim and the leader reports it, so it frees its slot, stack and
      # worktree now (owner commands for its PRs go to the leader cook2-<sprint>).
      if [ -n "${COOK2_LANE_OF:-}" ]; then
        notify "Luồng phụ $TARGET dừng ($(cat "$MAIN/.cook2/claims/$TARGET/status" 2>/dev/null || echo '?')), đã đóng để nhả chỗ. Leader $COOK2_LANE_OF báo PR của nó; chạy tiếp: make workflow-stable-bg T=$TARGET."
        close_lane stopped; exit 0
      fi
      # A leader that parks again right after a leader-tick wake: no "needs you" ping, unless a lane asks something (RESULT).
      { [ $(( $(date +%s) - TICK_WOKE )) -lt 1800 ] && ! grep -q '^RESULT' "$MAIN/.cook2/boards/$TARGET.events.md" 2>/dev/null; } \
        || notify "$FLOW $TARGET dừng, cần bạn. Xem OWNER-REPORT.md và $DIR/runner.log."
      TICK_WOKE=0
      parked=$tail_sig parked_at=$(date +%s); stack_stop; continue ;;
  esac
  # A lane that recorded its result in its claim but ended without COOK_RESULT is finished all the same (unless it only hit a
  # limit or a network error: then it waits below).
  if [ -n "${COOK2_LANE_OF:-}" ] && [ -z "$(limit_wait "$out")" ] && ! is_net_error "$out"; then
    case "$(cat "$MAIN/.cook2/claims/$TARGET/status" 2>/dev/null)" in
      done) notify "Luồng phụ $TARGET xong (kết quả trong claim, thiếu dòng COOK_RESULT); đóng để nhả chỗ."; close_lane done; exit 0 ;;
      planned) notify "Luồng phụ $TARGET đã lập kế hoạch xong (chế độ chuẩn bị, thiếu dòng COOK_RESULT); đóng để nhả chỗ."; close_lane stopped; exit 0 ;;
      stopped|needs_owner|needs_fix|blocked) notify "Luồng phụ $TARGET dừng (kết quả trong claim, thiếu dòng COOK_RESULT); đóng để nhả chỗ."; close_lane stopped; exit 0 ;;
    esac
  fi

  if grep -qE 'Login expired|Please run /login' "$out"; then
    notify "cook2 $TARGET cần bạn: Claude hết đăng nhập, chạy /login rồi nhắn tiếp tục vào cook2-$TARGET"
    parked=$tail_sig parked_at=$(date +%s); continue
  fi

  # The wfcoc leader tries Claude after the primary OpenCode provider and the final OpenCode route after Claude.
  wait=$(limit_wait "$out")
  if [ "${WFC_FLOW:-}" = 1 ] && [ "$ORCH" = claude ] \
    && { [ -z "$SESSION" ] || ! claude_quota_seen "$PROJDIR/$SESSION.jsonl" "$STARTED"; }; then wait=""; fi
  if [ "${WFC_FLOW:-}" = 1 ] && [ "$ORCH" = opencode ] && case "$SHORT" in oc-*) oc_quota_hit "$SHORT" ;; *) false ;; esac; then
    qprov=$(cut -d' ' -f1 "$DIR/oc/$SHORT.quota"); qprov=${qprov:-$(oc_orch_provider)}
    quntil=$(cat "$(oc_hold_dir)/$qprov" 2>/dev/null); [[ "$quntil" =~ ^[0-9]+$ ]] || quntil=$(( $(date +%s) + 18000 ))
    fails=0 net_fails=0 same_count=0
    if [ -s "$LEADER_CLAUDE_QUOTA_FILE" ] && [ "$qprov" != "$(oc_orch_provider)" ]; then
      rotate "hết quota $qprov, xét route leader tiếp theo" keep; continue
    else
      orch_quota_switch "$qprov" "$quntil"
      rotate "hết quota OpenCode, leader chuyển Claude" keep; continue
    fi
  fi
  if [ "$ORCH" = claude ] && [ "${WFC_FLOW:-}" = 1 ] && [ -s "$LEADER_CLAUDE_FILE" ] \
    && [ -n "$SESSION" ] && claude_quota_seen "$PROJDIR/$SESSION.jsonl" "$STARTED"; then
    wait=${wait:--1}
    [ "$wait" -lt 0 ] && wait=$FALLBACK_WAIT
    if orch_quota_final "$(( $(date +%s) + wait + BUFFER ))"; then
      fails=0 net_fails=0 same_count=0
      notify "Leader $TARGET hết quota Claude, xét các route OpenCode còn lại theo policy."
      rotate "hết quota Claude, xét route leader tiếp theo" keep; continue
    fi
  fi
  if [ -n "$wait" ] && [ "$ORCH" != opencode ] && ! { [ "${WFC_FLOW:-}" = 1 ] && [ -s "$LEADER_CLAUDE_FILE" ]; } && [ "${COOK2_LIMIT_FALLBACK:-$(cat "$MAIN/.cook2/limit-fallback" 2>/dev/null || echo off)}" = on ] && oc_check; then
    # Claude is out of tokens: do not sleep until the reset, run the WHOLE flow on OpenCode until then (oc-backend.sh).
    [ "$wait" -lt 0 ] && wait=$FALLBACK_WAIT
    printf '%s %s\n' "$(( $(date +%s) + wait + BUFFER ))" "$IMPL" > "$FALLBACK_FILE"
    printf '%s\n' opencode > "$ORCH_FILE"; printf '%s\n' opencode > "$IMPL_FILE"
    ORCH=opencode; IMPL=opencode
    resume_at=$(python3 -c 'import sys,datetime as d; print((d.datetime.now()+d.timedelta(seconds=int(sys.argv[1]))).strftime("%H:%M %d/%m"))' "$((wait + BUFFER))")
    notify "Hết limit Claude: $TARGET chạy full OpenCode (DeepSeek Flash/GLM 5.3) tới khi limit reset lúc $resume_at, rồi quay lại Claude."
    fails=0 net_fails=0
    rotate "hết limit Claude, chuyển full OpenCode" keep; continue
  fi
  if [ -n "$wait" ]; then
    [ "$wait" -lt 0 ] && wait=$FALLBACK_WAIT
    resume_at=$(python3 -c 'import sys,datetime as d; print((d.datetime.now()+d.timedelta(seconds=int(sys.argv[1]))).strftime("%H:%M %d/%m"))' "$((wait + BUFFER))")
    notify "Hết quota model. Tự chạy lại lúc $resume_at"
    close_session "limit"; SHORT="" SESSION=""
    stack_stop
    sleep $((wait + BUFFER))
    fails=0 net_fails=0
    rotate "hết limit" keep; continue
  fi

  if is_net_error "$out"; then
    net_fails=$((net_fails + 1))
    if [ "$net_fails" -gt "$MAX_NET" ]; then leader_hold "Lỗi mạng/API $MAX_NET lần liên tiếp." && continue; notify "Dừng: lỗi mạng/API $MAX_NET lần liên tiếp"; exit 1; fi
    backoff=(60 120 240 480 900); wait=${backoff[$(( net_fails <= 5 ? net_fails - 1 : 4 ))]}
    log "lỗi mạng/API (lần $net_fails), chờ ${wait}s rồi chờ có mạng"
    [ "$net_fails" -eq 1 ] && notify "Lỗi mạng/API, sẽ tự tiếp tục khi có mạng"
    sleep "$wait"
    wait_for_network || { leader_hold "Chờ mạng quá lâu." && continue; notify "Dừng: quá ${MAX_HOURS} giờ khi chờ mạng"; exit 1; }
    rotate "lỗi mạng" keep; continue
  fi

  if leader_turn_parks "$state"; then
    log "leader $SHORT hết lượt ($state) không có COOK_RESULT: coi như đã đỗ, leader-tick sẽ tiếp tục đúng phiên này"
    LEADER_IDLE_POLLS=0; parked=$tail_sig parked_at=$(date +%s); continue
  fi
  case "$state" in
    done|stopped|failed)
      fails=$((fails + 1))
      if [ "$fails" -ge "$MAX_FAILS" ]; then leader_hold "cook2 $TARGET cần bạn: phiên kết thúc bất thường $fails lần liên tiếp." && continue; notify "cook2 $TARGET cần bạn: phiên kết thúc bất thường $fails lần liên tiếp"; exit 1; fi
      log "phiên kết thúc không rõ lý do (lần $fails), mở phiên mới sau 5 phút"
      sleep 300
      rotate "phiên kết thúc bất thường"; continue ;;
  esac

  # Alive and idle with no marker. Waiting for the owner: park (stack off). Otherwise it may be stalled.
  case "$(state_field step)" in
    needs_owner|blocked)
      parked=$tail_sig parked_at=$(date +%s); stack_stop; continue ;;
  esac
  [ $(( $(date +%s) - STARTED )) -lt $(( IDLE_MIN * 60 )) ] && continue
  helper_running && continue
  recent_activity && continue
  notify "cook2 $TARGET: phiên đứng yên ${IDLE_MIN} phút ở $(state_field phase) $(state_field step); tự mở phiên mới"
  rotate "phiên đứng yên"
done
