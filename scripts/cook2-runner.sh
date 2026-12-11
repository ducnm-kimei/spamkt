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
[[ "$TARGET" =~ ^S[0-9]+(-[0-9]+)?$ ]] || { echo "cook2-runner: target must look like S2 or S2-03" >&2; exit 2; }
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
# waits for its task gate (queued behind the heavy lock) holds no slot. Serialized by flock (Linux) until this runner has its lock.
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
WT="$(dirname "$MAIN")/$(basename "$MAIN")-cook2-$LOWER"
PROJECT="$(basename "$MAIN" | tr '[:upper:]' '[:lower:]')-cook2-$LOWER"
if [ ! -d "$WT" ]; then
  git -C "$MAIN" fetch -q origin || { echo "cook2-runner: git fetch failed" >&2; exit 1; }
  git -C "$MAIN" worktree add -q --detach "$WT" origin/dev || { echo "cook2-runner: cannot create $WT" >&2; exit 1; }
  echo "control worktree: $WT"
  # A lane closed by cook2-lane-close.sh left its state in the main checkout: continue from it.
  if [ -d "$MAIN/.cook2/lanes/$TARGET-state" ]; then
    mkdir -p "$WT/.cook2" && cp -a "$MAIN/.cook2/lanes/$TARGET-state" "$WT/.cook2/$TARGET" && rm -rf "$WT/.cook2/$TARGET/runner"
    echo "lane state restored from $MAIN/.cook2/lanes/$TARGET-state"
  fi
fi
# Copy the workflow-stable skill and scripts when origin/dev does not have them yet (never overwrite). The copies stay
# untracked and are excluded, so a phase commit never picks them up.
for f in .claude/skills/workflow-stable scripts/workflow-stable scripts/cook2-runner.sh scripts/cook2-progress.sh \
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
  num=$(printf '%s' "$TARGET" | sed -E 's/^S([0-9]+)(-([0-9]+))?$/\1 \3/')
  read -r sp tk <<< "$num"
  off=$(( (10#$sp * 100 + 10#${tk:-0}) % 2000 * 10 ))   # S2 → 2000, S2-03 → 2030
  base=$((40000 + off))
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
DIR=".cook2/$TARGET/runner"
mkdir -p "$DIR"
# A lane: the marker tells cook2-lanes.sh reap / sprint-board.sh --heal that this worktree belongs to a lane of that sprint
# (a single-task run of the owner has none and is never reaped). A restarted runner takes the lane over again.
if [ -n "${COOK2_LANE_OF:-}" ]; then printf '%s\n' "$COOK2_LANE_OF" > ".cook2/$TARGET/lane-of"; fi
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
  COOK_NTFY_TITLE="cook2 $TARGET" scripts/cook-notify.sh "$1"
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
  # an abnormal end, it opened a fresh leader session instead of parking).
  grep -v '^[[:space:]]*$' "$1" | tail -n 15 \
    | sed -nE -e 's/^[^[:alnum:]]*COOK_RESULT: (done|stopped)[`*_.[:space:]]*$/\1/p' \
        -e 's/^[[:space:]]*(⏺[[:space:]]*)?(\*\*|__)?COOK_RESULT: (done|stopped)(\*\*|__)? (—|–|-) [^`]*$/\3/p' \
        -e 's/^[[:space:]]*(⏺[[:space:]]*)?(\*\*|__)?COOK_RESULT: (done|stopped)(\*\*|__)? \([^`()]*\)[.[:space:]]*$/\3/p' | tail -1
}

oc_budget_rotates() { # $1 cook_result, $2 state step, $3 claim status -> 0: a spent OpenCode session is rotated in place
  [ "$1" = done ] && return 1
  case "$2" in needs_owner|blocked) return 1 ;; esac
  case "$3" in needs_owner|blocked|done|stopped|planned) return 1 ;; esac   # stopped/planned: a lane's own end (waits for a dependency, PREP plan done)
  return 0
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
  # The previous session handed off with a summary (OpenCode call budget, or any handoff that wrote one): read it first.
  if [ -n "$NOTES_HINT" ] && [ -s ".cook2/$TARGET/handoff-notes.md" ]; then
    prompt="$prompt Phiên trước bàn giao ($NOTES_HINT): đọc .cook2/$TARGET/handoff-notes.md TRƯỚC TIÊN và làm tiếp đúng bước kế ghi ở đó; chỉ đọc thêm phần skill/ref và file cần cho bước đó, không đọc lại những gì bản tóm tắt đã nêu."
  fi
  NOTES_HINT=""
  prompt="$prompt$FILL_HINT$(prep_hint)${WAKE_HINT:+ $WAKE_HINT}"; WAKE_HINT=""
  orch_refresh
  if [ "$ORCH" = opencode ]; then
    oc_start "$(cat "$SRC/scripts/workflow-stable/opencode-orchestrator.md") ${prompt#"$FLOW "}$(oc_budget_note)" || { log "không khởi động được phiên OpenCode"; return 1; }
    printf '0/%s\n' "$OC_MAX_CALLS" > "$DIR/oc-calls"
    log "phiên OpenCode $SHORT: $prompt"; STARTED=$(date +%s); return 0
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
# Hash of the rules a leader session loaded (SKILL.md + CLAUDE.md): a restart that pulled new rules from origin/dev must open a fresh
# session, because the short resume prompt tells the leader not to read them again.
# python3 hashlib, not sha1sum (absent on macOS); prints nothing if it cannot hash, and callers treat that as "rules unknown".
rules_hash() { cat "$WT/.claude/skills/workflow-stable/SKILL.md" "$WT/CLAUDE.md" 2>/dev/null | python3 -c 'import hashlib,sys; print(hashlib.sha1(sys.stdin.buffer.read()).hexdigest())' 2>/dev/null; }
remember_leader_session() { # $1 = session id this one was resumed from (optional)
  is_leader && [ -n "${SESSION:-}" ] || return 0
  case "${SHORT:-}" in ""|oc-*) return 0 ;; esac
  mkdir -p "$DIR" || return 0
  # A resumed session carries the rules of the conversation it continues: keep the hash taken when they were loaded (a hash taken
  # now would hide rules that a refresh from origin/dev brought in since). Same for the same session id seen again.
  local saved; saved=$(cat "$DIR/leader-session" 2>/dev/null)
  if [ -s "$DIR/leader-rules" ] && [ -n "$saved" ] && { [ "$saved" = "$SESSION" ] || [ "$saved" = "${1:-}" ]; }; then
    printf '%s\n' "$SESSION" > "$DIR/leader-session"; return 0
  fi
  printf '%s\n' "$SESSION" > "$DIR/leader-session"; rules_hash > "$DIR/leader-rules"
  return 0
}
launch_claude() { # $1 prompt, $2 session uuid to resume (optional) -> sets SHORT, SESSION, STARTED
  local out
  out=$(claude --bg ${2:+--resume "$2"} --model "$COOK_MODEL" --remote-control "cook2-$TARGET" --permission-mode "$MODE" "$1" </dev/null 2>&1)
  SHORT=$(printf '%s' "$out" | strip_ansi | grep -oE 'claude stop [a-z0-9]+' | awk '{print $3}' | head -1)
  if [ -z "$SHORT" ]; then log "không khởi động được phiên: $(printf '%s' "$out" | strip_ansi | tail -3)"; SESSION=""; return 1; fi
  SESSION=$(session_field "$SHORT" sessionId)
  STARTED=$(date +%s)
  # kept for the main loop: when the id is read later, the resumed conversation must keep the rules hash it was loaded with
  RESUMED_FROM=${2:-}
  remember_leader_session "$RESUMED_FROM"
}

