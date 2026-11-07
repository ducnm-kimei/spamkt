#!/bin/sh
# S2-19f (`make test-redis-restart`, brainstorm D6): a REAL restart of this Compose project's Redis
# in the middle of the core no-loss soak (apps/api/test/soak/ingest-no-loss.serial.test.ts), which
# the tools container cannot do itself. The soak runs in the background with SOAK_EXTERNAL_RESTART=1:
# at ~50 % it writes .test-tmp/s2-19/redis-restart.request and waits for redis-restart.done. Here:
# wait for the request (300 s), `restart redis`, wait until it answers PONG, write the done marker,
# then exit with the soak's own exit code. Only the `redis` service of $COMPOSE's project is touched
# (the Makefile refuses the owner's project `spamkt`). The markers are removed and the background
# soak is killed on every exit path (trap).
set -eu
compose="${COMPOSE:-docker compose}"
cd "$(dirname "$0")/../../../.."
dir=.test-tmp/s2-19
request="$dir/redis-restart.request"
done_marker="$dir/redis-restart.done"
REQUEST_S=300
PONG_S=100 # inside the soak's own 120 s wait for the done marker
pid=""

cleanup() {
  rm -f "$request" "$done_marker"
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir -p "$dir"
rm -f "$request" "$done_marker"
$compose run --rm -e SOAK_EXTERNAL_RESTART=1 -e SOAK_OUT="$dir/ingest-soak-restart.json" tools \
  npx vitest run --config vitest.config.ts --project @spamkt/api:serial \
  apps/api/test/soak/ingest-no-loss.serial.test.ts &
pid=$!

# The soak's exit code, once it has ended (the background process is then forgotten).
finish() {
  set +e
  wait "$pid"
  code=$?
  set -e
  pid=""
  return "$code"
}

waited=0
while [ ! -e "$request" ]; do
  if ! kill -0 "$pid" 2>/dev/null; then
    code=0
    finish || code=$?
    echo "redis-restart: the soak ended (exit $code) before asking for a restart" >&2
    [ "$code" -ne 0 ] || code=1
    exit "$code"
  fi
  if [ "$waited" -ge "$REQUEST_S" ]; then
    echo "redis-restart: no restart request after ${REQUEST_S} s" >&2
    exit 1
  fi
  sleep 1
  waited=$((waited + 1))
done

echo "redis-restart: restarting the redis service"
$compose restart redis
waited=0
until [ "$($compose exec -T redis valkey-cli ping 2>/dev/null || true)" = PONG ]; do
  if [ "$waited" -ge "$PONG_S" ]; then
    echo "redis-restart: redis did not answer PONG within ${PONG_S} s" >&2
    exit 1
  fi
  sleep 1
  waited=$((waited + 1))
done
echo "redis-restart: redis answers PONG after ${waited} s; resuming the soak"
touch "$done_marker"

code=0
finish || code=$?
echo "redis-restart: soak exit $code ($dir/ingest-soak-restart.json)"
exit "$code"
