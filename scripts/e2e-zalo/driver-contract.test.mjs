import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../smoke-zalo.sh', import.meta.url), 'utf8');
const bookingSpec = readFileSync(new URL('./s4-booking-flow.spec.mjs', import.meta.url), 'utf8');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const person = (n) => ({ userId: id(n), name: `Staff ${n}`, login: `staff-${n}@example.invalid`, password: 'test-only-password' });
const handoff = () => ({ tenantId: id(1), accountId: id(2), host: 'e2e.spa.localhost',
  owner: person(3), manager: person(4), saleA: person(5), ktv: person(6), otherKtv: person(7),
  serviceName: 'E2E service', endpointHash: '0123456789abcdef' });

function readHandoff(data) {
  const code = bookingSpec.slice(bookingSpec.indexOf('const isPerson ='), bookingSpec.indexOf('function recordFile()'));
  return vm.runInNewContext(`${code}\ntakeHandoff();`, {
    UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    HANDOFF_DIR: '/zalodata/scripted-zca/e2e/', ROOT_DOMAIN: 'spa.localhost', resolve: (file) => file,
    process: { env: { E2E_S4_HANDOFF: '/zalodata/scripted-zca/e2e/test.json' } },
    readFileSync: () => JSON.stringify(data), rmSync: () => undefined,
  });
}

