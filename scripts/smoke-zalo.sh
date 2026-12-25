#!/bin/sh
# make smoke-zalo (S2-21d): full-stack Zalo smoke on THIS Compose project, with the gateway's
# file-driven fake SDK (apps/zalo-gateway/src/testing/smoke-zca.ts). Never real Zalo (invariant 10).
#   1. the stack (dev images by default, built runtime images with SMOKE_STACK=runtime: below) and its migrations;
#   2. zalo-gateway recreated in DB mode with ZALO_SCRIPTED_SDK_DIR (dev/test only; the gateway
#      refuses it in production and the runtime image has no fake SDK);
#   3. the driver (apps/api/test/smoke/zalo-smoke.ts) in the `tools` service (DEV database, Redis DB 0,
#      the gateway volume at /zalodata) through Caddy, its tenant alone allowlisted for the fake:
#      fresh tenant -> owner login -> connect -> QR -> connected -> inbound -> reply -> sent ->
#      profile (S15-09e: the fake SDK's profiles.json gives the inbound uid a synthetic phone) ->
#      lookup (S11-01c: the core's phone lookup, answered from the fake SDK's lookups.json);
#   4. always: the gateway container is removed (no fake-mode gateway left running).
# Exit codes: 0 passed; 2 refused (project, real gateway running); 3 stack or migrations failed;
# 4 gateway/worker did not start; 10-19 the driver's failing step (zalo-smoke.ts SMOKE_EXIT):
# 10 setup, 11 login, 12 connect, 13 qr, 14 connected, 15 inbound, 16 reply, 17 sent,
# 18 profile, 19 lookup (both smoke mode only), 100 account (smoke mode only), 101 a gateway/worker/api
# log line holds a portal verification code; 1 other.
# On a failure the last gateway and worker log lines (codes, no secrets or text) are printed.
# --e2e (make e2e-zalo, S2-22a): steps 1-2 alike, then the driver does only `setup` (SMOKE_MODE=e2e-setup:
#   fresh tenant, allowlist, a one-time handoff file on the gateway volume) and the Playwright spec
#   (scripts/e2e-zalo/, Compose service `e2e-zalo`) drives the UI through Caddy: login -> connect ->
#   QR -> connected -> inbound -> reply -> sent. The same exit codes: 10 setup (driver), 11-17 the
#   step of the first `e2e-zalo: FAILED at <step>` line, 1 anything else.
#   S34-04a: the S2 spec also opens conversations from a profile and from a phone lookup: 105-107.
#   S3-20h (plan D5, D6, D8, D9): before any setup the dev `worker` is stopped and a test-only e2e
#   worker (`${project}-e2e-worker`: `docker compose run` of the same service and image running
#   apps/api/test/smoke/e2e-push-worker.ts) takes its place: the production worker options plus a
#   PushTransport that records each delivery (conversation, kind, endpoint hash; never the payload)
#   to a per-run file on the gateway volume; no push service is ever called and no production flag
#   exists for it. Then the driver also runs SMOKE_MODE=e2e-setup-s3 (fresh tenant, connected fake
#   account, Sale A, Sale B, a manager, Sale A's one synthetic device) and the S3 spec
#   (scripts/e2e-zalo/s3-inbox-flow.spec.mjs) runs next to the S2 one: s3-login -> s3-queue (one
#   push) -> s3-reply -> s3-autoassign -> s3-transfer -> s3-mention -> s3-profile -> s3-push.
#   S4-16f: then the driver runs SMOKE_MODE=e2e-setup-s4 (a separate fresh tenant with booking
#   fixtures and a handoff), then the S4 booking main-flow spec runs after S3.
#   Exit codes: 4 also "e2e worker did not start"; 20 the S3 setup (driver); 21 s3-login,
#   22 s3-queue, 23 s3-reply, 24 s3-autoassign, 25 s3-transfer, 26 s3-mention, 27 s3-profile,
#   28 s3-push; 30 the S4 driver setup; 31 s4-link (including bad handoff), 32 s4-hold, 33 s4-pending,
#   34 s4-approve, 35 s4-sent, 36 s4-ktv, 37 s4-done, 38 s4-propose, 39 s4-confirm.
#   S18-12a: s4-exact 81, s4-overlap 82.
#   S5-13d: then the driver runs SMOKE_MODE=e2e-setup-s5 (a fresh tenant with schedule fixtures, no Zalo
#   account) and the S5 schedule spec runs last: 40 the S5 driver setup; 41 s5-login, 42 s5-move,
#   43 s5-refuse, 44 s5-conflict, 45 s5-own, 46 s5-noapprove. The paths of --e2e-paths include the
#   work-schedule UI (components/lib shifts, app lich-lam-viec).
#   S5-16e: then SMOKE_MODE=e2e-setup-s5b (leave, shifts and booking link fixtures): 50 the S5b driver
#   setup; 51-57 s5b-roster, s5b-enable, s5b-customer, s5b-leave, s5b-approve, s5b-affected, s5b-myday.
#   S6-15f: then SMOKE_MODE=e2e-setup-s6 (campaign plan, staff and an assigned customer thread):
#   60 the S6 driver setup; S6-15g campaign browser flow: 61 s6-login, 62 s6-segment,
#   63 s6-campaign, 64 s6-approve, 65 s6-send, 66 s6-reply, 67 s6-stop, 68 s6-label.
#   S7-20c: 70 S7 setup; 71 s7-login, 72 s7-campaign, 73 s7-approve, 74 s7-complete,
#   75 s7-send, 76 s7-reply, 77 s7-import, 78 s7-export; 79 advance watcher, 80 XLSX verify.
#   S8: 90 S8 setup; 91-99 the s8-* inventory steps; S30-05c: 100 s8-walkin.
#   S12-06a: 110 S12 setup; S12-06b: 111 s12-login, 112 s12-push-optin, 113 s12-book, 114 s12-pending,
#   115 s12-approve, 116 s12-status, 117 s12-notice, 118 s12-push, 119 s12-deeplink (customer app spec);
#   S12-06c: 120 s12-propose, 121 s12-nonotice, 122 s12-reject, 123 s12-token.
#   Always afterwards: handoffs and the push record removed, the e2e worker removed and the dev
#   worker started again (also after a failure, with the e2e worker's last log lines printed: codes,
#   no secrets).
# --e2e-paths prints the paths (ERE) whose change needs the browser e2e; --seams the Zalo seams.
# SMOKE_REPLACE_GATEWAY=1: replace a running real-SDK gateway of this project anyway (its saved
# sessions stay in the database; `make zalo-spike` brings it back).
set -u
COMPOSE=${COMPOSE:-docker compose}
MAKE=${MAKE:-make}
TOOLS_BUILD=${TOOLS_BUILD---build}
SCRIPTED_DIR=/data/scripted-zca
# The Zalo seams (one source of truth): cook2 verify.sh runs this smoke when a phase's diff matches.
SEAMS='^(apps/zalo-gateway/|apps/api/src/modules/(campaign|channel|chat)/|apps/api/src/platform/queue/worker\.module\.ts$|packages/shared/src/(messaging|zalo-streams|channel-accounts)\.ts$)'
if [ "${1:-}" = --seams ]; then printf '%s\n' "$SEAMS"; exit 0; fi
# The UI of the Zalo flow and the e2e itself (one source of truth for cook2 verify.sh).
E2E_PATHS='^(apps/web/(components/(channel|inbox|appointments|public-booking|settings/booking|settings/shifts|shifts|my-day|campaign|customers)/|lib/(channel|inbox|appointments|public-booking|booking|shift|shifts|my-day|campaign|customers)/|app/(\(main\)/\(app\)/(hop-chat|lich-hen|lich-lam-viec|lich-cua-toi|campaign|khach-hang|cai-dat/(kenh-zalo|dat-lich|ca-lam|campaign))|dat-lich)/|messages/vi\.json$)|apps/customer-web/(app|components|lib)/|apps/customer-web/messages/vi\.json$|scripts/e2e-zalo/|deploy/docker/e2e-zalo\.Dockerfile$)'
if [ "${1:-}" = --e2e-paths ]; then printf '%s\n' "$E2E_PATHS"; exit 0; fi
E2E=
case "${1:-}" in
  '') ;;
  --e2e) E2E=1 ;;
  *) printf 'smoke-zalo: unknown option %s (--e2e, --e2e-paths, --seams)\n' "$1" >&2; exit 2 ;;
