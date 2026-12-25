# Sourced runner callbacks; dormant without registered, explicitly active scopes.

# The controller (and the jobs it supervises, which strip it again for every helper) is the only process that gets the
# TypeSafe key: it is passed per command, never exported to this runner or to a model session.
jev_key_file() {
  local file="${TYPESAFE_API_KEY_FILE:-}" cand
  if [ -z "$file" ] && [ -z "${TYPESAFE_API_KEY:-}" ]; then
    # SRC is a snapshot (cook2-launch.sh): also look where it was taken from, and in the main checkout
    for cand in "${WT:-}/.env.jev" "${SRC:-}/.env.jev" "$(cat "${SRC:-}/.origin" 2>/dev/null)/.env.jev" "${MAIN:-}/.env.jev"; do
      [ -n "${cand%/.env.jev}" ] && [ -s "$cand" ] && { file=$cand; break; }
    done
    [ -n "$file" ] || [ ! -s "$HOME/.config/spamkt/jev.env" ] || file="$HOME/.config/spamkt/jev.env"
  fi
  printf '%s' "$file"
}
jev_controller() { TYPESAFE_API_KEY_FILE="$(jev_key_file)" python3 "$SRC/scripts/wfcoc/jev-runner.py" "$@"; }

# Active Jev without a usable key would silently run on the deterministic fallback: stop and say so instead.
jev_require_key() {
  grep -qs '"mode": *"active"' "$WT/.cook2/$TARGET/jev/config.json" || return 0
  TYPESAFE_API_KEY_FILE="$(jev_key_file)" python3 -I -c 'import sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from jev.client import configured_key
try:
    configured_key()
except ValueError as exc:
    sys.exit("cook2: Jev is active but has no usable key (%s); set TYPESAFE_API_KEY_FILE or create "
             "~/.config/spamkt/jev.env (mode 0600)" % exc)' "$SRC/scripts/wfcoc"
}

# Leader turns the controller needs (jev/callbacks.py returns them as legacy): commission a sprint to Jev, and authorize the
# checked plan batch. JEV_LEADER_HINT is appended to the leader's next prompt (cook2-runner.sh leader_prompt/start_session).
jev_leader_hint() {
  JEV_LEADER_HINT=""
  case "$TARGET" in S[0-9]*-*|*[!S0-9]*) return 0 ;; esac   # sprint targets only (S11), never a task/lane
  local jev="$WT/.cook2/$TARGET/jev" status="" hash=""
  [ "$(cat "$WT/.cook2/$TARGET/flow" 2>/dev/null)" = wfcoc ] || return 0   # Jev only drives the wfcoc flow
  python3 -I -c 'import json,sys
c = json.load(open(sys.argv[1]))
sys.exit(0 if c.get("mode") == "active" and "leader" in c.get("scopes", []) else 1)' "$jev/config.json" 2>/dev/null || return 0
  if [ ! -f "$jev/state.json" ]; then
    status=unregistered
  else
    read -r status hash < <(python3 -I -c 'import json,sys
s = json.load(open(sys.argv[1])); print(s.get("status", ""), s.get("authorization_hash", ""))' "$DIR/jev-status.json" 2>/dev/null)
  fi
  case "$status" in
    unregistered)
      JEV_LEADER_HINT=" Jev đang bật cho sprint này: KHÔNG tự brainstorm/lập kế hoạch/viết code cho task. Đọc docs/plan/tasks/$TARGET.md và code liên quan để định phạm vi file của từng task, rồi giao Jev: python3 scripts/wfcoc/jev-commission.py commission --root . --target $TARGET${JEV_TASKS:+ --tasks $JEV_TASKS} --footprint <task>=<đường dẫn hoặc thư mục/,...> (mỗi task một --footprint, đủ rộng cho code + test + file gọi tới). Thành công thì kết thúc lượt bằng COOK_RESULT: stopped; lỗi thì sửa tham số và chạy lại." ;;
    planning_barrier)
      JEV_LEADER_HINT=" Jev đã lập và kiểm xong kế hoạch các task đã giao: đọc plan.md trong đúng thư mục plan_ref của job plan (python3 -c 'import json;s=json.load(open(\".cook2/$TARGET/jev/state.json\"));print(\"\\n\".join(j[\"receipt\"][\"plan_ref\"][\"path\"] for j in s[\"jobs\"].values() if j[\"kind\"]==\"plan\"))'; các thư mục plan khác là bản nháp đã bị thay). Mọi plan đạt (đúng brief, đủ test, không phạm bất biến CLAUDE.md) thì chạy python3 scripts/wfcoc/jev-commission.py authorize --root . --target $TARGET --hash $hash rồi kết thúc bằng COOK_RESULT: stopped (duyệt cả lô một lần). Có plan không đạt thì không authorize: ghi lý do vào OWNER-REPORT.md, ${JEV_TASKS:+chỉ giao một phần sprint ($JEV_TASKS) nên KHÔNG tắt Jev và KHÔNG mở task nào khác: dừng chờ chủ dự án.}${JEV_TASKS:-tắt Jev cho sprint (make wfcoc-jev-config T=$TARGET MODE=off) và chạy sprint theo luồng thường.}"
      # Decisions Jev took on brainstorm questions ride along with this wake (the leader reads the plans now anyway):
      # never a wake of their own.
      if [ -s "$WT/.cook2/$TARGET/jev-decisions.md" ]; then
        JEV_LEADER_HINT="$JEV_LEADER_HINT Jev đã tự quyết $(grep -c '^[0-9]\+\. ' "$WT/.cook2/$TARGET/jev-decisions.md") câu hỏi brainstorm theo phương án có % tin cậy cao nhất (đã ghi OWNER-REPORT.md, owner-spot-check): xem .cook2/$TARGET/jev-decisions.md khi duyệt plan; quyết định nào sai thì coi plan đó không đạt."
      fi ;;
  esac
  if [ -n "$JEV_LEADER_HINT" ] && [ "$(cat "$DIR/jev-leader-hint" 2>/dev/null)" != "$status $hash" ]; then
    printf '%s' "$status $hash" > "$DIR/jev-leader-hint"
    declare -F log >/dev/null && log "Jev: nhắc leader $status"
  fi
  return 0
}

