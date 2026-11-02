#!/usr/bin/env bash
# Keeps /cook2 running in the background across Claude usage-limit resets and network errors
# (.claude/skills/cook2/SKILL.md §10). Separate from the old /cook (scripts/cook-runner.sh, .cook/).
#
#   scripts/cook2-runner.sh S2            # a sprint, merge mode auto
#   scripts/cook2-runner.sh S2-03 owner   # one task, never auto-merge
#   scripts/cook2-runner.sh --check       # only check the required tools
#   make cook2 T=S2 [MERGE=owner]         # same, kept awake by caffeinate (macOS) or systemd-inhibit (Linux)
#
# Isolation: the run lives in a control worktree ../spamkt-cook2-<target> (created from origin/dev), with
# its own .env (COMPOSE_PROJECT_NAME=spamkt-cook2-<target> and host ports derived from the target number),
# so the owner's stack and the old /cook are never touched. State: .cook2/<target>/ in that worktree.
# One runner per target (lock .cook2/<target>/runner/lock). Run under nohup or tmux on a server.
#
# Env (defaults): COOK_PERMISSION_MODE (bypassPermissions), COOK_MAX_HOURS (48), COOK_MAX_FAILS (3),
#   COOK_MAX_NET_RETRIES (10), COOK_POLL_SECONDS (60), COOK_FALLBACK_WAIT (1800), COOK_RESET_BUFFER (120),
#   COOK_PARK_HOURS (12), COOK_TZ (zone of printed reset times), COOK_NTFY_URL (phone push),
#   COOK2_MODEL (orchestrator model, default sonnet; never above opus).
#
# How it works: starts /cook2 as a Claude Code background session with Remote Control cook2-<target>,
# polls it, and when the session stops on a usage limit waits until the printed reset time, on a
# network/API error backs off and waits for the network, then continues the SAME session. /cook2
# checkpoints in .cook2/<target>/state.json, so a resumed run never redoes finished steps. The run ends
# when /cook2 prints COOK_RESULT: done; on COOK_RESULT: stopped it parks and waits for the owner's chat.
set -uo pipefail

TARGET=${1:?usage: scripts/cook2-runner.sh <sprint|task-id> [auto|owner] | --check}

if [ "$TARGET" = "--check" ]; then
  ok=1
  for c in claude codex gh docker python3 curl git perl; do
    if command -v "$c" >/dev/null 2>&1; then printf 'ok      %s\n' "$c"; else printf 'MISSING %s\n' "$c"; ok=0; fi
  done
  gh auth status >/dev/null 2>&1 && echo "ok      gh auth" || { echo "FAIL    gh auth status"; ok=0; }
  docker info >/dev/null 2>&1 && echo "ok      docker daemon (no sudo)" || { echo "FAIL    docker info (daemon down or needs sudo)"; ok=0; }
  codex login status >/dev/null 2>&1 && echo "ok      codex login" || { echo "FAIL    codex login status (cook2 has no fallback without Codex)"; ok=0; }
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
fi
# Copy the cook2 skill and scripts when origin/dev does not have them yet (never overwrite). The copies stay
# untracked and are excluded, so a phase commit never picks them up.
for f in .claude/skills/cook2 scripts/cook2-runner.sh scripts/cook2-progress.sh scripts/cook2-helpers; do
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

session_field() { # $1 short id, $2 field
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
if not re.search(r"(?i)(usage limit|limit reached|out of (extra )?usage|rate limit).{0,120}(reset|try again)", text, re.S):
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
    if t <= now: t += dt.timedelta(days=1)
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
  # which rejects the skill's own text ("`COOK_RESULT: done`: hết task…").
  grep -v '^[[:space:]]*$' "$1" | tail -n 15 \
    | sed -nE 's/^[^[:alnum:]]*COOK_RESULT: (done|stopped)[`*_.[:space:]]*$/\1/p' | tail -1
}

start_session() { # $1 = session uuid to resume, or empty for a fresh run
  local prompt out
  if [ -z "$1" ]; then
    prompt="/cook2 $TARGET $MERGE_MODE"
    out=$(claude --bg --model "$COOK_MODEL" --remote-control "cook2-$TARGET" --permission-mode "$MODE" "$prompt" </dev/null 2>&1)
  else
    prompt="/cook2 $TARGET $MERGE_MODE tiếp tục: khôi phục trạng thái từ .cook2/$TARGET/state.json, docs/plan/tasks và các PR đang mở; không làm lại bước đã xong."
    # Keep the owner's phone channel (Remote Control) on resumed sessions; fall back if the CLI rejects the combo.
    out=$(claude --bg --model "$COOK_MODEL" --resume "$1" --remote-control "cook2-$TARGET" --permission-mode "$MODE" "$prompt" </dev/null 2>&1)
    # Fall back only when the CLI rejected the flags (never when a session may already have started).
    if ! printf '%s' "$out" | strip_ansi | grep -qE 'claude stop [a-z0-9]+' \
       && printf '%s' "$out" | strip_ansi | grep -qiE 'unknown|unrecognized|invalid|not (allowed|supported)|cannot be used'; then
      log "resume kèm --remote-control không được ($(printf '%s' "$out" | strip_ansi | tail -1)); thử lại không có Remote Control"
      notify "Cảnh báo: phiên tiếp tục không có Remote Control, lệnh chat từ điện thoại sẽ không tới; dùng ntfy/GitHub"
      out=$(claude --bg --model "$COOK_MODEL" --resume "$1" --permission-mode "$MODE" "$prompt" </dev/null 2>&1)
    fi
  fi
  SHORT=$(printf '%s' "$out" | strip_ansi | grep -oE 'claude stop [a-z0-9]+' | awk '{print $3}' | head -1)
  if [ -z "$SHORT" ]; then log "không khởi động được phiên: $(printf '%s' "$out" | strip_ansi | tail -3)"; return 1; fi
  SESSION=$(session_field "$SHORT" sessionId)
  STARTED=$(date +%s)
  log "phiên $SHORT ($SESSION): $prompt"
}

