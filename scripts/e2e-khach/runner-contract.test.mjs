// Contract of scripts/e2e-khach.sh without Docker: a fake COMPOSE records its argv.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '..', 'e2e-khach.sh');

/** Runs the script with a fake compose; `config` prints `configOut`, `up` exits `upCode`, the
 * browser runs (a `run` naming public.spec.mjs, brand.spec.mjs or portal-code.spec.mjs) exits `browserCode`. */
function run({
  configOut,
  upCode = 0,
  browserCode = 0,
  gatewayCode = 0,
  setupCode = 0,
  runCode = 0,
  verifyCode = 0,
  s25SetupCode = 0,
  s25RunCode = 0,
  logsOut = '',
  psOut = '',
  fakeSdk = '/data/scripted-zca',
  realGateway = false,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-khach-contract-'));
  const log = join(dir, 'argv.log');
  const fake = join(dir, 'compose');
  writeFileSync(
    fake,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1" in
  --profile) shift; shift ;;
esac
case "$1" in
  config) printf '%s' "${configOut}" ;;
  ps) printf '%s' "${psOut}" ;;
  logs) printf '%s' "${logsOut}" ;;
  exec) printf '%s' "${fakeSdk}" ;;
  up) case "$*" in *zalo-gateway*) exit ${gatewayCode} ;; esac; exit ${upCode} ;;
  run) case "$*" in
    *public.spec.mjs*|*brand.spec.mjs*|*portal-code.spec.mjs*) exit ${browserCode} ;;
    *e2e-setup-s24*) exit ${setupCode} ;;
    *e2e-run-s24*) exit ${runCode} ;;
    *e2e-verify-s24*) exit ${verifyCode} ;;
    *e2e-setup-s25*) exit ${s25SetupCode} ;;
    *e2e-run-s25*) exit ${s25RunCode} ;;
  esac ;;
esac
exit 0
`,
  );
  chmodSync(fake, 0o755);
  const docker = join(dir, 'docker');
  writeFileSync(docker, `#!/bin/sh\nprintf 'ZALO_SCRIPTED_SDK_DIR=%s\\n' "$FAKE_DOCKER_SDK"\n`);
  chmodSync(docker, 0o755);
  const res = spawnSync('sh', [SCRIPT], {
    env: {
      ...process.env,
      COMPOSE: fake,
      DOCKER: docker,
      FAKE_DOCKER_SDK: realGateway ? '' : '/data/scripted-zca',
      MAKE: 'true',
      TOOLS_BUILD: '--build',
    },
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

test('refuses a running real-SDK gateway before bringing anything up', () => {
  const { status, argv } = run({
    configOut: 'name: spa-x\n',
    psOut: 'abc123\n',
    realGateway: true,
  });
  assert.equal(status, 2);
  assert.doesNotMatch(argv, /^up /m);
});

test('starts the stack, then the fake-SDK gateway, then the S24 setup driver', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n' });
  assert.equal(status, 0);
  const lines = argv.split('\n');
  const stack = lines.findIndex((l) => /^up /.test(l));
  const gateway = lines.findIndex((l) => /^--profile zalo up .*zalo-gateway/.test(l));
  const setup = lines.findIndex((l) => /SMOKE_MODE=e2e-setup-s24/.test(l));
  const portal = lines.findIndex((l) => /portal-e2e/.test(l));
  assert.ok(stack >= 0 && stack < gateway && gateway < setup, 'order');
  assert.ok(
    portal >= 0 && gateway < portal && portal < setup,
    'gateway before the portal-e2e driver',
  );
  const scenarios = lines.findIndex((l) => /SMOKE_MODE=e2e-run-s24/.test(l));
  assert.ok(scenarios > setup, 'scenarios run after the setup');
  assert.match(lines[setup], /SMOKE_HANDOFF=\/zalodata\/scripted-zca\/e2e\/khach-/);
  assert.match(argv, /rm -sf zalo-gateway/);
});

test('exits 4 when the gateway does not start or runs without the fake SDK', () => {
  const failed = run({ configOut: 'name: spa-x\n', gatewayCode: 1 });
  assert.equal(failed.status, 4);
  assert.doesNotMatch(failed.argv, /e2e-setup-s24/);
  const real = run({ configOut: 'name: spa-x\n', fakeSdk: '' });
  assert.equal(real.status, 4);
  assert.doesNotMatch(real.argv, /e2e-setup-s24/);
});

test('exits 12 when the S24 setup fails and still removes the gateway and control files', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', setupCode: 1 });
  assert.equal(status, 12);
  assert.match(argv, /rm -sf zalo-gateway/);
  assert.match(argv, /--entrypoint sh /);
  assert.doesNotMatch(argv, /spec\.mjs'/);
});

test('exits 13 when the S24 scenarios fail and still removes the gateway', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', runCode: 1 });
  assert.equal(status, 13);
  assert.match(argv, /rm -sf zalo-gateway/);
});