esac

log() { printf 'smoke-zalo: %s\n' "$*"; }
fail() { code=$1; shift; printf 'smoke-zalo: FAILED (exit %s): %s\n' "$code" "$*" >&2; exit "$code"; }

# Which stack (owner decision 08/12/2026): `runtime` runs api, worker, web and customer-web
# from their built production images (compose.e2e-runtime.yaml: compiled code, `next start`, no
# watchers, NODE_ENV=development for the dev keys); `dev` runs the dev images with --watch / `next dev`
# as before. The gateway keeps its dev image (fake SDK) either way; the e2e recording worker runs on the
# dev-image `worker-src`. The files are chained through COMPOSE_FILE (never `-f`, which would drop the
# caller's COMPOSE_FILE: local CI's fast-postgres override, a worktree's compose.push.yaml), read from
# the environment or this checkout's .env, compose.yaml when neither sets it. After a runtime run the
# project keeps running the runtime images: the next `make up` brings the dev images back.
STACK_FILES=${COMPOSE_FILE:-$(sed -n 's/^COMPOSE_FILE=//p' .env 2>/dev/null | tail -n 1)}
STACK_FILES=${STACK_FILES:-compose.yaml}
# Default dev (owner decision 09/12/2026, docs/plan/workflow/resource-diet.md: `next build` only when the sprint gate
# builds the images): verify.sh's per-phase smoke and e2e keep the dev stack, no image build per phase. The sprint gate
# (cook-local-ci.sh) sets SMOKE_STACK=runtime right after build-images. --e2e on runtime: PR #1580 saw 3 of 10 red.
SMOKE_STACK=${SMOKE_STACK:-dev}
case "$SMOKE_STACK" in
  runtime) STACK_FILES="$STACK_FILES:compose.e2e-runtime.yaml"; WORKER_SRC=worker-src ;;
  dev) WORKER_SRC=worker ;;
  *) fail 2 "SMOKE_STACK must be runtime or dev, got '$SMOKE_STACK'" ;;
