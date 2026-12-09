// Contract of scripts/e2e-khach.sh without Docker: a fake COMPOSE records its argv.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '..', 'e2e-khach.sh');

/** Runs the script with a fake compose; `config` prints `configOut`, `up` exits `upCode`. */
function run({ configOut, upCode = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-khach-contract-'));
  const log = join(dir, 'argv.log');
  const fake = join(dir, 'compose');
  writeFileSync(
    fake,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1" in
  config) printf '%s' "${configOut}" ;;
  up) exit ${upCode} ;;
esac
exit 0
`,
  );
  chmodSync(fake, 0o755);
  const res = spawnSync('sh', [SCRIPT], {
    env: { ...process.env, COMPOSE: fake, MAKE: 'true', TOOLS_BUILD: '--build' },
    encoding: 'utf8',
  });
  const argv = existsSync(log) ? readFileSync(log, 'utf8') : '';
  return { status: res.status, argv };
}

test('refuses the owner project spamkt before any other command', () => {
  const { status, argv } = run({ configOut: 'name: spamkt\n' });
  assert.equal(status, 2);
  assert.doesNotMatch(argv, /^up/m);
  assert.doesNotMatch(argv, /^run/m);
});

test('refuses when the project cannot be determined (empty config)', () => {
  const { status, argv } = run({ configOut: '' });
  assert.equal(status, 2);
  assert.doesNotMatch(argv, /^up/m);
});

test('exits 3 when the stack does not come up', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', upCode: 1 });
  assert.equal(status, 3);
  assert.match(argv, /^up /m);
  assert.doesNotMatch(argv, /portal-e2e/);
});
