#!/bin/sh
# make e2e-khach (S10-26a): browser e2e of the PUBLIC customer app (/khach/) on THIS Compose project.
# No login: a visitor sees the published branch and service, opens deep links, never sees another
# tenant's data, and cannot switch tenant with spaId / tenantId / x-tenant-id. No real Zalo.
#   1. the stack (`up --build --wait`) and its migrations, then (S24-04a) the zalo-gateway with the FAKE
#      SDK (never a real Zalo session), started BEFORE any driver so it is the first container to mount
#      the zalodata volume (its /data is node-owned), as in smoke-zalo.sh;
#   2. the driver (apps/api/test/smoke/portal-e2e.ts, `tools` service) creates tenants A and B plus
#      three closed ones (app switched off, plan without the customer app, suspended) through the real
#      provisioning + HTTP API and leaves a handoff file on the zalodata volume;
#   3. one `e2e-zalo` run (`--workers=1`) of the Playwright specs scripts/e2e-khach/public.spec.mjs,
#      sw.spec.mjs (staff and customer service workers side by side), closed.spec.mjs (the three
#      closed states answer alike) and brand.spec.mjs (BRAND_PHASE=before: favicon and manifest icon
#      of each spa) against Caddy. The specs only read the handoff; the EXIT trap removes it;
#   4. the driver again (PORTAL_STEP=logo): spa A changes its logo, old logo and icon set must be
#      gone from storage, B's untouched; then a second browser run of brand.spec.mjs
#      (BRAND_PHASE=after): A's icons changed, B's did not.
#   5. (S24-04a) the driver `e2e-setup-s24`, which builds the S24 data (two Zalo accounts, customers,
#      staff). The EXIT trap removes the gateway and the control files.
#   6. (S24-04d) the S24 API scenarios and, before the isolation checks, the browser spec
#      portal-code.spec.mjs (help text when the lookup quota is spent, Sale / Manager sending codes, audit).
#   7. (S25-08b) retail API step: the driver `e2e-setup-s25` (two tenants with owner, branch, warehouse,
#      customer), then `e2e-run-s25` (stock in, sell, pay, revenue report, cancel, reverse, tenant
#      isolation). No Zalo account is needed; the EXIT trap removes its handoff too.
# Exit codes: 0 passed; 2 refused (project unknown, the owner's `spamkt`, or a real-SDK zalo-gateway
# running in the project); 3 stack or migrations failed; 4 the fake-SDK gateway did not start;
# 10 driver setup failed; 11 the browser spec failed; 12 the S24 driver setup failed; 13 the S24 API scenarios failed; 14 the S24 browser spec failed; 15 the S24 isolation/leak checks failed; 16 the S25 retail driver setup failed; 17 the S25 retail scenarios failed;
# 101 a service log holds a portal verification code; 1 anything else.
set -u
# The S24 scenarios connect two Zalo accounts (A1, A2) on one branch; the API default is 1.
export CHANNEL_ACCOUNTS_PER_BRANCH=${CHANNEL_ACCOUNTS_PER_BRANCH:-2}
COMPOSE=${COMPOSE:-docker compose}
DOCKER=${DOCKER:-docker}
MAKE=${MAKE:-make}
TOOLS_BUILD=${TOOLS_BUILD---build}
ROOT_DOMAIN=${TENANT_ROOT_DOMAIN:-spa.localhost}
SCRIPTED_DIR=/data/scripted-zca
S24_HANDOFF=/zalodata/scripted-zca/e2e/khach-$(date +%s)-$$-s24.json
S25_HANDOFF=/zalodata/scripted-zca/e2e/khach-$(date +%s)-$$-s25.json

log() { printf 'e2e-khach: %s\n' "$*"; }
fail() { code=$1; shift; printf 'e2e-khach: FAILED (exit %s): %s\n' "$code" "$*" >&2; exit "$code"; }

project=$($COMPOSE config 2>/dev/null | sed -n 's/^name: //p')
[ -n "$project" ] || fail 2 "cannot determine the Compose project (docker compose config failed)"
case "$project" in
  spamkt) fail 2 "refusing Compose project 'spamkt' (the owner's stack): set COMPOSE_PROJECT_NAME to a worktree's own project" ;;