test('does not run the S24 scenarios when the setup fails', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', setupCode: 1 });
  assert.equal(status, 12);
  assert.doesNotMatch(argv, /e2e-run-s24/);
});

test('exits 15 when the S24 isolation checks fail and still removes the gateway', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', verifyCode: 1 });
  assert.equal(status, 15);
  assert.match(argv, /rm -sf zalo-gateway/);
});

test('runs setup, scenarios and verify in that order; verify is skipped when the scenarios fail', () => {
  const ok = run({ configOut: 'name: spa-x\n' }).argv.split('\n');
  const at = (re) => ok.findIndex((l) => re.test(l));
  assert.ok(at(/e2e-setup-s24/) < at(/e2e-run-s24/) && at(/e2e-run-s24/) < at(/e2e-verify-s24/));
  const bad = run({ configOut: 'name: spa-x\n', runCode: 1 });
  assert.equal(bad.status, 13);
  assert.doesNotMatch(bad.argv, /e2e-verify-s24/);
});

test('exits 16 when the S25 setup fails: gateway removed, no S25 scenarios', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', s25SetupCode: 1 });
  assert.equal(status, 16);
  assert.match(argv, /rm -sf zalo-gateway/);
  assert.doesNotMatch(argv, /e2e-run-s25/);
});

test('exits 17 when the S25 scenarios fail and still removes the gateway', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', s25RunCode: 1 });
  assert.equal(status, 17);
  assert.match(argv, /rm -sf zalo-gateway/);
});

test('runs the S25 step after verify-s24 and removes the S25 handoff in the EXIT trap', () => {
  const ok = run({ configOut: 'name: spa-x\n' });
  const lines = ok.argv.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  assert.equal(ok.status, 0);
  assert.ok(
    at(/e2e-setup-s24/) < at(/e2e-run-s24/) &&
      at(/e2e-run-s24/) < at(/e2e-verify-s24/) &&
      at(/e2e-verify-s24/) < at(/e2e-setup-s25/) &&
      at(/e2e-setup-s25/) < at(/e2e-run-s25/),
    'order',
  );
  assert.match(
    lines[at(/e2e-setup-s25/)],
    /SMOKE_HANDOFF=\/zalodata\/scripted-zca\/e2e\/khach-\d+-\d+-s25\.json/,
  );
  assert.match(ok.argv, /--entrypoint rm[^\n]*-s25\.json/);
});

test('exits 101 when a log holds a portal code sentence with six digits, 0 without', () => {
  const leak = run({
    configOut: 'name: spa-x\n',
    logsOut: 'x xác minh tài khoản khách hàng của bạn là 123456. y',
  });
  assert.equal(leak.status, 101);
  assert.match(leak.argv, /rm -sf zalo-gateway/);
  const clean = run({
    configOut: 'name: spa-x\n',
    logsOut: 'xác minh tài khoản khách hàng của bạn là ******',
  });
  assert.equal(clean.status, 0);
});

const SPECS = ['public.spec.mjs', 'sw.spec.mjs', 'closed.spec.mjs', 'brand.spec.mjs'];