# While parked, a Remote Control server listens for the owner's chat and starts a Claude session only
# when a message arrives (no Claude process, no tokens until then). The parked /cook session itself is
# stopped by Claude Code after a while idle (about an hour) and then no longer receives chat.
# The server runs in its own process group so wake_stop also ends any session it spawned.
WAKE_PID="" WAKE_FAILED=""
wake_start() {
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
    echo "cook2-runner $TARGET đang chạy (pid ${other:-?}). Dừng nó trước (kill <pid>, claude stop <phiên>); chắc chắn không còn runner thì: rm -rf $LOCK" >&2; exit 1
  fi
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 1     # stale lock from a dead runner
fi
echo $$ > "$LOCK/pid.tmp" && mv "$LOCK/pid.tmp" "$LOCK/pid"
trap 'wake_stop; rm -rf "$LOCK"' EXIT
# A second runner for the same target outside this lock (another checkout, a stale copy): refuse.
# Skips itself, its parent (caffeinate from make cook2) and its own subshells.
other=$(ps -axo pid=,ppid=,command= | awk -v me=$$ -v pp=$PPID -v t="$TARGET" '
  $1 != me && $1 != pp && $2 != me && $0 !~ /awk/ && $0 ~ ("cook2-runner\\.sh " t "( |$)") && $0 !~ /caffeinate|systemd-inhibit/ {print $1}' | head -1)
[ -z "$other" ] || { echo "cook2-runner: another runner for $TARGET is running (pid $other); stop it first" >&2; exit 1; }
# Hand the ntfy URL to the /cook2 session (it may not inherit this environment); see cook-notify.sh.
mkdir -p .cook
if [ -n "${COOK_NTFY_URL:-}" ]; then printf 'COOK_NTFY_URL=%s\n' "$COOK_NTFY_URL" > .cook/notify.env; else rm -f .cook/notify.env; fi

PARK_HOURS=${COOK_PARK_HOURS:-12}     # after a stop, keep watching for owner replies this long, then exit 0
SESSION="" SHORT="" STARTED=0 fails=0 net_fails=0 empty=0 parked="" parked_at=0 stale="" stale_polls=0
start_session "" || exit 1
notify "Bắt đầu /cook2 $TARGET (phiên $SHORT)"

while :; do
  sleep "$POLL"
  # Never time out the park under a session the owner is using.
  [ -n "$parked" ] && other_busy && parked_at=$(date +%s)
  if [ -n "$parked" ] && { [ "$(date +%s)" -ge "$DEADLINE" ] || [ $(( $(date +%s) - parked_at )) -ge $(( PARK_HOURS * 3600 )) ]; }; then
    notify "/cook2 $TARGET không có chat sau ${PARK_HOURS} giờ; runner thoát. Chạy lại make cook2 T=$TARGET khi cần."; exit 0
  fi
  if [ "$(date +%s)" -ge "$DEADLINE" ]; then notify "Dừng: quá ${MAX_HOURS} giờ"; exit 1; fi
  if [ -n "$parked" ]; then
    # Parked: only the owner's chat moves us on. The session being stopped for idleness, vanishing
    # from the list or appending a stop notice is not a reason to resume it.
    if [ "$(session_field "$SHORT" status)" = "busy" ]; then
      log "phiên $SHORT chạy lại sau khi dừng"; unpark; stale="" STARTED=$(date +%s); continue
    fi
    wake_start
    out="$DIR/last-$SHORT.txt"
    claude logs "$SHORT" 2>/dev/null | strip_ansi > "$out"
    tail_sig=$(grep -v '^[[:space:]]*$' "$out" | tail -n 3 | cksum)
    # A quick run between two polls: handle it only if it ended with a new COOK_RESULT.
    if [ "$parked" = "$tail_sig" ] || [ -z "$(cook_result "$out")" ]; then continue; fi
    unpark
  fi
  state=$(session_field "$SHORT" state)
  if [ -z "$state" ]; then
    # Unknown is not "stopped": a CLI/JSON hiccup must never trigger a resume while the session still runs.
    empty=$((empty + 1))
    [ "$empty" -eq 10 ] && notify "Không đọc được trạng thái phiên $SHORT 10 phút liền; kiểm tra: claude agents"
    # Never resume blindly; after 30 polls give up cleanly (releases the lock and the wake-lock).
    [ "$empty" -ge 30 ] && { notify "Mất dấu phiên $SHORT 30 phút; runner thoát, không tự tiếp tục. Kiểm tra: claude agents"; exit 1; }
    continue
  fi
  empty=0
  # sessionId may have been unreadable right after start; without it a resume would start a NEW session.
  [ -z "$SESSION" ] && SESSION=$(session_field "$SHORT" sessionId)
  if [ "$state" != "done" ]; then
    stale=""
    # A long productive stretch resets the "consecutive" failure counters.
    [ $(( $(date +%s) - STARTED )) -gt 1800 ] && { fails=0; net_fails=0; }
    continue
  fi

  out="$DIR/last-$SHORT.txt"
  claude logs "$SHORT" 2>/dev/null | strip_ansi > "$out"
  tail_sig=$(grep -v '^[[:space:]]*$' "$out" | tail -n 3 | cksum)
  # Just resumed and the session has not produced anything new yet: do not re-handle the old output
  # (give it up to 10 polls; after that the same output is treated as a real repeat, e.g. limit still active).
  if [ -n "$stale" ] && [ "$stale" = "$tail_sig" ] && [ "$stale_polls" -lt 10 ]; then stale_polls=$((stale_polls + 1)); continue; fi
  stale="" stale_polls=0

  case "$(cook_result "$out")" in
    done)
      notify "/cook2 $TARGET xong. Xem tóm tắt trong phiên $SHORT."; exit 0 ;;
    stopped)
      # Keep watching: the owner may answer from the phone (merge #N …) and the session restarts the loop.
      notify "/cook2 $TARGET dừng, cần bạn. Nhắn vào cook2-$TARGET; không phản hồi thì nhắn /cook2 $TARGET tiếp tục vào cook2-$TARGET-wake."
      parked=$tail_sig parked_at=$(date +%s); wake_start; continue ;;
  esac

  wait=$(limit_wait "$out")
  if [ -n "$wait" ]; then
    [ "$wait" -lt 0 ] && wait=$FALLBACK_WAIT
    resume_at=$(python3 -c 'import sys,datetime as d; print((d.datetime.now()+d.timedelta(seconds=int(sys.argv[1]))).strftime("%H:%M %d/%m"))' "$((wait + BUFFER))")
    notify "Hết limit Claude. Tự chạy lại lúc $resume_at"
    sleep $((wait + BUFFER))
    fails=0 net_fails=0 parked="" stale=$tail_sig stale_polls=0
    [ -z "$SESSION" ] && SESSION=$(session_field "$SHORT" sessionId)
    [ -z "$SESSION" ] && { notify "Không biết mã phiên $SHORT để tiếp tục; dừng để tránh mở phiên mới"; exit 1; }
    start_session "$SESSION" || { notify "Không tiếp tục được phiên $SHORT"; exit 1; }
    continue
  fi

  if is_net_error "$out"; then
    net_fails=$((net_fails + 1))
    if [ "$net_fails" -gt "$MAX_NET" ]; then notify "Dừng: lỗi mạng/API $MAX_NET lần liên tiếp"; exit 1; fi
    backoff=(60 120 240 480 900); wait=${backoff[$(( net_fails <= 5 ? net_fails - 1 : 4 ))]}
    log "lỗi mạng/API (lần $net_fails), chờ ${wait}s rồi chờ có mạng"
    [ "$net_fails" -eq 1 ] && notify "Lỗi mạng/API, sẽ tự tiếp tục khi có mạng"
    sleep "$wait"
    wait_for_network || { notify "Dừng: quá ${MAX_HOURS} giờ khi chờ mạng"; exit 1; }
    parked="" stale=$tail_sig stale_polls=0
    [ -z "$SESSION" ] && SESSION=$(session_field "$SHORT" sessionId)
    [ -z "$SESSION" ] && { notify "Không biết mã phiên $SHORT để tiếp tục; dừng để tránh mở phiên mới"; exit 1; }
    start_session "$SESSION" || { notify "Không tiếp tục được phiên $SHORT"; exit 1; }
    continue
  fi

  fails=$((fails + 1))
  if [ "$fails" -ge "$MAX_FAILS" ]; then notify "Dừng: phiên kết thúc bất thường $fails lần liên tiếp"; exit 1; fi
  net_fails=0
  log "phiên dừng không rõ lý do (lần $fails), tiếp tục sau 5 phút"
  sleep 300
  parked="" stale=$tail_sig stale_polls=0
  [ -z "$SESSION" ] && SESSION=$(session_field "$SHORT" sessionId)
  [ -z "$SESSION" ] && { notify "Không biết mã phiên $SHORT để tiếp tục; dừng để tránh mở phiên mới"; exit 1; }
  start_session "$SESSION" || exit 1
done
