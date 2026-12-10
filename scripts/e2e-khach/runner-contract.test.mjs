// Contract of scripts/e2e-khach.sh without Docker: a fake COMPOSE records its argv.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '..', 'e2e-khach.sh');

/** Runs the script with a fake compose; `config` prints `configOut`, `up` exits `upCode`, the
 * browser run (a `run` naming public.spec.mjs) exits `browserCode`. */
function run({ configOut, upCode = 0, browserCode = 0 }) {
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
  run) case "$*" in *public.spec.mjs*) exit ${browserCode} ;; esac ;;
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

const SPECS = ['public.spec.mjs', 'sw.spec.mjs', 'closed.spec.mjs'];

test('runs the three browser specs in one e2e-zalo run, each mounted read-only', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n' });
  assert.equal(status, 0);
  const browser = argv.split('\n').filter((l) => /^run /.test(l) && / e2e-zalo /.test(l) && /spec\.mjs/.test(l));
  assert.equal(browser.length, 1);
  const line = browser[0];
  for (const spec of SPECS) {
    assert.ok(line.includes(`scripts/e2e-khach/${spec}:/opt/e2e-zalo/${spec}:ro`), `mount ${spec}`);
  }
  assert.match(line, / e2e-zalo public\.spec\.mjs sw\.spec\.mjs closed\.spec\.mjs$/);
  // The handoff is shared by the three specs: only the runner's trap removes it, after the run.
  const rm = argv.split('\n').findIndex((l) => /--entrypoint rm/.test(l));
  assert.ok(rm > argv.split('\n').indexOf(line), 'handoff removed after the browser run');
});

test('exits 11 when the browser run fails, and still removes the handoff', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', browserCode: 1 });
  assert.equal(status, 11);
  assert.match(argv, /--entrypoint rm/);
});