test('runs the browser specs in two e2e-zalo runs around the logo change, each mounted read-only', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n' });
  assert.equal(status, 0);
  const lines = argv.split('\n');
  const browser = lines.filter(
    (l) => /^run /.test(l) && / e2e-zalo /.test(l) && /spec\.mjs/.test(l),
  );
  assert.equal(browser.length, 3);
  const [first, second, third] = browser;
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
  assert.ok(rm > lines.indexOf(third), 'handoff removed after the browser runs');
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

test('defaults CHANNEL_ACCOUNTS_PER_BRANCH to 2 for the S24 two-account scenarios', () => {
  assert.match(
    readFileSync(SCRIPT, 'utf8'),
    /export CHANNEL_ACCOUNTS_PER_BRANCH=\$\{CHANNEL_ACCOUNTS_PER_BRANCH:-2\}/,
  );
});

test('runs the S24 portal-code browser spec between the S24 scenarios and the verify step', () => {
  const lines = run({ configOut: 'name: spa-x\n' }).argv.split('\n');
  const at = (re) => lines.findIndex((l) => re.test(l));
  const brandAfter = at(/BRAND_PHASE=after/);
  const runS24 = at(/SMOKE_MODE=e2e-run-s24/);
  const spec = at(/ e2e-zalo portal-code\.spec\.mjs$/);
  const verify = at(/SMOKE_MODE=e2e-verify-s24/);
  assert.ok(brandAfter < runS24 && runS24 < spec && spec < verify, 'order');
  assert.ok(
    lines[spec].includes(
      'scripts/e2e-khach/portal-code.spec.mjs:/opt/e2e-zalo/portal-code.spec.mjs:ro',
    ),
  );
  assert.match(lines[spec], /E2E_S24_HANDOFF=\/zalodata\/scripted-zca\/e2e\/khach-/);
});

test('exits 14 when the S24 browser spec fails: no verify, gateway removed, handoff removed', () => {
  const { status, argv } = run({ configOut: 'name: spa-x\n', browserCode: 1 });
  // browserCode also fails the first browser run (11); target only the S24 spec via a second run.
  assert.equal(status, 11);
  assert.doesNotMatch(argv, /portal-code\.spec\.mjs'?$/m);
  const onlyS24 = runS24Failing();
  assert.equal(onlyS24.status, 14);
  assert.doesNotMatch(onlyS24.argv, /e2e-verify-s24/);
  assert.match(onlyS24.argv, /rm -sf zalo-gateway/);
  assert.match(onlyS24.argv, /--entrypoint rm/);
});

function runS24Failing() {
  // browserCode applies to portal-code only when the other specs are not matched first: the fake
  // matches public/brand first, so use a dedicated fake that fails just the portal-code spec.
  const dir = mkdtempSync(join(tmpdir(), 'e2e-khach-contract-'));
  const log = join(dir, 'argv.log');
  const fake = join(dir, 'compose');
  writeFileSync(
    fake,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1" in --profile) shift; shift ;; esac
case "$1" in
  config) printf 'name: spa-x\\n' ;;
  exec) printf '/data/scripted-zca' ;;
  run) case "$*" in *portal-code.spec.mjs*) exit 1 ;; esac ;;
esac
exit 0
`,
  );
  chmodSync(fake, 0o755);
  const docker = join(dir, 'docker');
  writeFileSync(docker, `#!/bin/sh\nprintf 'ZALO_SCRIPTED_SDK_DIR=/data/scripted-zca\\n'\n`);
  chmodSync(docker, 0o755);
  const res = spawnSync('sh', [SCRIPT], {
    env: { ...process.env, COMPOSE: fake, DOCKER: docker, MAKE: 'true', TOOLS_BUILD: '--build' },
    encoding: 'utf8',
  });
  return { status: res.status, argv: readFileSync(log, 'utf8') };
}

test('portal-code.spec.mjs: no sleeps, skips, fake clock or removals; logs only step markers', () => {
  const src = readFileSync(resolve(import.meta.dirname, 'portal-code.spec.mjs'), 'utf8');
  assert.doesNotMatch(src, /waitForTimeout|\.skip\(|\.only\(|page\.clock|rmSync/);
  const logs = src.match(/console\.log\([^\n]*/g) ?? [];
  assert.ok(logs.length > 0);
  for (const l of logs) assert.match(l, /console\.log\(`e2e-khach: (ok|FAILED at) \$\{/);
});
