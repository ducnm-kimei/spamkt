#!/bin/sh
# make e2e-khach (S10-26a): browser e2e of the PUBLIC customer app (/khach/) on THIS Compose project.
# No login: a visitor sees the published branch and service, opens deep links, never sees another
# tenant's data, and cannot switch tenant with spaId / tenantId / x-tenant-id. No real Zalo.
#   1. the stack (`up --build --wait`) and its migrations;
#   2. the driver (apps/api/test/smoke/portal-e2e.ts, `tools` service) creates tenants A and B plus
#      three closed ones (app switched off, plan without the customer app, suspended) through the real
#      provisioning + HTTP API and leaves a handoff file on the zalodata volume;
#   3. one `e2e-zalo` run (`--workers=1`) of the Playwright specs scripts/e2e-khach/public.spec.mjs,
#      sw.spec.mjs (staff and customer service workers side by side) and closed.spec.mjs (the three
#      closed states answer alike) against Caddy. The specs only read the handoff; the EXIT trap
#      removes it.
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

# Mounts as positional arguments: the checkout path may hold spaces.
set --
for spec in public.spec.mjs sw.spec.mjs closed.spec.mjs; do
  set -- "$@" -v "$(pwd)/scripts/e2e-khach/$spec:/opt/e2e-zalo/$spec:ro"
done
log "browser: the public customer app, service workers and closed states through Caddy"
$COMPOSE run --rm --build --no-deps -e PORTAL_HANDOFF="$HANDOFF" -e TENANT_ROOT_DOMAIN="$ROOT_DOMAIN" \
  "$@" e2e-zalo public.spec.mjs sw.spec.mjs closed.spec.mjs || fail 11 "browser spec failed"
log "passed"
