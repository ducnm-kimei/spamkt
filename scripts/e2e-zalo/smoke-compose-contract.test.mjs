import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../smoke-zalo.sh', import.meta.url), 'utf8');

test('E2E cleanup restores the API with the original Compose configuration', () => {
  const savedCompose = source.indexOf('BASE_COMPOSE=$COMPOSE');
  const overrideApplied = source.indexOf('COMPOSE="$COMPOSE -f compose.yaml -f $E2E_COMPOSE_OVERRIDE"');
  assert.ok(savedCompose >= 0 && savedCompose < overrideApplied,
    'save the base Compose command before applying the E2E override');

  const cleanup = source.slice(source.indexOf('cleanup() {'), source.indexOf('trap cleanup EXIT'));
  const guarded = cleanup.indexOf('if [ -n "$E2E_COMPOSE_OVERRIDE" ]');
  const removeOverride = cleanup.indexOf('rm -f "$E2E_COMPOSE_OVERRIDE"', guarded);
  const restoreApi = cleanup.indexOf('$BASE_COMPOSE up -d --no-deps --wait --force-recreate api', guarded);
  assert.ok(guarded >= 0, 'base API restoration must be limited to E2E runs with an override');
  assert.ok(removeOverride > guarded, 'remove the temporary Compose override during cleanup');
  assert.ok(restoreApi > removeOverride,
    'recreate and wait for the API with base Compose only after deleting the override');
});

test('the plain smoke fails (101) when a log holds a portal verification code', () => {
  assert.match(source, /100 account/);
  assert.match(source, /101 a gateway\/worker\/api/);
  const grep = source.indexOf('xác minh tài khoản khách hàng của bạn là [0-9]{6}');
  assert.ok(grep > 0, 'anchored grep present');
  assert.match(source, /fail 101 /);
  const driverCall = source.indexOf('driver || rc=$?');
  assert.ok(driverCall > 0 && driverCall < grep, 'grep runs after the driver call');
  const exitAfter = source.indexOf('exit 0', grep);
  assert.ok(exitAfter > grep, 'exit 0 follows the grep');
  assert.ok(exitAfter < source.indexOf('RUN_ID='), 'inside the non-e2e branch');
});
