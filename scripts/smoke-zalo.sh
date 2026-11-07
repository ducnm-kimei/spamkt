#!/bin/sh
# make smoke-zalo (S2-21d): full-stack Zalo smoke on THIS Compose project, with the gateway's
# file-driven fake SDK (apps/zalo-gateway/src/testing/smoke-zca.ts). Never real Zalo (invariant 10).
#   1. the dev stack (make up) and its migrations (make migrate);
#   2. zalo-gateway recreated in DB mode with ZALO_SCRIPTED_SDK_DIR (dev/test only; the gateway
#      refuses it in production and the runtime image has no fake SDK);
#   3. the driver (apps/api/test/smoke/zalo-smoke.ts, Compose service `smoke`) through Caddy:
#      fresh tenant -> owner login -> connect -> QR -> connected -> inbound -> reply -> sent;
#   4. always: the gateway container is removed (no fake-mode gateway left running).
# Exit codes: 0 passed; 2 refused (project, real gateway running); 3 stack or migrations failed;
# 4 gateway did not start; 10-17 the driver's failing step (zalo-smoke.ts SMOKE_EXIT):
# 10 setup, 11 login, 12 connect, 13 qr, 14 connected, 15 inbound, 16 reply, 17 sent; 1 other.
# On a failure the last gateway and worker log lines (codes, no secrets or text) are printed.
# SMOKE_REPLACE_GATEWAY=1: replace a running real-SDK gateway of this project anyway (its saved
# sessions stay in the database; `make zalo-spike` brings it back).
set -u
COMPOSE=${COMPOSE:-docker compose}
MAKE=${MAKE:-make}
TOOLS_BUILD=${TOOLS_BUILD---build}
SCRIPTED_DIR=/data/scripted-zca

log() { printf 'smoke-zalo: %s\n' "$*"; }
fail() { code=$1; shift; printf 'smoke-zalo: FAILED (exit %s): %s\n' "$code" "$*" >&2; exit "$code"; }

project=$($COMPOSE config 2>/dev/null | sed -n 's/^name: //p')
[ -n "$project" ] || fail 2 "cannot determine the Compose project (docker compose config failed)"
case "$project" in
  spamkt) fail 2 "refusing Compose project 'spamkt' (the owner's stack): set COMPOSE_PROJECT_NAME to a worktree's own project" ;;
esac

# A running gateway of this project without the fake SDK may hold a real (test) Zalo session.
running=$($COMPOSE --profile zalo ps -q zalo-gateway 2>/dev/null)
if [ -n "$running" ] && [ "${SMOKE_REPLACE_GATEWAY:-}" != 1 ]; then
  mode=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$running" 2>/dev/null |
    sed -n 's/^ZALO_SCRIPTED_SDK_DIR=//p')
  [ -n "$mode" ] || fail 2 "a real-SDK zalo-gateway is running in project '$project' (set SMOKE_REPLACE_GATEWAY=1 to replace it)"
fi

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    printf 'smoke-zalo: last gateway / worker log lines:\n' >&2
    $COMPOSE --profile zalo logs --no-color --tail 30 zalo-gateway worker >&2 2>/dev/null || true
  fi
  $COMPOSE --profile zalo rm -sf zalo-gateway >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

log "project $project: starting the dev stack"
$COMPOSE up -d --build --wait --renew-anon-volumes || fail 3 "make up failed"
$MAKE --no-print-directory migrate TOOLS_BUILD="$TOOLS_BUILD" >/dev/null || fail 3 "make migrate failed"

log "gateway in DB mode with the fake SDK ($SCRIPTED_DIR)"
ZALO_SCRIPTED_SDK_DIR=$SCRIPTED_DIR ZALO_ACCOUNTS= ZALO_CREDENTIALS_KEY_HOST_FILE= \
  $COMPOSE --profile zalo up -d --build --wait --force-recreate zalo-gateway ||
  fail 4 "zalo-gateway did not start"

log "driver: the real HTTP API through Caddy"
$COMPOSE --profile smoke run --rm $TOOLS_BUILD smoke
exit $?
