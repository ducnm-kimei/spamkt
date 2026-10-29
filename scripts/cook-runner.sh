#!/usr/bin/env bash
# Keeps /cook running across Claude usage-limit resets (agent-workflow.md §10a).
#
#   scripts/cook-runner.sh S0        # or a single task: S0-03
#   scripts/cook-runner.sh --check   # only check the required tools
#   make cook T=S0                   # same, kept awake by caffeinate (macOS) or systemd-inhibit (Linux)
#
# Runs on macOS and Linux. On a Linux server start it inside tmux/screen (or nohup) so it
# survives the SSH session. Optional env:
#   COOK_NTFY_URL  e.g. https://ntfy.sh/<secret-topic>: every notice is also POSTed there (phone push)
#   COOK_MODEL     Claude model for launch and resume (default: sonnet)
#   COOK_TZ        IANA zone Claude prints reset times in, when it prints none (default: system zone)
#
# How it works: starts /cook as a Claude Code background session, polls it, and
# when the session stops because the usage limit was reached, waits until the
# reset time printed by Claude, then continues the SAME session with a resume
# prompt. /cook checkpoints its progress in .cook/state.json, so a resumed run
# never redoes finished steps. The run ends when /cook prints COOK_RESULT.
set -uo pipefail

TARGET=${1:?usage: scripts/cook-runner.sh <sprint|task-id> | --check}

if [ "$TARGET" = "--check" ]; then
  ok=1
  for c in claude codex gh docker python3 curl git; do
    if command -v "$c" >/dev/null 2>&1; then printf 'ok      %s\n' "$c"; else printf 'MISSING %s\n' "$c"; ok=0; fi
  done
  gh auth status >/dev/null 2>&1 && echo "ok      gh auth" || { echo "FAIL    gh auth status"; ok=0; }
  docker info >/dev/null 2>&1 && echo "ok      docker daemon (no sudo)" || { echo "FAIL    docker info (daemon down or needs sudo)"; ok=0; }
  codex login status >/dev/null 2>&1 && echo "ok      codex login" || echo "warn    codex not logged in: planning falls back to claude"
  python3 -c 'import zoneinfo; zoneinfo.ZoneInfo("Asia/Ho_Chi_Minh")' 2>/dev/null && echo "ok      python3 zoneinfo + tzdata" || { echo "FAIL    python3 >= 3.9 and tzdata needed (apt install tzdata)"; ok=0; }
  [ "$ok" = 1 ] || { echo "cook-runner: fix the items above first"; exit 1; }
  exit 0
fi
COOK_MODEL=${COOK_MODEL:-sonnet}
MODE=${COOK_PERMISSION_MODE:-bypassPermissions}
MAX_HOURS=${COOK_MAX_HOURS:-48}       # give up after this long in total
MAX_FAILS=${COOK_MAX_FAILS:-3}        # consecutive stops that are neither done, a limit, nor a network error
MAX_NET=${COOK_MAX_NET_RETRIES:-10}   # consecutive network/API-error stops
POLL=${COOK_POLL_SECONDS:-60}
FALLBACK_WAIT=${COOK_FALLBACK_WAIT:-1800}   # when the reset time cannot be parsed
BUFFER=${COOK_RESET_BUFFER:-120}            # extra seconds after the reset time

cd "$(git rev-parse --show-toplevel)" || exit 1
DIR=.cook/runner
mkdir -p "$DIR"
LOG="$DIR/runner.log"
DEADLINE=$(($(date +%s) + MAX_HOURS * 3600))

