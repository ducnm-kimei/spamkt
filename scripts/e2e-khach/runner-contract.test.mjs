// Contract of scripts/e2e-khach.sh without Docker: a fake COMPOSE records its argv.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '..', 'e2e-khach.sh');

/** Runs the script with a fake compose; `config` prints `configOut`, `up` exits `upCode`, the
 * browser runs (a `run` naming public.spec.mjs or brand.spec.mjs) exits `browserCode`. */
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
  run) case "$*" in *public.spec.mjs*|*brand.spec.mjs*) exit ${browserCode} ;; esac ;;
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

const SPECS = ['public.spec.mjs', 'sw.spec.mjs', 'closed.spec.mjs', 'brand.spec.mjs'];

test('runs the browser specs in two e2e-zalo runs around the logo change, each mounted read-only', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n' });
  assert.equal(status, 0);
  const lines = argv.split('\n');
  const browser = lines.filter(
    (l) => /^run /.test(l) && / e2e-zalo /.test(l) && /spec\.mjs/.test(l),
  );
  assert.equal(browser.length, 2);
  const [first, second] = browser;
  for (const spec of SPECS) {
    assert.ok(
      first.includes(`scripts/e2e-khach/${spec}:/opt/e2e-zalo/${spec}:ro`),
      `mount ${spec}`,
    );
  }
  assert.match(
    first,
    / e2e-zalo public\.spec\.mjs sw\.spec\.mjs closed\.spec\.mjs brand\.spec\.mjs$/,
  );
  assert.match(first, /BRAND_PHASE=before/);
  assert.match(second, / e2e-zalo brand\.spec\.mjs$/);
  assert.match(second, /BRAND_PHASE=after/);
  const logo = lines.findIndex((l) => /^run /.test(l) && /PORTAL_STEP=logo/.test(l));
  assert.ok(
    logo > lines.indexOf(first) && logo < lines.indexOf(second),
    'logo step between the browser runs',
  );
  const drivers = lines.filter((l) => /portal-e2e/.test(l));
  assert.equal(drivers.length, 2);
  for (const d of drivers) assert.match(d, /STORAGE_BUCKET=/);
  // The handoff is shared by all specs: only the runner's trap removes it, after the last run.
  const rm = lines.findIndex((l) => /--entrypoint rm/.test(l));
  assert.ok(rm > lines.indexOf(second), 'handoff removed after the browser runs');
  assert.match(lines[rm], /\.owner/);
  assert.match(lines[rm], /\.brand/);
});

test('exits 11 when the browser run fails, still removes the handoff, and starts nothing after', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', browserCode: 1 });
  assert.equal(status, 11);
  assert.match(argv, /--entrypoint rm/);
  assert.doesNotMatch(argv, /PORTAL_STEP=logo/);
  assert.doesNotMatch(argv, /BRAND_PHASE=after/);
});