test('booking URL extraction survives phone masking in the generated tenant hostname', () => {
  const shared = new URL('../../packages/shared/src/', import.meta.url);
  const phone = readFileSync(new URL('me.ts', shared), 'utf8');
  const inbox = readFileSync(new URL('inbox.ts', shared), 'utf8');
  const rule = readFileSync(new URL('phone-in-text.ts', shared), 'utf8').split('\n')
    .find((line) => line.startsWith('export const PHONE_IN_TEXT =')).replace('export ', '');
  const functions = phone.slice(phone.indexOf('export function maskPhone('), phone.indexOf('/** What maskPhone produces')) +
    inbox.slice(inbox.indexOf('export function maskPhonesInText('), inbox.indexOf('const limitValue ='));
  const js = ts.transpileModule(functions.replaceAll('export function', 'function'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mask = vm.runInNewContext(`${rule}\n${js}\nmaskPhonesInText;`, { FULLY_MASKED: 'xxxx xxx xxx' });
  const host = 's-a123456789b.spa.localhost';
  const path = '/dat-lich/test-only-token';
  const text = `Spa gửi link: http://${host}${path}`;
  const masked = mask(text);
  assert.notEqual(masked, text, 'the real masking rule must alter this hostname');
  const declaration = bookingSpec.split('\n').find((line) => line.trim().startsWith('const bookingHref ='));
  assert.ok(declaration);
  for (const rendered of [text, masked]) {
    const href = vm.runInNewContext(`${declaration}\nbookingHref;`, { text: rendered });
    assert.ok(href, 'the booking path must remain extractable');
    const target = new URL(href, `http://${host}`);
    assert.equal(target.host, host);
    assert.equal(target.pathname, path);
  }
});

test('S4 handoff requires two distinct qualified actor records', () => {
  assert.equal(readHandoff(handoff()).otherKtv.userId, id(7));
  const missing = handoff();
  delete missing.otherKtv;
  assert.throws(() => readHandoff(missing), /S4 handoff file is missing or invalid/);
  const malformed = handoff();
  malformed.otherKtv.password = '';
  assert.throws(() => readHandoff(malformed), /S4 handoff file is missing or invalid/);
  const duplicate = handoff();
  duplicate.otherKtv.userId = duplicate.ktv.userId.toUpperCase();
  assert.throws(() => readHandoff(duplicate), /S4 handoff file is missing or invalid/);
});

test('S4 setup supplies two technicians with the same skill and only assigns the sale to the customer', async () => {
  const driver = readFileSync(new URL('../../apps/api/test/smoke/zalo-smoke.ts', import.meta.url), 'utf8');
  const setup = driver.slice(driver.indexOf('async function setupS4('), driver.indexOf('/** Resolves `true`'));
  const js = ts.transpileModule(setup, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const actors = [], calls = [];
  let written, inbound;
  const fixture = handoff();
  const roles = ['manager', 'sale', 'technician'].map((systemKey, index) => ({ systemKey, id: id(20 + index) }));
  const run = vm.runInNewContext(`${js}\nsetupS4;`, {
    randomBytes: () => Buffer.alloc(3, 1), uuidv7: () => id(30), join,
    CONTROL_DIR: '/zalodata/scripted-zca', say: () => undefined,
    StepError: Error, items: (body) => body.items,
    createStaff: async (host, token, role, name) => {
      const actor = { ...person(40 + actors.length), name };
      actors.push({ actor, role });
      return actor;
    },
    registerSyntheticDevice: async () => fixture.endpointHash,
    writeFileSync: (file, text) => { inbound = JSON.parse(text); }, renameSync: () => undefined,
    writeHandoff: (step, data) => { written = data; }, until: async (step, fn) => fn(),
    expectStatus: async (step, promise, expected) => {
      const response = await promise;
      assert.equal(response.status, expected);
      return response.body;
    },
    call: async (host, method, path, body) => {
      calls.push({ method, path, body });
      if (path === '/roles') return { status: 200, body: { items: roles } };
      if (path === '/services') return { status: 201, body: { id: id(50) } };
      if (path === '/conversations') return { status: 200, body: { items: [{ id: id(51), channelAccountId: fixture.accountId }] } };
      if (path.endsWith('/messages')) return { status: 200, body: { items: [{ direction: 'inbound', text: inbound.text }] } };
      return { status: method === 'POST' ? 201 : 200, body: {} };
    },
  });
  await run(fixture.host, 'test-token', { ...fixture, branchId: id(52) });
  assert.ok(written.otherKtv, 'setup must hand off the other KTV');
  assert.equal(actors.filter(({ role }) => role.roleId === roles[2].id).length, 2);
  const other = actors.find(({ actor }) => actor.userId === written.otherKtv.userId);
  assert.ok(other);
  assert.equal(other.role.roleId, roles[2].id);
  assert.deepEqual(Object.keys(written.otherKtv).sort(), Object.keys(written.ktv).sort());
  assert.notEqual(written.ktv.userId, written.otherKtv.userId);
  for (const actor of [written.ktv, written.otherKtv]) {
    const skill = calls.find((call) => call.method === 'PUT' && call.path.endsWith(`/staff-skills/${actor.userId}`));
    assert.ok(skill, 'each KTV must have a skill');
    assert.deepEqual(Array.from(skill.body.serviceIds), [id(50)]);
    assert.equal(skill.body.status, 'active');
  }
  const assignees = calls.filter((call) => call.path.endsWith('/assignees'));
  assert.equal(assignees.length, 1);
  assert.equal(assignees[0].body.userId, written.saleA.userId);
});

test('S4 cleanup always attempts allowlist removal and reports a fixed failure label', async () => {
  const code = bookingSpec.slice(bookingSpec.indexOf('async function cleanup(h)'));
  for (const removalFails of [false, true]) {
    const files = [], logs = [];
    const cleanup = vm.runInNewContext(`${code}\ncleanup;`, {
      CONTROL_DIR: '/zalodata/scripted-zca', join,
      loginToken: async () => 'test-token', devices: async () => [],
      api: async () => { throw new Error('account removal failed'); },
      rmSync: (file, options) => {
        files.push(file);
        assert.equal(options.force, true);
        if (removalFails) throw new Error('private filesystem error');
      },
      console: { log: (line) => logs.push(line) },
    });
    await cleanup(handoff());
    assert.deepEqual(files, [`/zalodata/scripted-zca/allow/${id(1)}`]);
    assert.deepEqual(logs, ['e2e-zalo: S4 cleanup failed (remove account)',
      ...(removalFails ? ['e2e-zalo: S4 cleanup failed (allowlist)'] : [])]);
  }
});

test('booking and appointment UI changes select the browser gate', () => {
  const result = spawnSync('sh', ['scripts/smoke-zalo.sh', '--e2e-paths'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  const paths = new RegExp(result.stdout.trim());
  for (const file of ['components/appointments/appointment-sheet.tsx', 'components/public-booking/time-step.tsx',
    'components/settings/booking/booking-settings-page.tsx', 'lib/booking/tenant-booking.ts',
    'lib/appointments/detail.ts', 'lib/public-booking/api.ts', 'app/(main)/(app)/lich-hen/page.tsx',
    'app/(main)/(app)/cai-dat/dat-lich/page.tsx', 'app/dat-lich/[token]/page.tsx']) {
    assert.ok(paths.test(`apps/web/${file}`), `browser gate must include ${file}`);
  }
  assert.equal(paths.test('apps/web/components/ui/badge.tsx'), false);
});

test('an invalid S4 handoff fails s4-link with exit 31', () => {
  const mapping = source.slice(source.indexOf('case "$step" in'));
  const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
    env: { ...process.env, step: 's4-link' }, encoding: 'utf8',
  });
  assert.equal(result.status, 31);
});

test('the first failing spec determines the exit code', () => {
  const assignment = source.split('\n').find((line) => line.startsWith('step=$(sed'));
  assert.ok(assignment);
  const dir = mkdtempSync(join(tmpdir(), 'e2e-driver-'));
  try {
    const file = join(dir, 'output');
    writeFileSync(file, 'e2e-zalo: FAILED at s3-reply\ne2e-zalo: FAILED at s4-hold\n');
    const result = spawnSync('sh', ['-c', `${assignment}\nprintf '%s' "$step"`], {
      env: { ...process.env, E2E_OUT: file }, encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, 's3-reply');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed S4 setup runs the S3 cleanup path before exit 30', () => {
  const block = source.slice(source.indexOf('log "e2e setup S4:'), source.indexOf('log "e2e: the browser'));
  const result = spawnSync('sh', ['-c', `
    log() { :; }
    driver() { return 1; }
    cleanup_s3() { printf '%s\\n' "$*"; }
    fail() { exit "$1"; }
    COMPOSE=cleanup_s3
    S3_HANDOFF=/zalodata/scripted-zca/e2e/s3.json
    S4_HANDOFF=/zalodata/scripted-zca/e2e/s4.json
    ${block}
  `], { encoding: 'utf8' });
  assert.equal(result.status, 30);
  assert.match(result.stdout, /E2E_S3_CLEANUP_ONLY=1/);
  assert.match(result.stdout, /E2E_S3_HANDOFF=\/zalodata\/scripted-zca\/e2e\/s3.json/);
  assert.match(result.stdout, /e2e-zalo s3-inbox-flow\.spec\.mjs/);
});