log() { printf '%s %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG"; }
notify() {
  log "NOTIFY: $1"
  if command -v osascript >/dev/null 2>&1; then
    osascript -e "display notification \"${1//\"/\'}\" with title \"cook-runner\"" >/dev/null 2>&1 || true
  elif command -v notify-send >/dev/null 2>&1 && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    notify-send "cook-runner" "$1" >/dev/null 2>&1 || true
  fi
  COOK_NTFY_TITLE="cook $TARGET" scripts/cook-notify.sh "$1"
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
    prompt="/cook $TARGET"
    out=$(claude --bg --model "$COOK_MODEL" --remote-control "cook-$TARGET" --permission-mode "$MODE" "$prompt" </dev/null 2>&1)
  else
    prompt="/cook $TARGET tiếp tục: khôi phục trạng thái từ .cook/state.json, docs/plan/tasks và các PR đang mở; không làm lại bước đã xong."
    # Keep the owner's phone channel (Remote Control) on resumed sessions; fall back if the CLI rejects the combo.
    out=$(claude --bg --model "$COOK_MODEL" --resume "$1" --remote-control "cook-$TARGET" --permission-mode "$MODE" "$prompt" </dev/null 2>&1)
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
  perl -e 'setpgrp(0, 0); exec @ARGV' claude remote-control --name "cook-$TARGET-wake" --no-create-session-in-dir \
    --capacity 1 --permission-mode "$MODE" </dev/null >>"$DIR/wake.log" 2>&1 &
  WAKE_PID=$!
  sleep 5
  if ! kill -0 "$WAKE_PID" 2>/dev/null; then
    WAKE_PID="" WAKE_FAILED=1
    log "Remote Control cook-$TARGET-wake không chạy: $(strip_ansi < "$DIR/wake.log" | tr '\r' '\n' | grep -v '^[[:space:]]*$' | tail -1)"
    notify "Không bật được cook-$TARGET-wake; khi phiên cook-$TARGET đã tắt, chat sẽ không tới. Xem .cook/runner/wake.log"
    return 1
  fi
  log "chờ chat: Remote Control cook-$TARGET-wake (pid $WAKE_PID)"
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
    echo "cook-runner đang chạy (pid ${other:-?}). Dừng nó trước (kill <pid>, claude stop <phiên>); chắc chắn không còn runner thì: rm -rf $LOCK" >&2; exit 1
  fi
  rm -rf "$LOCK"; mkdir "$LOCK" || exit 1     # stale lock from a dead runner
fi
echo $$ > "$LOCK/pid.tmp" && mv "$LOCK/pid.tmp" "$LOCK/pid"
trap 'wake_stop; rm -rf "$LOCK"' EXIT
# Hand the ntfy URL to the /cook session (it may not inherit this environment); see cook-notify.sh.
if [ -n "${COOK_NTFY_URL:-}" ]; then printf 'COOK_NTFY_URL=%s\n' "$COOK_NTFY_URL" > .cook/notify.env; else rm -f .cook/notify.env; fi

PARK_HOURS=${COOK_PARK_HOURS:-12}     # after a stop, keep watching for owner replies this long, then exit 0
SESSION="" SHORT="" STARTED=0 fails=0 net_fails=0 empty=0 parked="" parked_at=0 stale="" stale_polls=0
start_session "" || exit 1
notify "Bắt đầu /cook $TARGET (phiên $SHORT)"

while :; do
  sleep "$POLL"
  # Never time out the park under a session the owner is using.
  [ -n "$parked" ] && other_busy && parked_at=$(date +%s)
  if [ -n "$parked" ] && { [ "$(date +%s)" -ge "$DEADLINE" ] || [ $(( $(date +%s) - parked_at )) -ge $(( PARK_HOURS * 3600 )) ]; }; then
    notify "/cook $TARGET không có chat sau ${PARK_HOURS} giờ; runner thoát. Chạy lại make cook T=$TARGET khi cần."; exit 0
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
      notify "/cook $TARGET xong. Xem tóm tắt trong phiên $SHORT."; exit 0 ;;
    stopped)
      # Keep watching: the owner may answer from the phone (merge #N …) and the session restarts the loop.
      notify "/cook $TARGET dừng, cần bạn. Nhắn vào cook-$TARGET; không phản hồi thì nhắn /cook $TARGET tiếp tục vào cook-$TARGET-wake."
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
