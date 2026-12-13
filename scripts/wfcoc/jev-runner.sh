# Sourced runner callbacks; dormant without registered, explicitly active scopes.
jev_runner_probe() {
  # A registered trial without its Jev state is still the controller's (never the legacy coordinator's).
  [ -f "$WT/.cook2/$TARGET/jev/state.json" ] || [ -f "$WT/.cook2/$TARGET/trial/config.json" ] \
    || grep -qs '"mode": *"trial"' "$WT/.cook2/$TARGET/jev/publication-registration.json" || return 0
  python3 "$SRC/scripts/wfcoc/jev-runner.py" --root "$WT" --target "$TARGET" --probe > "$DIR/jev-status.json"
}

jev_runner_loop() {
  local rc
  JEV_OWNED=1
  while :; do
    python3 "$SRC/scripts/wfcoc/jev-runner.py" --root "$WT" --target "$TARGET" --wait 10 > "$DIR/jev-status.json" 2>> "$DIR/runner.log"
    rc=$?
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
