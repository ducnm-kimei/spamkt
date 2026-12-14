#!/usr/bin/env bash
# Fixed read-only native task-decision turn. Called only by coordinator.py.
set -euo pipefail
ROOT=${1:?root}; DIR=${2:?run directory}; TARGET=${3:?target}; PACKET=${4:?packet}; SID=${5:-}
PROVIDER=${6:?provider}; MODEL=${7:?model}
SRC=$ROOT
log() { :; }
source "$ROOT/scripts/workflow-stable/oc-backend.sh"
export COOK2_OC_READONLY=1
export COOK2_OC_ORCH_PROVIDER="$PROVIDER" COOK2_OC_ORCH_MODEL="$MODEL"
oc_start "$(<"$PACKET")" "$SID" || exit $?
PID=$(<"$DIR/oc/$SHORT.pid")
wait "$PID"
printf '%s\n' "$SHORT" > "$DIR/native-short"