jev_runner_probe() {
  # A registered trial without its Jev state is still the controller's (never the legacy coordinator's).
  [ -f "$WT/.cook2/$TARGET/jev/state.json" ] || [ -f "$WT/.cook2/$TARGET/trial/config.json" ] \
    || grep -qs '"mode": *"trial"' "$WT/.cook2/$TARGET/jev/publication-registration.json" || { jev_leader_hint; return 0; }
  jev_require_key || exit 1
  local rc
  jev_controller --root "$WT" --target "$TARGET" --probe > "$DIR/jev-status.json"
  rc=$?
  [ "$rc" = 0 ] && { jev_handback_hint; jev_leader_hint; }
  return "$rc"
}

# The runner keeps its claim while Jev is halted (escalated case, vanished native worker): tell the owner ONCE per halt identity,
# never per tick. The marker lives in the runner directory, so a restarted runner does not repeat it either.
jev_attention() {
  local line sig marker="$DIR/last-jev-attention"
  line=$(python3 -I -c 'import json,sys
a = json.load(open(sys.argv[1])).get("attention") or {}
if a.get("id") and a.get("detail"): print(a["id"] + "\t" + " ".join(str(a["detail"]).split())[:400])' "$DIR/jev-status.json" 2>/dev/null) || return 0
  [ -n "$line" ] || return 0
  sig=${line%%$'\t'*}
  [ "$(cat "$marker" 2>/dev/null)" = "$sig" ] && return 0
  printf '%s' "$sig" > "$marker"
  # No model session writes OWNER-REPORT.md while Jev owns the target: the halt goes to an untracked file of the main
  # checkout (never the worktree, whose tree must stay clean for ship), with what to read before deciding.
  local report="${MAIN:-$WT}/.cook2/jev-attention.md"
  mkdir -p "${report%/*}"
  {
    printf '\n## %s %s: %s\n\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$TARGET" "$sig"
    printf -- '- Lý do: %s\n' "${line#*$'\t'}"
    printf -- '- Worktree: %s\n' "$WT"
    printf -- '- Trạng thái Jev: %s/.cook2/%s/runner/jev-status.json, %s/.cook2/%s/jev/state.json (cases, jobs, receipts)\n' \
      "$WT" "$TARGET" "$WT" "$TARGET"
    printf -- '- Log runner: %s/runner.log\n' "$DIR"
    printf -- '- Ca đã escalate không chạy tiếp và không tự thử lại: sửa nguyên nhân rồi chạy lại target.\n'
  } >> "$report"
  local text="cook2 $TARGET cần bạn: ${line#*$'\t'}. Xem ${report} và $DIR/runner.log"
  if declare -F notify >/dev/null; then notify "$text"; else log "NOTIFY: $text"; fi
}

# A production escalation hands the task back (jev/callbacks.py _handback: Jev off, legacy state.json at the first unmerged
# phase, handoff-notes.md). The next legacy session reads those notes first, once per handback.
jev_handback_hint() {
  local cfg="$WT/.cook2/$TARGET/jev/config.json" sig
  sig=$(python3 -I -c 'import json,sys
h = json.load(open(sys.argv[1])).get("handed_back") or {}
print(h.get("case_id") or "", h.get("at") or "")' "$cfg" 2>/dev/null) || return 0
  [ -n "${sig// /}" ] && [ -s "$WT/.cook2/$TARGET/handoff-notes.md" ] || return 0
  [ "$(cat "$DIR/jev-handback-hinted" 2>/dev/null)" = "$sig" ] && return 0
  printf '%s' "$sig" > "$DIR/jev-handback-hinted"
  NOTES_HINT="Jev trả task về sau khi escalate"
  declare -F log >/dev/null && log "Jev trả $TARGET về leader cũ (ca ${sig%% *}); phiên mới đọc .cook2/$TARGET/handoff-notes.md trước"
}

jev_runner_loop() {
  local rc
  JEV_OWNED=1
  while :; do
    jev_controller --root "$WT" --target "$TARGET" --wait 10 > "$DIR/jev-status.json" 2>> "$DIR/runner.log"
    rc=$?
    jev_attention
    case "$rc" in
      0) JEV_OWNED=""; jev_handback_hint; jev_leader_hint; return 0 ;; # rollback drained, planning batch needs its leader, or a handback
      20) close_lane done; exit 0 ;;
      21) trial_complete ;; # a trial finished on its candidate branch: never close_lane done / a dev done
      10) ;; # controller_wait is NOT legacy stopped; keep runner, claim and stack
      *) log "Jev callback needs reconciliation (exit $rc); keeping ownership, no legacy duplicate" ;;
    esac
    sleep "$POLL"
    wt_orphaned && { ORPHAN=1; exit 0; }
  done
}