# One LEADER session for the whole sprint (owner decision 10/12/2026). A woken leader continues its own conversation
# (claude --bg --resume) instead of opening a fresh session that re-reads CLAUDE.md and SKILL.md (about 40k tokens written to
# the cache at twice the input price): the old conversation is read back from the prompt cache at a tenth of the price. A resume
# only pays off while that cache is warm (one hour) and the conversation is small, so the runner starts fresh instead when the
# session has been quiet for COOK2_LEADER_RESUME_MIN minutes (55) or its context passed COOK2_LEADER_MAX_CTX tokens (150k);
# the leader's state lives in files (events, board, task table, OWNER-REPORT), so a fresh session loses nothing.
# COOK2_LEADER_RESUME=off restores a fresh session per wake. Lanes keep one session per phase (SKILL.md §5): measured on S10/S11,
# carrying a lane's earlier phases costs more than a new session.
RESUME_SIG=""
leader_resume_check() { # -> 0 if the current leader session may be resumed; prints why not on stdout otherwise
  [ "${COOK2_LEADER_RESUME:-on}" = off ] && { echo "COOK2_LEADER_RESUME=off"; return 1; }
  cook2_is_sprint "$TARGET" && [ -z "${COOK2_LANE_OF:-}" ] || { echo "không phải leader"; return 1; }
  [ "$ORCH" = claude ] || { echo "orchestrator $ORCH"; return 1; }
  case "$SHORT" in ""|oc-*) echo "không có phiên Claude"; return 1 ;; esac
  [ -n "$SESSION" ] || { echo "không có id phiên"; return 1; }
  python3 "$SRC/scripts/workflow-stable/resume-check.py" "$PROJDIR/$SESSION.jsonl" "${COOK2_LEADER_RESUME_MIN:-55}" "${COOK2_LEADER_MAX_CTX:-150000}" 2>&1
}
# A failed resume may have started a session whose id the runner could not read: stop the background sessions of this worktree
# started since $1 (ms), never older ones (such as the owner's chat), so two leaders never handle the same events.
stop_orphan_sessions() { # $1 = start time in ms
  local _orph
  sleep 5
  while read -r _orph; do [ -n "$_orph" ] && claude stop "$_orph" >/dev/null 2>&1 && log "dừng phiên không theo dõi được $_orph"; done < <(
    claude agents --json --all 2>/dev/null | python3 -c '
import json, os, sys
for s in json.load(sys.stdin):
    if s.get("kind") == "background" and s.get("cwd") == os.getcwd() and s.get("id") and (s.get("startedAt") or 0) >= int(sys.argv[1]) - 2000:
        print(s["id"])' "$1")
}
# Wake the parked leader with $1: resume its session when worthwhile, else close it and start fresh with the same hint.
wake_leader() { # $1 hint
  local why old_sig t0 old_session=$SESSION old_short=$SHORT
  if why=$(leader_resume_check); then
    dump_output > "$DIR/last-$SHORT.txt" 2>/dev/null
    old_sig=$(grep -v '^[[:space:]]*$' "$DIR/last-$SHORT.txt" 2>/dev/null | tail -n 3 | cksum)
    # Stop the parked process first (no usage line: the resumed conversation carries this one's messages, recorded once at the
    # end), so the Remote Control name cook2-<sprint> is not held twice. Not "/workflow-stable": that would load SKILL.md again.
    claude stop "$SHORT" >/dev/null 2>&1 || true
    t0=$(( $(date +%s) * 1000 ))
    if launch_claude "Tiếp tục phiên leader $TARGET $MERGE_MODE (không gọi lại /workflow-stable, luật đã có ở trên).$(prep_hint) $1" "$old_session"; then
      RESUME_SIG=$old_sig LEADER_IDLE_POLLS=0
      log "đánh thức leader: tiếp tục phiên $old_session → $SHORT ($SESSION)"
      # `claude --bg --resume` always creates a NEW session id and `stop` leaves the old entry "done" in the list, so every wake added
      # one more "leader" line (S15, 11/12/2026: ten entries in two hours). `claude rm` drops the entry and keeps the conversation
      # (tested: it does not touch a worktree that the session did not create, such as ours); best effort, never fails the wake.
      [ -n "$old_short" ] && claude rm "$old_short" >/dev/null 2>&1 || true
      return 0
    fi
    log "không tiếp tục được phiên $old_session; mở phiên mới"
    SESSION=$old_session SHORT=$old_short
    stop_orphan_sessions "$t0"
  else
    log "đánh thức leader bằng phiên mới: $why"
  fi
  close_session "leader-tick"
  WAKE_HINT=$1
  start_session
}

# While parked, a Remote Control server listens for the owner's chat and starts a Claude session only
# when a message arrives (no Claude process, no tokens until then). The parked /workflow-stable session itself is
# stopped by Claude Code after a while idle (about an hour) and then no longer receives chat.
# The server runs in its own process group so wake_stop also ends any session it spawned.
WAKE_PID="" WAKE_FAILED=""
wake_start() {
  [ "$ORCH" = opencode ] && return 0   # no Remote Control in full OpenCode: a parked leader is woken by leader-tick only
  [ -n "$WAKE_FAILED" ] && return 1
  [ -n "$WAKE_PID" ] && kill -0 "$WAKE_PID" 2>/dev/null && return 0
  perl -e 'setpgrp(0, 0); exec @ARGV' claude remote-control --name "cook2-$TARGET-wake" --no-create-session-in-dir \
    --capacity 1 --permission-mode "$MODE" </dev/null >>"$DIR/wake.log" 2>&1 &
  WAKE_PID=$!
  sleep 5
  if ! kill -0 "$WAKE_PID" 2>/dev/null; then
    WAKE_PID="" WAKE_FAILED=1
    log "Remote Control cook2-$TARGET-wake không chạy: $(strip_ansi < "$DIR/wake.log" | tr '\r' '\n' | grep -v '^[[:space:]]*$' | tail -1)"
    notify "Không bật được cook2-$TARGET-wake; khi phiên cook2-$TARGET đã tắt, chat sẽ không tới. Xem $DIR/wake.log"
    return 1
  fi
  log "chờ chat: Remote Control cook2-$TARGET-wake (pid $WAKE_PID)"
}
wake_stop() { [ -n "$WAKE_PID" ] && kill -TERM -- "-$WAKE_PID" 2>/dev/null; WAKE_PID=""; }
unpark() { parked=""; wake_stop; }
# Watch session (owner decision 12/11/2026): for the whole sprint, not only while parked, a Remote Control server
# cook2-<target>-watch stays up. It costs no tokens until the owner messages it. A message starts a full-power Claude
# session in the MAIN checkout (not the cook2 worktree), so the owner can operate the server from the phone without ssh:
# look at a stuck cook2 session, stop/restart the runner, read logs, and merge when the owner asks (merge-pr.sh --owner
# is allowed there: it is outside a cook2 session). The guide is written to $DIR/WATCH.md and copied to
# <main checkout>/.cook/WATCH-<target>.md (absolute paths inside). The server outlives the runner on purpose: the owner
# must still reach it when the runner stopped, crashed or hung; it is reused (pid file) and restarted by the poll loop
# when dead. Stop it by hand: kill -TERM -- -$(cat <worktree>/$DIR/watch.pid). Its sessions are not the runner's
# "other_busy" (that looks at the worktree only).
WATCH_FAILED_NOTIFIED=""
watch_guide() { # $1 = main checkout
  local wt=$PWD
  cat > "$wt/$DIR/WATCH.md" <<GUIDE
# Giám sát cook2 $TARGET (phiên song song của chủ dự án)

Bạn chạy ở checkout chính \`$1\`, thay cho ssh vào server. **Không** chạy /workflow-stable, không tự viết code của task; chỉ làm việc chủ dự án nhắn.
Worktree của runner: \`$wt\` (đừng sửa file ở đó khi runner chạy). Mọi đường dẫn dưới đây là tuyệt đối.

- Trạng thái: \`cat $wt/.cook2/$TARGET/state.json\`, \`tail -30 $wt/$DIR/runner.log\`, \`claude agents\`, log task: \`$wt/.cook2/$TARGET/<task>/\`.
- Treo = phiên \`busy\` hàng chục phút không đổi \`state.json\` và không có tiến trình con, hoặc runner đang \`sleep\` mà task chưa xong.
- Dừng runner: SIGTERM pid trong \`$wt/$DIR/lock/pid\` (\`make cook2-stop\` hỏng khi đường dẫn có dấu cách). Phiên này sống tiếp sau khi runner dừng.
- Chạy lại, cùng tài khoản Claude: \`cd $1 && CLAUDE_CONFIG_DIR=\$CLAUDE_CONFIG_DIR make workflow-stable-bg T=$TARGET\`; trước đó cập nhật worktree: \`git -C $wt switch --detach origin/dev\`.
- Merge: chỉ khi chủ dự án nhắn rõ "merge #N": review PR (skill code-review), rồi \`scripts/merge-pr.sh <PR> --owner --reviewed <sha>\` ở \`$1\` (tin nhắn của chủ dự án là sự cho phép; cần số PR và sha rõ ràng); PR R0–R2 có thể \`--auto\`. Không tự merge khi không được nhắn.
- Không đổi cổng merge/hook khi không được yêu cầu, không trả lời câu hỏi mở của \`docs/plan/open-questions.md\` thay chủ dự án; luật ở CLAUDE.md.
GUIDE
  mkdir -p "$1/.cook" && cp "$wt/$DIR/WATCH.md" "$1/.cook/WATCH-$TARGET.md"
}
watch_start() {
  local wt=$PWD main_co pid
  [ -n "${COOK2_LANE_OF:-}" ] && return 0   # a lane has no watch session: the leader's cook2-<sprint>-watch covers it
  pid=$(cat "$wt/$DIR/watch.pid" 2>/dev/null)
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && return 0
  main_co=$(git worktree list --porcelain | awk 'NR==1{sub(/^worktree /,"");print}')
  if [ ! -d "$main_co" ] || [ "$main_co" = "$wt" ]; then
    log "không tìm thấy checkout chính để chạy cook2-$TARGET-watch (có phiên watch ở worktree cook2 là sai thiết kế): bỏ qua"
    return 1
  fi
  watch_guide "$main_co"
  # The watch session does mechanical work (status, stop/restart the runner, run the gated merge script the owner
  # names): haiku by default (models.json roles.chore, owner decision 14/11/2026); COOK2_WATCH_MODEL=sonnet|opus overrides.
  local wmodel=${COOK2_WATCH_MODEL:-haiku}
  case "$wmodel" in haiku|sonnet|opus) ;; *) log "COOK2_WATCH_MODEL phải là haiku|sonnet|opus, dùng haiku"; wmodel=haiku ;; esac
  printf '{"model": "%s"}\n' "$wmodel" > "$wt/$DIR/watch-settings.json"
  (cd "$main_co" && unset COOK_FLOW && exec perl -e 'setpgrp(0, 0); exec @ARGV' claude remote-control --name "cook2-$TARGET-watch" \
    --no-create-session-in-dir --capacity 2 --permission-mode "$MODE" --settings "$wt/$DIR/watch-settings.json") </dev/null >>"$wt/$DIR/watch.log" 2>&1 &
  pid=$!
  sleep 5
  if ! kill -0 "$pid" 2>/dev/null; then
    log "Remote Control cook2-$TARGET-watch không chạy: $(strip_ansi < "$wt/$DIR/watch.log" | tr '\r' '\n' | grep -v '^[[:space:]]*$' | tail -1)"
    [ -n "$WATCH_FAILED_NOTIFIED" ] || notify "Không bật được cook2-$TARGET-watch (phiên giám sát). Xem $wt/$DIR/watch.log"
    WATCH_FAILED_NOTIFIED=1
    return 1
  fi
  echo "$pid" > "$wt/$DIR/watch.pid"; WATCH_FAILED_NOTIFIED=""
  log "phiên giám sát: Remote Control cook2-$TARGET-watch (pid $pid, checkout chính); hướng dẫn: $main_co/.cook/WATCH-$TARGET.md"
}
# True if another Claude session in this checkout is working (e.g. one the owner opened via -wake).
other_busy() {
  claude agents --json 2>/dev/null | python3 -c '
import json, os, sys
for s in json.load(sys.stdin):
    if s.get("cwd") == os.getcwd() and s.get("status") == "busy" and s.get("sessionId") != sys.argv[1]:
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
# Hand the ntfy URL to the /workflow-stable session (it may not inherit this environment); see cook-notify.sh.
mkdir -p .cook
# The URL comes from the environment, else from the main checkout's .cook/notify.env (a worktree runner has none of its own).
[ -n "${COOK_NTFY_URL:-}" ] || COOK_NTFY_URL=$(sed -n 's/^COOK_NTFY_URL=//p' "$MAIN/.cook/notify.env" 2>/dev/null | head -1)
if [ -n "${COOK_NTFY_URL:-}" ]; then printf 'COOK_NTFY_URL=%s\n' "$COOK_NTFY_URL" > .cook/notify.env; else rm -f .cook/notify.env; fi

if [ -n "$IMPL_WRITE" ]; then
  # oc-model only records an owner override (COOK2_OC_MODEL); without one the models come from models.json by role
  if [ "$IMPL" = opencode ]; then printf '%s\n' opencode > "$IMPL_FILE"
    if [ -n "${COOK2_OC_MODEL:-}" ]; then printf '%s\n%s\n' "$COOK2_OC_MODEL" "${COOK2_OC_PROVIDER:-}" > "$OC_MODEL_FILE"; else rm -f "$OC_MODEL_FILE"; fi
  else rm -f "$IMPL_FILE" "$OC_MODEL_FILE"; fi
fi
if [ -n "$ORCH_WRITE" ]; then
  if [ "$ORCH" = opencode ]; then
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
# cursor moves eat spaces, and a remote-controlled session does not reach state "done" when its turn ends.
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
record_usage() { [ -n "$SESSION" ] && python3 scripts/cook2-usage.py "$PROJDIR" "$SESSION" "$(state_field task)" "$(state_field phase)" "$1" >> ".cook2/$TARGET/usage.md" 2>/dev/null; }
close_session() { # $1 why
  [ -n "$SHORT" ] || return 0
  case "$SHORT" in oc-*) oc_close "$SHORT"; return 0 ;; esac
  record_usage "$1"
  claude stop "$SHORT" >/dev/null 2>&1 || true
}

# Close the current session and start a new one from state.json.
rotate() { # $1 why, $2 "keep" to leave helpers running (limit, network)
  local sig
  sig="$(state_field task)|$(state_field phase)|$(state_field step)"
  # A summary written during the session that just ended: the next one starts from it.
  [ -s ".cook2/$TARGET/handoff-notes.md" ] && [ "$(python3 -c 'import os,sys; print(int(os.path.getmtime(sys.argv[1])))' ".cook2/$TARGET/handoff-notes.md" 2>/dev/null || echo 0)" -ge "$STARTED" ] && NOTES_HINT=$1
  if [ -n "$BUDGET_ROTATION" ]; then
    # One long phase may need several 100-call sessions in a row: those do not count toward the "same step" guard, but
    # sessions that keep running out (OC_MAX_ROTATIONS in a row) still stop the runner.
    BUDGET_ROTATION=""; budget_count=$((budget_count + 1))
    if [ "$budget_count" -gt "$OC_MAX_ROTATIONS" ]; then
      close_session "$1"; SHORT="" SESSION=""
      notify "cook2 $TARGET cần bạn: $budget_count phiên OpenCode liền hết lượt gọi model (ở $sig). Runner dừng, xem .cook2/$TARGET/runner/runner.log"; exit 1
    fi
  else
    budget_count=0
    if [ "$sig" = "$same_sig" ]; then same_count=$((same_count + 1)); else same_sig=$sig same_count=1; fi
  fi
  close_session "$1"
  [ "${2:-}" = keep ] || cleanup_leftovers
  rm -f "$HANDOFF"; unpark; handled="" hoff_wait=0
  if [ "$same_count" -gt 3 ]; then
    SHORT="" SESSION=""
    notify "cook2 $TARGET cần bạn: mở phiên mới $same_count lần mà vẫn ở $sig. Runner dừng, xem .cook2/$TARGET/runner/runner.log"; exit 1
  fi
  log "đổi phiên ($1): $sig"
  start_session || { SHORT="" SESSION=""; notify "cook2 $TARGET cần bạn: không mở được phiên mới"; exit 1; }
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
close_lane() { # $1 done|stopped
  [ -n "${COOK2_LANE_OF:-}" ] || return 0
  LANE_CLOSED=1
  case "$SHORT" in oc-*)   # an OpenCode orchestrator is no Claude session: lane-close cannot stop it by cwd
    oc_close "$SHORT"
    for _i in 1 2 3 4 5 6 7 8 9 10; do oc_alive "$SHORT" || break; sleep 1; done
    oc_sweep ;;             # the lane's sessions leave OpenCode's store with the lane (owner 05/12/2026)
  esac
  wake_stop
  record_usage "lane $1"
  cleanup_leftovers
  log "đóng luồng phụ ($1)"
  rm -rf "$LOCK"
  bash "$SRC/scripts/cook2-lane-close.sh" "$TARGET" "$1" "$SHORT" 2>&1 | tail -6 >> "$MAIN/.cook2/lanes/$TARGET.log"
  SHORT="" SESSION=""
}
on_exit() {
  wake_stop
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
watch_start

# Single coordinator: close idle background sessions left in this checkout, refuse if one is still working.
while read -r old st; do
  [ -n "$old" ] || continue
  [ "$st" = busy ] && { echo "cook2-runner: phiên $old đang chạy trong worktree này; claude stop $old rồi chạy lại" >&2; NO_LANE_CLOSE=1; exit 1; }   # never close a lane whose session works
  claude stop "$old" >/dev/null 2>&1 && log "đóng phiên cũ $old"
done < <(claude agents --json 2>/dev/null | python3 -c '
import json, os, sys
for s in json.load(sys.stdin):
    if s.get("kind") == "background" and s.get("cwd") == os.getcwd() and s.get("id"):
        print(s["id"], s.get("status") or "")')
cleanup_leftovers
rm -f "$HANDOFF"
# A restarted leader runner resumes the previous leader session when resume-check says it is still cheap (quiet < 55 min, context
# < 150k), like wake_leader, and only if no session is alive in this worktree and the rules (SKILL.md + CLAUDE.md) are the ones that
# session loaded. Anything else, or a failed resume, opens ONE fresh session (no retry loop).
leader_live_sessions() { # background sessions of this worktree that are not stopped (every account dir)
  local d
  for d in $(cook_account_dirs); do
    CLAUDE_CONFIG_DIR=$d claude agents --json --all 2>/dev/null | python3 -c '
import json, os, sys
try: data = json.load(sys.stdin)
except Exception: data = []
for s in data:
    if s.get("cwd") == os.getcwd() and s.get("kind", "background") == "background" and s.get("state") not in ("stopped", "done", "failed") and s.get("id"): print(s["id"])'
  done
}
start_leader() {
  local prev why t0 old_sig; prev=$(cat "$DIR/leader-session" 2>/dev/null)
  if is_leader && [ -n "$prev" ] && [ "${COOK2_LEADER_RESUME:-on}" != off ]; then
    orch_refresh
    if [ "$ORCH" != claude ]; then log "runner khởi động lại: orchestrator $ORCH, mở phiên mới"
    elif [ -n "$(leader_live_sessions)" ]; then log "runner khởi động lại: còn phiên sống ở worktree, mở phiên mới"
    elif [ -z "$(rules_hash)" ] || [ "$(cat "$DIR/leader-rules" 2>/dev/null)" != "$(rules_hash)" ]; then
      log "runner khởi động lại: SKILL.md/CLAUDE.md đã đổi (hoặc chưa ghi dấu) từ lúc phiên leader $prev nạp luật: mở phiên mới"
    else
      SESSION=$prev SHORT=saved
      if why=$(leader_resume_check); then
        # The resumed transcript still ends with the reply the leader parked on: the main loop must wait for a new one (as wake_leader does)
        old_sig=$(dump_output 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 3 | cksum)
        t0=$(( $(date +%s) * 1000 ))
        if launch_claude "Tiếp tục phiên leader $TARGET $MERGE_MODE (không gọi lại /workflow-stable, luật đã có ở trên).$(prep_hint) Runner vừa khởi động lại: chạy scripts/workflow-stable/leader-tick.sh $TARGET --show, xử lý từng dòng, rồi --ack và kết thúc bằng COOK_RESULT: stopped." "$prev"; then
          RESUME_SIG=$old_sig LEADER_IDLE_POLLS=0
          log "runner khởi động lại: tiếp tục phiên leader $prev → $SHORT ($SESSION) ($why)"
          return 0
        fi
        log "resume phiên leader $prev không được: mở phiên mới"
        stop_orphan_sessions "$t0"
      else log "runner khởi động lại: phiên leader $prev không đáng resume ($why): mở phiên mới"; fi
      SESSION="" SHORT=""
    fi
  fi
  start_session
}
start_leader || exit 1
notify "Bắt đầu $FLOW $TARGET (phiên $SHORT)"

# A red task gate whose lane runner is dead asks one thing of the leader: reopen the lane (cook2-lanes.sh spawn), which resumes from
# its sprint report and runs the gate again. When EVERY unacknowledged event is such a RED, do it here, with no leader wake (every
# wake re-reads the whole context; S15, 11/12/2026: three of the six useful wakes ended in exactly this spawn). Anything else
# (another event, no free slot, a task already respawned COOK2_RED_RESPAWN_MAX (2) times in the last 6 hours, a spawn that fails)
# returns 1 and the leader is woken as before. The RED line stays unacknowledged on purpose: a lane that dies red again is
# tried again up to the cap and then reaches the leader; COOK2_RED_AUTO_RESPAWN=off restores waking for every RED.
auto_respawn_red() { # -> 0: every pending event was a RED and its lane was reopened
  local ev="$MAIN/.cook2/boards/$TARGET.events.md" ack="$MAIN/.cook2/boards/$TARGET.events.acked" line t f n free _
  local -a reds=()
  [ "${COOK2_RED_AUTO_RESPAWN:-on}" = off ] && return 1
  [ -s "$ev" ] || return 1
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    grep -qxF -- "$line" "$ack" 2>/dev/null && continue
    case "$line" in RED\ S*) t=${line#RED }; cook2_is_task "$t" || return 1; reds+=("$t") ;; *) return 1 ;; esac
  done < "$ev"
  [ "${#reds[@]}" -gt 0 ] || return 1
  mkdir -p "$DIR/red-respawn" || return 1
  read -r _ _ free <<<"$("$SRC/scripts/cook2-lanes.sh" slots 2>/dev/null)"
  [ "${free:-0}" -ge "${#reds[@]}" ] || return 1
  for t in "${reds[@]}"; do
    f="$DIR/red-respawn/$t"
    find "$f" -maxdepth 0 -mmin +360 -exec rm -f {} + 2>/dev/null   # an old count no longer holds back a new failure
    n=$(cat "$f" 2>/dev/null); [ "${n:-0}" -lt "${COOK2_RED_RESPAWN_MAX:-2}" ] || return 1
  done
  for t in "${reds[@]}"; do
    f="$DIR/red-respawn/$t"; n=$(cat "$f" 2>/dev/null); echo $(( ${n:-0} + 1 )) > "$f"
    if "$SRC/scripts/cook2-lanes.sh" spawn "$t" "$TARGET" "$MERGE_MODE" >>"$DIR/red-respawn/spawn.log" 2>&1; then
      log "RED $t: luồng phụ đã chết, runner mở lại luồng (lần $(( ${n:-0} + 1 ))), không đánh thức leader"
    else
      log "RED $t: mở lại luồng không được (xem $DIR/red-respawn/spawn.log); đánh thức leader"; return 1
    fi
  done
  return 0
}

IDLE_CHECK=0 FIN_CHECK=0 FIN="" TICK_CHECK=0 TICK_REWAKES=0 TICK_LASTDIG="" TICK_WOKE=0
while :; do
  sleep "$POLL"
  watch_start >/dev/null 2>&1 || true # health check: restart the owner's watch session if it died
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
      LEADER_IDLE_POLLS=0; parked=$(grep -v '^[[:space:]]*$' "$DIR/last-$SHORT.txt" | tail -n 3 | cksum); parked_at=$(date +%s); wake_start
    fi
  fi
  # Parked LEADER: every ~3 minutes the mechanical pass (leader-tick.sh: board, lane results, done rows, free slots with
  # candidates, a finished sprint). Exit 10 = something only the leader can judge: open ONE fresh session with a hint.
  # Never while another session of the worktree works (the owner may be chatting); after 2 wakes on the same unacknowledged
  # events, stop waking and tell the owner.
  if [ -n "$parked" ] && cook2_is_sprint "$TARGET" && [ $(( $(date +%s) - TICK_CHECK )) -ge 180 ]; then
    TICK_CHECK=$(date +%s)
    timeout 600 "$SRC/scripts/workflow-stable/leader-tick.sh" "$TARGET" --record >/dev/null 2>&1; _trc=$?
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
        || { notify "Không mở được phiên leader $TARGET"; exit 1; }
      continue
    fi
  fi
  # Finished meanwhile (every ~5 minutes: it fetches origin): never reopen it.
  if [ $(( $(date +%s) - FIN_CHECK )) -ge 300 ]; then
    FIN_CHECK=$(date +%s)
    if bash "$SRC/scripts/workflow-stable/finished.sh" "$FIN_KIND" "$TARGET" 2>/dev/null; then FIN=1; else FIN=""; fi
  fi
  if [ -n "$FIN" ] && [ "$(session_field "$SHORT" status)" != busy ]; then
    if [ -n "${COOK2_LANE_OF:-}" ]; then notify "Luồng phụ $TARGET xong (cổng task xanh hoặc dòng done); đóng để nhả chỗ."; close_lane done; exit 0; fi
    notify "$FLOW $TARGET đã xong ($FIN_KIND: dòng done trên origin / cổng xanh); runner thoát, không mở lại."; exit 0
  fi
  # Never time out the park under a session the owner is using.
  [ -n "$parked" ] && other_busy && parked_at=$(date +%s)
  if [ -n "$parked" ] && { [ "$(date +%s)" -ge "$DEADLINE" ] || [ $(( $(date +%s) - parked_at )) -ge $(( PARK_HOURS * 3600 )) ]; }; then
    notify "$FLOW $TARGET không có chat sau ${PARK_HOURS} giờ; runner thoát. Chạy lại make workflow-stable-bg T=$TARGET khi cần."; exit 0
  fi
  if [ -z "$parked" ] && [ "$(date +%s)" -ge "$DEADLINE" ]; then notify "Dừng: quá ${MAX_HOURS} giờ"; exit 1; fi

  status=$(session_field "$SHORT" status); state=$(session_field "$SHORT" state)
  case "$SHORT" in oc-*)
    _calls=$(oc_calls "$SHORT"); printf '%s/%s\n' "$_calls" "$OC_MAX_CALLS" > "$DIR/oc-calls"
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
    [ "$empty" -ge 30 ] && { notify "Mất dấu phiên $SHORT 30 phút; runner thoát, không tự tiếp tục."; exit 1; }
    continue
  fi
  empty=0
  if [ -z "$SESSION" ]; then SESSION=$(session_field "$SHORT" sessionId); remember_leader_session "${RESUMED_FROM:-}"; fi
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
    wake_start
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
        notify "Luồng phụ $TARGET dừng ($(cat "$MAIN/.cook2/claims/$TARGET/status" 2>/dev/null || echo '?')), đã đóng để nhả chỗ. Lệnh cho PR của nó nhắn vào cook2-$COOK2_LANE_OF; chạy tiếp: make workflow-stable-bg T=$TARGET."
        close_lane stopped; exit 0
      fi
      # A leader that parks again right after a leader-tick wake: no "needs you" ping, unless a lane asks something (RESULT).
      { [ $(( $(date +%s) - TICK_WOKE )) -lt 1800 ] && ! grep -q '^RESULT' "$MAIN/.cook2/boards/$TARGET.events.md" 2>/dev/null; } \
        || notify "$FLOW $TARGET dừng, cần bạn. Nhắn vào cook2-$TARGET; không phản hồi thì nhắn $FLOW $TARGET tiếp tục vào cook2-$TARGET-wake."
      TICK_WOKE=0
      parked=$tail_sig parked_at=$(date +%s); stack_stop; wake_start; continue ;;
  esac
  # A lane that recorded its result in its claim but ended without COOK_RESULT is finished all the same (unless it only hit a
  # limit or a network error: then it waits below).
  if [ -n "${COOK2_LANE_OF:-}" ] && [ -z "$(limit_wait "$out")" ] && ! is_net_error "$out"; then
    case "$(cat "$MAIN/.cook2/claims/$TARGET/status" 2>/dev/null)" in
      done) notify "Luồng phụ $TARGET xong (kết quả trong claim, thiếu dòng COOK_RESULT); đóng để nhả chỗ."; close_lane done; exit 0 ;;
      planned) notify "Luồng phụ $TARGET đã lập kế hoạch xong (chế độ chuẩn bị, thiếu dòng COOK_RESULT); đóng để nhả chỗ."; close_lane stopped; exit 0 ;;
      stopped|needs_owner|blocked) notify "Luồng phụ $TARGET dừng (kết quả trong claim, thiếu dòng COOK_RESULT); đóng để nhả chỗ."; close_lane stopped; exit 0 ;;
    esac
  fi

  if grep -qE 'Login expired|Please run /login' "$out"; then
    notify "cook2 $TARGET cần bạn: Claude hết đăng nhập, chạy /login rồi nhắn tiếp tục vào cook2-$TARGET"
    parked=$tail_sig parked_at=$(date +%s); wake_start; continue
  fi

  wait=$(limit_wait "$out")
  if [ -n "$wait" ] && [ "$ORCH" != opencode ] && [ "${COOK2_LIMIT_FALLBACK:-$(cat "$MAIN/.cook2/limit-fallback" 2>/dev/null || echo off)}" = on ] && oc_check; then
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
    notify "Hết limit Claude. Tự chạy lại lúc $resume_at"
    close_session "limit"; SHORT="" SESSION=""
    stack_stop
    sleep $((wait + BUFFER))
    fails=0 net_fails=0
    rotate "hết limit" keep; continue
  fi

  if is_net_error "$out"; then
    net_fails=$((net_fails + 1))
    if [ "$net_fails" -gt "$MAX_NET" ]; then notify "Dừng: lỗi mạng/API $MAX_NET lần liên tiếp"; exit 1; fi
    backoff=(60 120 240 480 900); wait=${backoff[$(( net_fails <= 5 ? net_fails - 1 : 4 ))]}
    log "lỗi mạng/API (lần $net_fails), chờ ${wait}s rồi chờ có mạng"
    [ "$net_fails" -eq 1 ] && notify "Lỗi mạng/API, sẽ tự tiếp tục khi có mạng"
    sleep "$wait"
    wait_for_network || { notify "Dừng: quá ${MAX_HOURS} giờ khi chờ mạng"; exit 1; }
    rotate "lỗi mạng" keep; continue
  fi

  if leader_turn_parks "$state"; then
    log "leader $SHORT hết lượt ($state) không có COOK_RESULT: coi như đã đỗ, leader-tick sẽ tiếp tục đúng phiên này"
    LEADER_IDLE_POLLS=0; parked=$tail_sig parked_at=$(date +%s); wake_start; continue
  fi
  case "$state" in
    done|stopped|failed)
      fails=$((fails + 1))
      if [ "$fails" -ge "$MAX_FAILS" ]; then notify "cook2 $TARGET cần bạn: phiên kết thúc bất thường $fails lần liên tiếp"; exit 1; fi
      log "phiên kết thúc không rõ lý do (lần $fails), mở phiên mới sau 5 phút"
      sleep 300
      rotate "phiên kết thúc bất thường"; continue ;;
  esac

  # Alive and idle with no marker. Waiting for the owner: park (stack off). Otherwise it may be stalled.
  case "$(state_field step)" in
    needs_owner|blocked)
      parked=$tail_sig parked_at=$(date +%s); stack_stop; wake_start; continue ;;
  esac
  [ $(( $(date +%s) - STARTED )) -lt $(( IDLE_MIN * 60 )) ] && continue
  helper_running && continue
  recent_activity && continue
  notify "cook2 $TARGET: phiên đứng yên ${IDLE_MIN} phút ở $(state_field phase) $(state_field step); tự mở phiên mới"
  rotate "phiên đứng yên"
done
