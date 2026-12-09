#!/bin/sh
# make e2e-khach (S10-26a): browser e2e of the PUBLIC customer app (/khach/) on THIS Compose project.
# No login: a visitor sees the published branch and service, opens deep links, never sees another
# tenant's data, and cannot switch tenant with spaId / tenantId / x-tenant-id. No real Zalo.
#   1. the stack (`up --build --wait`) and its migrations;
#   2. the driver (apps/api/test/smoke/portal-e2e.ts, `tools` service) creates two tenants A and B
#      through the real provisioning + HTTP API and leaves a one-time handoff file on the zalodata volume;
#   3. the Playwright spec (scripts/e2e-khach/public.spec.mjs, image of the `e2e-zalo` service) runs
#      against Caddy; the handoff file is always removed afterwards.
# Exit codes: 0 passed; 2 refused (project unknown or the owner's `spamkt`); 3 stack or migrations
# failed; 10 driver setup failed; 11 the browser spec failed; 1 anything else.
set -u
COMPOSE=${COMPOSE:-docker compose}
MAKE=${MAKE:-make}
TOOLS_BUILD=${TOOLS_BUILD---build}
ROOT_DOMAIN=${TENANT_ROOT_DOMAIN:-spa.localhost}

log() { printf 'e2e-khach: %s\n' "$*"; }
fail() { code=$1; shift; printf 'e2e-khach: FAILED (exit %s): %s\n' "$code" "$*" >&2; exit "$code"; }

project=$($COMPOSE config 2>/dev/null | sed -n 's/^name: //p')
[ -n "$project" ] || fail 2 "cannot determine the Compose project (docker compose config failed)"
case "$project" in
  spamkt) fail 2 "refusing Compose project 'spamkt' (the owner's stack): set COMPOSE_PROJECT_NAME to a worktree's own project" ;;
esac

HANDOFF=/zalodata/e2e-khach/$(date +%s)-$$.json
cleanup() {
  status=$?
  $COMPOSE run --rm --no-deps -v "${project}_zalodata:/zalodata" --entrypoint rm e2e-zalo \
    -f "$HANDOFF" "$HANDOFF.tmp" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

log "project $project: starting the stack (builds the images)"
$COMPOSE up -d --build --wait --renew-anon-volumes || fail 3 "stack failed to start"
$MAKE --no-print-directory migrate TOOLS_BUILD="$TOOLS_BUILD" >/dev/null || fail 3 "make migrate failed"

log "driver: two tenants through the real HTTP API"
$COMPOSE run --rm $TOOLS_BUILD -v "${project}_zalodata:/zalodata" \
  -e DB_NAME=spamkt -e REDIS_DB=0 -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  -e SMOKE_API_HOST=caddy -e SMOKE_API_PORT=80 -e PORTAL_HANDOFF="$HANDOFF" \
  tools sh -c 'cd apps/api && exec node --conditions=@spamkt/source --import @swc-node/register/esm-register test/smoke/portal-e2e.ts' ||
  fail 10 "driver setup failed"

log "browser: the public customer app through Caddy"
$COMPOSE run --rm --build --no-deps -e PORTAL_HANDOFF="$HANDOFF" -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  -v "$(pwd)/scripts/e2e-khach/public.spec.mjs:/opt/e2e-zalo/public.spec.mjs:ro" \
  e2e-zalo public.spec.mjs || fail 11 "browser spec failed"
log "passed"