esac

# A running gateway of this project without the fake SDK may hold a real (test) Zalo session.
running=$($COMPOSE --profile zalo ps -q zalo-gateway 2>/dev/null)
if [ -n "$running" ]; then
  mode=$($DOCKER inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$running" 2>/dev/null |
    sed -n 's/^ZALO_SCRIPTED_SDK_DIR=//p')
  [ -n "$mode" ] || fail 2 "a real-SDK zalo-gateway is running in project '$project'"
fi

HANDOFF=/zalodata/e2e-khach/$(date +%s)-$$.json
cleanup() {
  status=$?
  $COMPOSE --profile zalo rm -sf zalo-gateway >/dev/null 2>&1 || true
  $COMPOSE run --rm --no-deps -v "${project}_zalodata:/zalodata" --entrypoint rm e2e-zalo \
    -f "$HANDOFF" "$HANDOFF.tmp" "$HANDOFF.owner" "$HANDOFF.brand" \
    "$S24_HANDOFF" "$S24_HANDOFF.tmp" "$S25_HANDOFF" "$S25_HANDOFF.tmp" >/dev/null 2>&1 || true
  $COMPOSE run --rm --no-deps -v "${project}_zalodata:/zalodata" --entrypoint sh e2e-zalo \
    -c 'rm -f /zalodata/scripted-zca/*/portal-codes.jsonl /zalodata/scripted-zca/*/lookups.json /zalodata/scripted-zca/*/profiles.json' \
    >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

log "project $project: starting the stack (builds the images)"
$COMPOSE up -d --build --wait --renew-anon-volumes || fail 3 "stack failed to start"
$MAKE --no-print-directory migrate TOOLS_BUILD="$TOOLS_BUILD" >/dev/null || fail 3 "make migrate failed"

log "gateway with the fake SDK ($SCRIPTED_DIR)"
ZALO_SCRIPTED_SDK_DIR=$SCRIPTED_DIR ZALO_ACCOUNTS= ZALO_CREDENTIALS_KEY_HOST_FILE= \
  $COMPOSE --profile zalo up -d --build --wait --force-recreate zalo-gateway ||
  fail 4 "zalo-gateway did not start"
[ -n "$($COMPOSE --profile zalo exec -T zalo-gateway printenv ZALO_SCRIPTED_SDK_DIR 2>/dev/null)" ] ||
  fail 4 "the gateway is not running the fake SDK"

log "driver: two tenants through the real HTTP API"
$COMPOSE run --rm $TOOLS_BUILD -v "${project}_zalodata:/zalodata" \
  -e DB_NAME=spamkt -e REDIS_DB=0 -e STORAGE_BUCKET="${STORAGE_BUCKET:-spamkt-dev}" -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  -e SMOKE_API_HOST=caddy -e SMOKE_API_PORT=80 -e PORTAL_HANDOFF="$HANDOFF" \
  tools sh -c 'cd apps/api && exec node --conditions=@spamkt/source --import @swc-node/register/esm-register test/smoke/portal-e2e.ts' ||
  fail 10 "driver setup failed"

# Mounts as positional arguments: the checkout path may hold spaces.
set --
for spec in public.spec.mjs sw.spec.mjs closed.spec.mjs brand.spec.mjs; do
  set -- "$@" -v "$(pwd)/scripts/e2e-khach/$spec:/opt/e2e-zalo/$spec:ro"
done
log "browser: the public customer app, service workers, closed states and brand icons through Caddy"
$COMPOSE run --rm --build --no-deps -e PORTAL_HANDOFF="$HANDOFF" -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  -e BRAND_PHASE=before \
  "$@" e2e-zalo public.spec.mjs sw.spec.mjs closed.spec.mjs brand.spec.mjs || fail 11 "browser spec failed"

log "driver: spa A changes its logo"
$COMPOSE run --rm $TOOLS_BUILD -v "${project}_zalodata:/zalodata" \
  -e DB_NAME=spamkt -e REDIS_DB=0 -e STORAGE_BUCKET="${STORAGE_BUCKET:-spamkt-dev}" -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  -e SMOKE_API_HOST=caddy -e SMOKE_API_PORT=80 -e PORTAL_HANDOFF="$HANDOFF" -e PORTAL_STEP=logo \
  tools sh -c 'cd apps/api && exec node --conditions=@spamkt/source --import @swc-node/register/esm-register test/smoke/portal-e2e.ts' ||
  fail 10 "logo change failed"

set --
set -- "$@" -v "$(pwd)/scripts/e2e-khach/brand.spec.mjs:/opt/e2e-zalo/brand.spec.mjs:ro"
log "browser: brand icons after the logo change"
$COMPOSE run --rm --no-deps -e PORTAL_HANDOFF="$HANDOFF" -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  -e BRAND_PHASE=after \
  "$@" e2e-zalo brand.spec.mjs || fail 11 "brand spec after the logo change failed"

s24driver() {
  $COMPOSE run --rm $TOOLS_BUILD -v "${project}_zalodata:/zalodata" \
    -e DB_NAME=spamkt -e REDIS_DB=0 -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
    -e SMOKE_API_HOST=caddy -e SMOKE_API_PORT=80 -e SMOKE_CONTROL_DIR=/zalodata/scripted-zca \
    -e SMOKE_STEP_TIMEOUT_S="${SMOKE_STEP_TIMEOUT_S:-90}" -e SMOKE_HANDOFF="$S24_HANDOFF" -e SMOKE_MODE="$1" \
    tools sh -c 'cd apps/api && exec node --conditions=@spamkt/source --import @swc-node/register/esm-register test/smoke/zalo-smoke.ts'
}
log "driver: S24 data (two Zalo accounts, customers, staff)"
s24driver e2e-setup-s24 || fail 12 "S24 driver setup failed"
log "driver: S24 API scenarios (K1, K2, K5a, lookup quota)"
s24driver e2e-run-s24 || fail 13 "S24 API scenarios failed"
set --
set -- "$@" -v "$(pwd)/scripts/e2e-khach/portal-code.spec.mjs:/opt/e2e-zalo/portal-code.spec.mjs:ro"
log "browser: staff-issued portal codes (help, Sale, Manager, audit)"
$COMPOSE run --rm --no-deps -e E2E_S24_HANDOFF="$S24_HANDOFF" -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  "$@" e2e-zalo portal-code.spec.mjs || fail 14 "S24 browser spec failed"
log "driver: S24 isolation and leak checks (K5b, cross-tenant staff, codes in stored data)"
s24driver e2e-verify-s24 || fail 15 "S24 isolation/leak checks failed"
s25driver() {
  $COMPOSE run --rm $TOOLS_BUILD -v "${project}_zalodata:/zalodata" \
    -e DB_NAME=spamkt -e REDIS_DB=0 -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
    -e SMOKE_API_HOST=caddy -e SMOKE_API_PORT=80 -e SMOKE_CONTROL_DIR=/zalodata/scripted-zca \
    -e SMOKE_STEP_TIMEOUT_S="${SMOKE_STEP_TIMEOUT_S:-90}" -e SMOKE_HANDOFF="$S25_HANDOFF" -e SMOKE_MODE="$1" \
    tools sh -c 'cd apps/api && exec node --conditions=@spamkt/source --import @swc-node/register/esm-register test/smoke/zalo-smoke.ts'
}
log "driver: S25 retail data"
s25driver e2e-setup-s25 || fail 16 "S25 retail driver setup failed"
log "driver: S25 retail API scenarios (stock, sale, payment, report, cancel, reversal, isolation)"
s25driver e2e-run-s25 || fail 17 "S25 retail scenarios failed"
if $COMPOSE --profile zalo logs --no-color zalo-gateway worker api 2>&1 | grep -Eq 'xác minh tài khoản khách hàng của bạn là [0-9]{6}'; then
  fail 101 "a log holds a portal verification code"
fi
log "passed"
