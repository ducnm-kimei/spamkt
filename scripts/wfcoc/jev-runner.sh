# Sourced runner callbacks; dormant without registered, explicitly active scopes.

# The controller (and the jobs it supervises, which strip it again for every helper) is the only process that gets the
# TypeSafe key: it is passed per command, never exported to this runner or to a model session.
jev_key_file() {
  local file="${TYPESAFE_API_KEY_FILE:-}"
  [ -n "$file" ] || [ -n "${TYPESAFE_API_KEY:-}" ] || [ ! -r "$HOME/.config/spamkt/jev.env" ] || file="$HOME/.config/spamkt/jev.env"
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

jev_runner_probe() {
  # A registered trial without its Jev state is still the controller's (never the legacy coordinator's).
  [ -f "$WT/.cook2/$TARGET/jev/state.json" ] || [ -f "$WT/.cook2/$TARGET/trial/config.json" ] \
    || grep -qs '"mode": *"trial"' "$WT/.cook2/$TARGET/jev/publication-registration.json" || return 0
  jev_require_key || exit 1
  jev_controller --root "$WT" --target "$TARGET" --probe > "$DIR/jev-status.json"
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

jev_runner_loop() {
  local rc
  JEV_OWNED=1
  while :; do
    jev_controller --root "$WT" --target "$TARGET" --wait 10 > "$DIR/jev-status.json" 2>> "$DIR/runner.log"
    rc=$?
    jev_attention
    case "$rc" in
      0) JEV_OWNED=""; return 0 ;; # rollback drained, or initial planning batch needs its leader
      20) close_lane done; exit 0 ;;
      21) trial_complete ;; # a trial finished on its candidate branch: never close_lane done / a dev done
      10) ;; # controller_wait is NOT legacy stopped; keep runner, claim and stack
      *) log "Jev callback needs reconciliation (exit $rc); keeping ownership, no legacy duplicate" ;;
    esac
    sleep "$POLL"
    wt_orphaned && { ORPHAN=1; exit 0; }
  done
}
