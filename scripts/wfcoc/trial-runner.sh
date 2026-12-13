# Sourced by scripts/cook2-runner.sh (and its tests). Candidate-branch trial entry of `make wfcoc T=S11-01|S11-02 TRIAL_GRANT=<private grant>`.
# Needs SRC (checkout holding these scripts), MAIN (main checkout), WT (control worktree path, may not exist yet) and TARGET.
# Dormant without WFC_TRIAL_GRANT or a sticky <WT>/.cook2/<target>/trial/config.json (written by trial_runner_register).

# Before the control worktree is created/reused. Sets TRIAL_GRANT and TRIAL_REF (empty when this is no trial). Non-zero = refusal.
trial_runner_start() {
  local cfg=""
  TRIAL_GRANT="" TRIAL_REF=""
  if [ -f "$WT/.cook2/$TARGET/trial/config.json" ]; then
    cfg=$(python3 "$SRC/scripts/wfcoc/jev-trial.py" config --root "$WT" --target "$TARGET" 2>/dev/null) || return 2
  fi
  TRIAL_GRANT=${WFC_TRIAL_GRANT:-$cfg}
  # An explicit WFC_FLOW=0 would clear the sticky wfcoc marker (cook2-runner.sh) and hand the target to the production flow:
  # refuse it BEFORE any marker is touched. A trial never leaves wfcoc by a flag; the owner revokes it deliberately.
  # A trial is registered by its sticky config OR by a mode=trial publication registration (production publication-register can
  # write the latter without the former): either one refuses the flag.
  if [ "${WFC_FLOW:-}" = 0 ] && { [ -n "$TRIAL_GRANT" ] || [ -f "$WT/.cook2/$TARGET/trial/config.json" ] \
      || grep -qs '"mode": *"trial"' "$WT/.cook2/$TARGET/jev/publication-registration.json"; }; then
    echo "cook2-runner: WFC_FLOW=0 is refused for a registered trial ($TARGET): it would return the trial to the production flow; nothing was changed" >&2; return 2
  fi
  if [ -z "$TRIAL_GRANT" ]; then
    if grep -qs '"mode": *"trial"' "$WT/.cook2/$TARGET/jev/publication-registration.json"; then
      echo "cook2-runner: registered trial requires its grant; refusing" >&2; return 2
    fi
    return 0
  fi
  if [ -n "${COOK2_BASE:-}" ]; then
    echo "cook2-runner: a trial takes its base from the trial grant; COOK2_BASE='$COOK2_BASE' is refused (unset it)" >&2; return 2
  fi
  if [ -n "${COOK2_LANE_OF:-}" ]; then
    echo "cook2-runner: a trial runs as a direct task, never as a lane of a shared sprint scheduler" >&2; return 2
  fi
  if [ "${WFC_FLOW:-}" != 1 ] && [ "$(cat "$WT/.cook2/$TARGET/flow" 2>/dev/null)" != wfcoc ]; then
    echo "cook2-runner: a trial runs only through make wfcoc (WFC_FLOW=1)" >&2; return 2
  fi
  TRIAL_REF=$(python3 "$SRC/scripts/wfcoc/jev-trial.py" base --main "$MAIN" --wt "$WT" --target "$TARGET" --grant "$TRIAL_GRANT") || return 2
  if [ -d "$WT" ]; then
    python3 "$SRC/scripts/wfcoc/jev-trial.py" reuse --main "$MAIN" --wt "$WT" --target "$TARGET" --ref "$TRIAL_REF" --grant "$TRIAL_GRANT" >/dev/null || return 2
  fi
}

# After the worktree exists (and an archived planned state was restored into it): validate the full grant against the existing plan.
trial_runner_register() {
  [ -n "$TRIAL_GRANT" ] || return 0
  python3 "$SRC/scripts/wfcoc/jev-trial.py" register --root "$WT" --target "$TARGET" --grant "$TRIAL_GRANT" >/dev/null || return 2
  WFC_TRIAL_BASE=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["base_branch"])' "$WT/.cook2/$TARGET/trial/config.json") || return 2
  export WFC_TRIAL_BASE
}