esac
COMPOSE_FILE=$STACK_FILES
export COMPOSE COMPOSE_FILE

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

E2E_OUT=
E2E_COMPOSE_OVERRIDE=
E2E_VAPID_KEY_FILE=
HANDOFF=
S3_HANDOFF=
S4_HANDOFF=
S5_HANDOFF=
S5B_HANDOFF=
S6_HANDOFF=
S7_HANDOFF=
S8_HANDOFF=
S12_HANDOFF=
S7_WATCHER_PID=
S7_ADVANCE_CONTAINER="${project}-s7-advance"
RECORD=
E2E_WORKER="${project}-e2e-worker"
WORKER_SWAPPED=
cleanup() {
  status=$?
  if [ -n "$S7_WATCHER_PID" ]; then
    kill "$S7_WATCHER_PID" >/dev/null 2>&1 || true
    wait "$S7_WATCHER_PID" 2>/dev/null || true
    docker rm -f "$S7_ADVANCE_CONTAINER" >/dev/null 2>&1 || true
  fi
  [ -z "$E2E_OUT" ] || rm -f "$E2E_OUT"
  if [ "$status" -ne 0 ]; then
    printf 'smoke-zalo: last gateway / worker log lines:\n' >&2
    $COMPOSE --profile zalo logs --no-color --tail 30 zalo-gateway worker >&2 2>/dev/null || true
    if [ -n "$WORKER_SWAPPED" ]; then
      printf 'smoke-zalo: last e2e worker log lines:\n' >&2
      docker logs --tail 30 "$E2E_WORKER" >&2 2>/dev/null || true
    fi
  fi
  if [ -n "$WORKER_SWAPPED" ]; then
    # The test-only worker goes, handoffs and push records go, the dev worker
    # comes back: whatever happened above.
    docker rm -f "$E2E_WORKER" >/dev/null 2>&1 || true
    $COMPOSE run --rm --no-deps -v "${project}_zalodata:/zalodata" --entrypoint rm "$WORKER_SRC" \
      -f "$HANDOFF" "$HANDOFF.tmp" "$S3_HANDOFF" "$S3_HANDOFF.tmp" \
      "$S4_HANDOFF" "$S4_HANDOFF.tmp" "$S5_HANDOFF" "$S5_HANDOFF.tmp" "$S5B_HANDOFF" "$S5B_HANDOFF.tmp" \
      "$S6_HANDOFF" "$S6_HANDOFF.tmp" "$S7_HANDOFF" "$S7_HANDOFF.tmp" \
      "$S8_HANDOFF" "$S8_HANDOFF.tmp" \
      "$S12_HANDOFF" "$S12_HANDOFF.tmp" \
      "${S7_HANDOFF%.json}-import.xlsx" "${S7_HANDOFF%.json}-import.xlsx.tmp" \
      "${S7_HANDOFF%.json}-export.xlsx" "${S7_HANDOFF%.json}-export.xlsx.tmp" \
      "${S7_HANDOFF%.json}-advance.req" "${S7_HANDOFF%.json}-advance.req.tmp" \
      "${S7_HANDOFF%.json}-advance.done" "${S7_HANDOFF%.json}-advance.done.tmp" \
      "$RECORD" "$RECORD.ready" >/dev/null 2>&1 || true
    $COMPOSE up -d worker >/dev/null 2>&1 ||
      printf 'smoke-zalo: could not start the dev worker again (make up)\n' >&2
  fi
  $COMPOSE --profile zalo rm -sf zalo-gateway >/dev/null 2>&1 || true
  if [ -n "$E2E_COMPOSE_OVERRIDE" ]; then
    rm -f "$E2E_COMPOSE_OVERRIDE" "$E2E_VAPID_KEY_FILE"
    E2E_COMPOSE_OVERRIDE=
    E2E_VAPID_KEY_FILE=
    COMPOSE_FILE=$STACK_FILES
    $COMPOSE up -d --no-deps --wait --force-recreate api >/dev/null 2>&1 ||
      printf 'smoke-zalo: could not restore API with base Compose configuration\n' >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

if [ -n "$E2E" ]; then
  E2E_COMPOSE_OVERRIDE=$(mktemp "${TMPDIR:-/tmp}/e2e-zalo-compose.XXXXXX") || fail 1 "cannot create a temporary Compose override"
  # Throwaway TEST-ONLY VAPID key pair (never a real one): the customer app shows "Bật thông báo" only
  # when the API has push configured.
  E2E_VAPID_KEY_FILE=$(mktemp "${TMPDIR:-/tmp}/e2e-zalo-vapid.XXXXXX") || fail 1 "cannot create a temporary VAPID key file"
  chmod 600 "$E2E_VAPID_KEY_FILE"
  printf '%s' 'IyomgWWWVKBcSt-BzePiNTOKDIk-8b6fTLhYMo2gfe8' >"$E2E_VAPID_KEY_FILE" ||
    fail 1 "cannot write the temporary VAPID key file"
  # Signed download URLs must use the endpoint reachable from the browser container.
  {
    printf '%s\n' 'services:' '  api:' '    environment:' '      STORAGE_PUBLIC_ENDPOINT: http://minio:9000'
    printf '%s\n' '      PUSH_VAPID_PUBLIC_KEY: BI_4cUUNgH72D-CHe75LwV_zSfnt0pLa8luQjF3N-ZqhpRPLcl3n4yUwZuEwY9h9zOtIh8nwdQCgFFO6VD2JMOc'
    printf '%s\n' '      PUSH_VAPID_SUBJECT: mailto:e2e@spamkt.vn' '      PUSH_VAPID_PRIVATE_KEY_FILE: /run/secrets/e2e_push_vapid_key'
    printf '%s\n' '    secrets: [e2e_push_vapid_key]' 'secrets:' '  e2e_push_vapid_key:'
    printf '%s\n' "    file: $E2E_VAPID_KEY_FILE"
  } >"$E2E_COMPOSE_OVERRIDE" || fail 1 "cannot write the temporary Compose override"
  COMPOSE_FILE="$STACK_FILES:$E2E_COMPOSE_OVERRIDE"
  export COMPOSE_FILE
fi

log "project $project: starting the $SMOKE_STACK stack (builds the images)"
$COMPOSE up -d --build --wait --renew-anon-volumes || fail 3 "make up failed"
if [ -n "$E2E" ]; then
  $COMPOSE up -d --no-deps --wait --force-recreate api || fail 3 "e2e API recreation failed"
fi
$MAKE --no-print-directory migrate TOOLS_BUILD="$TOOLS_BUILD" >/dev/null || fail 3 "make migrate failed"

log "gateway in DB mode with the fake SDK ($SCRIPTED_DIR)"
ZALO_SCRIPTED_SDK_DIR=$SCRIPTED_DIR ZALO_ACCOUNTS= ZALO_CREDENTIALS_KEY_HOST_FILE= \
  $COMPOSE --profile zalo up -d --build --wait --force-recreate zalo-gateway ||
  fail 4 "zalo-gateway did not start"

# The driver in the tools service; extra `-e` options (the e2e setup mode) come as arguments.
driver() {
  $COMPOSE run --rm $TOOLS_BUILD -v "${project}_zalodata:/zalodata" \
    -e DB_NAME=spamkt -e REDIS_DB=0 -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    -e SMOKE_API_HOST=caddy -e SMOKE_API_PORT=80 -e SMOKE_CONTROL_DIR=/zalodata/scripted-zca \
    -e SMOKE_STEP_TIMEOUT_S="${SMOKE_STEP_TIMEOUT_S:-60}" "$@" \
    tools sh -c 'cd apps/api && exec node --conditions=@spamkt/source --import @swc-node/register/esm-register test/smoke/zalo-smoke.ts'
}

if [ -z "$E2E" ]; then
  log "driver: the real HTTP API through Caddy"
  rc=0
  driver || rc=$?
  [ "$rc" -eq 0 ] || exit "$rc"
  # S11-08c: no log may hold a portal verification code. Anchored on the message text on purpose
  # (a bare 6-digit needle would match timestamps).
  if $COMPOSE --profile zalo logs --no-color zalo-gateway worker api 2>&1 |
    grep -Eq 'xác minh tài khoản khách hàng của bạn là [0-9]{6}'; then
    fail 101 "a log holds a portal verification code"
  fi
  exit 0
fi

RUN_ID="$(date +%s)-$$"
HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID.json
S3_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s3.json
S4_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s4.json
S5_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s5.json
S5B_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s5b.json
S6_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s6.json
S7_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s7.json
S8_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s8.json
S12_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s12.json
RECORD=/zalodata/scripted-zca/e2e/push-$RUN_ID.jsonl

# S3-20h (D8, D9): the recording e2e worker replaces the dev worker before any device exists.
log "e2e worker: the dev worker stopped, a test-only worker with a recording push transport"
WORKER_SWAPPED=1
$COMPOSE stop worker >/dev/null 2>&1 || fail 4 "e2e worker did not start (cannot stop the dev worker)"
docker rm -f "$E2E_WORKER" >/dev/null 2>&1 || true # a leftover of an interrupted run
$COMPOSE run -d --rm --build --no-deps --name "$E2E_WORKER" -v "${project}_zalodata:/zalodata" \
  -e E2E_PUSH_RECORD="$RECORD" "$WORKER_SRC" \
  node --conditions=@spamkt/source --import @swc-node/register/esm-register \
  test/smoke/e2e-push-worker.ts >/dev/null || fail 4 "e2e worker did not start"
waited=0
until docker exec "$E2E_WORKER" test -f "$RECORD.ready" >/dev/null 2>&1; do
  [ "$waited" -lt "${SMOKE_STEP_TIMEOUT_S:-60}" ] || fail 4 "e2e worker did not start"
  # The container is gone (refused or crashed): no point waiting for the timeout.
  [ -n "$(docker ps -q --filter "name=^${E2E_WORKER}\$")" ] || fail 4 "e2e worker did not start"
  sleep 1 # a bounded poll of the ready file, not a fixed wait
  waited=$((waited + 1))
done

log "e2e setup: a fresh tenant through the driver"
driver -e SMOKE_MODE=e2e-setup -e SMOKE_HANDOFF="$HANDOFF"
rc=$?
[ "$rc" -eq 0 ] || fail "$rc" "e2e step setup"

log "e2e setup S3: a fresh tenant, its staff and Sale A's synthetic device through the driver"
driver -e SMOKE_MODE=e2e-setup-s3 -e SMOKE_HANDOFF="$S3_HANDOFF"
rc=$?
[ "$rc" -eq 0 ] || fail 20 "e2e step s3-setup"

log "e2e setup S4: a fresh tenant and booking flow fixtures through the driver"
driver -e SMOKE_MODE=e2e-setup-s4 -e SMOKE_HANDOFF="$S4_HANDOFF"
rc=$?
if [ "$rc" -ne 0 ]; then
  # No browser spec has run yet: consume S3's handoff through its existing finally cleanup.
  $COMPOSE run --rm --build --no-deps -e E2E_S3_CLEANUP_ONLY=1 \
    -e E2E_S3_HANDOFF="$S3_HANDOFF" \
    -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    e2e-zalo s3-inbox-flow.spec.mjs || log "S3 cleanup failed after S4 setup failure"
  fail 30 "e2e step s4-setup"
fi

log "e2e setup S5: a fresh tenant with schedule fixtures (no Zalo account) through the driver"
driver -e SMOKE_MODE=e2e-setup-s5 -e SMOKE_HANDOFF="$S5_HANDOFF"
rc=$?
if [ "$rc" -ne 0 ]; then
  # No browser spec has run yet: consume S3's handoff through its existing finally cleanup.
  $COMPOSE run --rm --build --no-deps -e E2E_S3_CLEANUP_ONLY=1 \
    -e E2E_S3_HANDOFF="$S3_HANDOFF" \
    -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    e2e-zalo s3-inbox-flow.spec.mjs || log "S3 cleanup failed after S5 setup failure"
  fail 40 "e2e step s5-setup"
fi

log "e2e setup S5b: a fresh tenant with leave, shifts and booking link fixtures through the driver"
driver -e SMOKE_MODE=e2e-setup-s5b -e SMOKE_HANDOFF="$S5B_HANDOFF"
rc=$?
if [ "$rc" -ne 0 ]; then
  # No browser spec has run yet: consume S3's handoff through its existing finally cleanup.
  $COMPOSE run --rm --build --no-deps -e E2E_S3_CLEANUP_ONLY=1 \
    -e E2E_S3_HANDOFF="$S3_HANDOFF" \
    -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    e2e-zalo s3-inbox-flow.spec.mjs || log "S3 cleanup failed after S5b setup failure"
  fail 50 "e2e step s5b-setup"
fi

log "e2e setup S6: a fresh tenant with campaign fixtures through the driver"
driver -e SMOKE_MODE=e2e-setup-s6 -e SMOKE_HANDOFF="$S6_HANDOFF"
rc=$?
if [ "$rc" -ne 0 ]; then
  # No browser spec has run yet: consume S3's handoff through its existing finally cleanup.
  $COMPOSE run --rm --build --no-deps -e E2E_S3_CLEANUP_ONLY=1 \
    -e E2E_S3_HANDOFF="$S3_HANDOFF" \
    -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    e2e-zalo s3-inbox-flow.spec.mjs || log "S3 cleanup failed after S6 setup failure"
  fail 60 "e2e step s6-setup"
fi

log "e2e setup S7: a fresh tenant with continuous campaign and customer import fixtures"
driver -e SMOKE_MODE=e2e-setup-s7 -e SMOKE_HANDOFF="$S7_HANDOFF"
rc=$?
if [ "$rc" -ne 0 ]; then
  $COMPOSE run --rm --build --no-deps -e E2E_S3_CLEANUP_ONLY=1 \
    -e E2E_S3_HANDOFF="$S3_HANDOFF" \
    -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    e2e-zalo s3-inbox-flow.spec.mjs || log "S3 cleanup failed after S7 setup failure"
  fail 70 "e2e step s7-setup"
fi
driver --name "$S7_ADVANCE_CONTAINER" -e SMOKE_MODE=e2e-advance-s7 -e SMOKE_HANDOFF="$S7_HANDOFF" \
  -e E2E_STEP_TIMEOUT_S="${E2E_STEP_TIMEOUT_S:-${SMOKE_STEP_TIMEOUT_S:-60}}" &
S7_WATCHER_PID=$!

log "e2e setup S8: a fresh inventory tenant and assigned in-progress appointment"
driver -e SMOKE_MODE=e2e-setup-s8 -e SMOKE_HANDOFF="$S8_HANDOFF"
rc=$?
if [ "$rc" -ne 0 ]; then
  $COMPOSE run --rm --build --no-deps -e E2E_S3_CLEANUP_ONLY=1 \
    -e E2E_S3_HANDOFF="$S3_HANDOFF" \
    -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    e2e-zalo s3-inbox-flow.spec.mjs || log "S3 cleanup failed after S8 setup failure"
  fail 90 "e2e step s8-setup"
fi

log "e2e setup S12: a fresh customer-app tenant, branch 2 without a Zalo account, two customer phones"
driver -e SMOKE_MODE=e2e-setup-s12 -e SMOKE_HANDOFF="$S12_HANDOFF"
rc=$?
if [ "$rc" -ne 0 ]; then
  $COMPOSE run --rm --build --no-deps -e E2E_S3_CLEANUP_ONLY=1 \
    -e E2E_S3_HANDOFF="$S3_HANDOFF" \
    -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" \
    e2e-zalo s3-inbox-flow.spec.mjs || log "S3 cleanup failed after S12 setup failure"
  fail 110 "e2e step s12-setup"
fi

log "e2e: the browser through Caddy (scripts/e2e-zalo/)"
E2E_OUT=$(mktemp "${TMPDIR:-/tmp}/e2e-zalo.XXXXXX") || fail 1 "cannot create a temporary file"
$COMPOSE run --rm --build --no-deps -e E2E_HANDOFF="$HANDOFF" \
  -e E2E_S3_HANDOFF="$S3_HANDOFF" -e E2E_S4_HANDOFF="$S4_HANDOFF" -e E2E_S5_HANDOFF="$S5_HANDOFF" -e E2E_S5B_HANDOFF="$S5B_HANDOFF" \
  -e E2E_S6_HANDOFF="$S6_HANDOFF" \
  -e E2E_S7_HANDOFF="$S7_HANDOFF" \
  -e E2E_S8_HANDOFF="$S8_HANDOFF" \
  -e E2E_S12_HANDOFF="$S12_HANDOFF" \
  -e E2E_PUSH_RECORD="$RECORD" \
  -e E2E_STEP_TIMEOUT_S="${E2E_STEP_TIMEOUT_S:-${SMOKE_STEP_TIMEOUT_S:-60}}" \
  -e TENANT_ROOT_DOMAIN="${TENANT_ROOT_DOMAIN:-spa.localhost}" e2e-zalo \
  zalo-connect-reply.spec.mjs s3-inbox-flow.spec.mjs s4-booking-flow.spec.mjs \
  s5-schedule-flow.spec.mjs s5-leave-flow.spec.mjs s6-campaign-flow.spec.mjs \
  s7-campaign-flow.spec.mjs s7-customer-flow.spec.mjs s8-inventory-flow.spec.mjs \
  s12-customer-booking.spec.mjs >"$E2E_OUT" 2>&1
rc=$?
cat "$E2E_OUT"
if [ "$rc" -eq 0 ]; then
  wait "$S7_WATCHER_PID" || fail 79 "e2e step s7-advance"
  driver -e SMOKE_MODE=e2e-verify-s7 -e SMOKE_HANDOFF="$S7_HANDOFF" || fail 80 "e2e step s7-verify"
  log "e2e PASSED"
  exit 0
fi
step=$(sed -n 's/^e2e-zalo: FAILED at \([a-z][a-z0-9-]*\)[[:space:]]*$/\1/p' "$E2E_OUT" | sed -n '1p')
case "$step" in
  login) code=11 ;;
  connect) code=12 ;;
  qr) code=13 ;;
  connected) code=14 ;;
  inbound) code=15 ;;
  reply) code=16 ;;
  sent) code=17 ;;
  profile) code=18 ;;
  s34-profile) code=105 ;;
  s34-find) code=106 ;;
  s34-reply) code=107 ;;
  s3-login) code=21 ;;
  s3-queue) code=22 ;;
  s3-reply) code=23 ;;
  s3-autoassign) code=24 ;;
  s3-transfer) code=25 ;;
  s3-mention) code=26 ;;
  s3-profile) code=27 ;;
  s3-push) code=28 ;;
  s4-setup) code=30 ;;
  s4-link) code=31 ;;
  s4-hold) code=32 ;;
  s4-pending) code=33 ;;
  s4-approve) code=34 ;;
  s4-sent) code=35 ;;
  s4-ktv) code=36 ;;
  s4-done) code=37 ;;
  s4-propose) code=38 ;;
  s4-confirm) code=39 ;;
  s4-exact) code=81 ;;
  s4-overlap) code=82 ;;
  s5-setup) code=40 ;;
  s5-login) code=41 ;;
  s5-move) code=42 ;;
  s5-refuse) code=43 ;;
  s5-conflict) code=44 ;;
  s5-own) code=45 ;;
  s5-noapprove) code=46 ;;
  s5b-setup) code=50 ;;
  s5b-roster) code=51 ;;
  s5b-enable) code=52 ;;
  s5b-customer) code=53 ;;
  s5b-leave) code=54 ;;
  s5b-approve) code=55 ;;
  s5b-affected) code=56 ;;
  s5b-myday) code=57 ;;
  s6-setup) code=60 ;;
  s6-login) code=61 ;;
  s6-segment) code=62 ;;
  s6-campaign) code=63 ;;
  s6-approve) code=64 ;;
  s6-send) code=65 ;;
  s6-reply) code=66 ;;
  s6-stop) code=67 ;;
  s6-label) code=68 ;;
  s7-setup) code=70 ;;
  s7-login) code=71 ;;
  s7-campaign) code=72 ;;
  s7-approve) code=73 ;;
  s7-complete) code=74 ;;
  s7-send) code=75 ;;
  s7-reply) code=76 ;;
  s7-import) code=77 ;;
  s7-export) code=78 ;;
  s7-advance) code=79 ;;
  s7-verify) code=80 ;;
  s8-setup) code=90 ;;
  s8-login) code=91 ;;
  s8-product) code=92 ;;
  s8-norm) code=93 ;;
  s8-order) code=94 ;;
  s8-receive) code=95 ;;
  s8-extra) code=96 ;;
  s8-complete) code=97 ;;
  s8-dashboard) code=98 ;;
  s8-navigation) code=99 ;;
  s8-walkin) code=100 ;;
  s12-setup) code=110 ;;
  s12-login) code=111 ;;
  s12-push-optin) code=112 ;;
  s12-book) code=113 ;;
  s12-pending) code=114 ;;
  s12-approve) code=115 ;;
  s12-status) code=116 ;;
  s12-notice) code=117 ;;
  s12-push) code=118 ;;
  s12-deeplink) code=119 ;;
  s12-propose) code=120 ;;
  s12-nonotice) code=121 ;;
  s12-reject) code=122 ;;
  s12-token) code=123 ;;
  *) code=1 step="${step:-unknown}" ;;
esac
fail "$code" "e2e step $step"
