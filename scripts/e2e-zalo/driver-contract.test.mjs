import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import './inbound-contract.test.mjs';
import './customer-fixture-contract.test.mjs';
import './s7-campaign-contract.test.mjs';
import './smoke-compose-contract.test.mjs';

const source = readFileSync(new URL('../smoke-zalo.sh', import.meta.url), 'utf8');
const inboxSpec = readFileSync(new URL('./s3-inbox-flow.spec.mjs', import.meta.url), 'utf8');
const bookingSpec = readFileSync(new URL('./s4-booking-flow.spec.mjs', import.meta.url), 'utf8');
const scheduleSpec = readFileSync(new URL('./s5-schedule-flow.spec.mjs', import.meta.url), 'utf8');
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

test('S3 transfer asserts only assignee rows after the dialog closes', () => {
  const transfer = inboxSpec.slice(inboxSpec.indexOf("await step('s3-transfer'"), inboxSpec.indexOf("await step('s3-mention'"));
  const closed = 'await expect(dialog).toBeHidden(wait);';
  const closedAt = transfer.indexOf(closed);
  assert.notEqual(closedAt, -1, 'the transfer must wait for the dialog to close');
  const after = transfer.slice(closedAt + closed.length);
  assert.match(after, /const rows = panel\.getByRole\('listitem'\);/);
  assert.match(after, /await expect\(rows\.filter\(\{ hasText: h\.saleB\.name \}\)\)\.toHaveCount\(1, wait\);/);
  assert.match(after, /await expect\(rows\.filter\(\{ hasText: h\.saleB\.name \}\)\)\.toBeVisible\(wait\);/);
  assert.match(after, /await expect\(rows\.filter\(\{ hasText: h\.saleA\.name \}\)\)\.toHaveCount\(0, wait\);/);
  assert.doesNotMatch(after, /panel\.getByText\(h\.sale[AB]\.name\)/);
});

test('S4 customer booking filters initial and reloaded slots with a five-minute margin', () => {
  const declaration = bookingSpec.split('\n').find((line) => line.startsWith('const ahead ='));
  assert.ok(declaration, 'the booking spec must define the slot margin helper');
  const now = Date.parse('2026-12-01T08:00:00+07:00');
  const ahead = vm.runInNewContext(`${declaration}\nahead;`, { Date: { parse: Date.parse, now: () => now } });
  const slots = [60 * 60_000, 4 * 60_000 + 59_000, -60_000, 5 * 60_000]
    .map((offset) => ({ startsAt: new Date(now + offset).toISOString() }));
  assert.deepEqual(Array.from(ahead(slots)), [slots[0], slots[3]]);
  for (const [step, next] of [['s4-hold', 's4-pending'], ['s4-propose', 's4-confirm']]) {
    const body = bookingSpec.slice(bookingSpec.indexOf(`await step('${step}'`), bookingSpec.indexOf(`await step('${next}'`));
    assert.match(body, /let slots = ahead\(await detail\('initial-slots', \(\) => openSlots\(customer, bookingUrl, h\.serviceName\)\)\);/, step);
    assert.match(body, /^\s*slots = ahead\(await detail\('next-slots-body', async \(\) => \(await res\.json\(\)\)\.slots\)\);/m, step);
    assert.doesNotMatch(body, /\bslots\s*=\s*await detail\(/, step);
  }
});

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

const s5Handoff = () => ({ tenantId: id(1), host: 'e2e.spa.localhost', date: '2026-11-25', owner: person(3),
  ktvA: person(4), ktvB: person(5), ktvC: person(6), viewer: person(7),
  appts: Object.fromEntries(['move', 'refuse', 'conflict', 'own'].map((key, n) => [key, { id: id(10 + n), customerName: `Customer ${key}` }])) });

function readS5Handoff(data) {
  const code = scheduleSpec.slice(scheduleSpec.indexOf('const isPerson ='), scheduleSpec.indexOf('const step = async'));
  return vm.runInNewContext(`${code}\ntakeHandoff();`, {
    UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    HANDOFF_DIR: '/zalodata/scripted-zca/e2e/', ROOT_DOMAIN: 'spa.localhost', resolve: (file) => file,
    process: { env: { E2E_S5_HANDOFF: '/zalodata/scripted-zca/e2e/test-s5.json' } },
    readFileSync: () => JSON.stringify(data), rmSync: () => undefined,
  });
}

async function runSetupS5(now) {
  const driver = readFileSync(new URL('../../apps/api/test/smoke/zalo-smoke.ts', import.meta.url), 'utf8');
  const setup = driver.slice(driver.indexOf('async function setupS5('), driver.indexOf('/** Resolves `true`'));
  const js = ts.transpileModule(setup, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const calls = [], staff = [];
  let written, n = 100;
  const RealDate = Date;
  const run = vm.runInNewContext(`${js}\nsetupS5;`, {
    randomBytes: () => Buffer.alloc(3, 1), uuidv7: () => id(30), say: () => undefined,
    StepError: Error, items: (body) => body.items, Intl, Date: now === undefined ? RealDate : { now: () => now },
    createStaff: async (host, token, assignment, name) => {
      const actor = { ...person(40 + staff.length), name };
      staff.push({ actor, assignment });
      return actor;
    },
    writeHandoff: (step, data) => { written = data; },
    expectStatus: async (step, promise, expected) => {
      const response = await promise;
      assert.equal(response.status, expected);
      return response.body;
    },
    call: async (host, method, path, body, token, headers) => {
      calls.push({ method, path, body, headers });
      if (path === '/branches') return { status: 200, body: { items: [{ id: id(60) }] } };
      if (path === '/roles' && method === 'GET') return { status: 200, body: { items: [{ systemKey: 'technician', id: id(61) }] } };
      if (method === 'POST') return { status: path === '/appointments' ? 200 : 201, body: { id: id(n++) } };
      return { status: 200, body: {} };
    },
  });
  await run('e2e.spa.localhost', 'test-token', { tenantId: id(1), owner: person(3) });
  return { calls, staff, written };
}

test('S5 setup builds staff, shifts, own/view roles and four idempotent appointments', async () => {
  const { calls, staff, written } = await runSetupS5();
  const ids = ['ktvA', 'ktvB', 'ktvC', 'viewer'].map((key) => written[key].userId);
  assert.equal(new Set(ids).size, 4);
  assert.equal(calls.filter((c) => c.method === 'PUT' && c.path.includes('/staff-skills/')).length, 3);
  const shifts = calls.filter((c) => c.method === 'PUT' && c.path.includes('/shifts/'));
  assert.equal(shifts.length, 3);
  for (const shift of shifts) assert.equal(shift.body.version, 0);
  const templateOf = (actor) => shifts.find((c) => c.path.includes(`/shifts/${actor.userId}/`)).body.templateIds[0];
  assert.notEqual(templateOf(written.ktvB), templateOf(written.ktvA));
  const appts = calls.filter((c) => c.method === 'POST' && c.path === '/appointments');
  assert.equal(appts.length, 4);
  for (const a of appts) {
    assert.ok(a.headers['Idempotency-Key']);
    assert.match(a.body.startsAt, /\+07:00$/);
  }
  const roles = calls.filter((c) => c.method === 'POST' && c.path === '/roles');
  assert.equal(roles.length, 2);
  const own = roles.find((r) => r.body.grants.every((g) => g.scope === 'own'));
  assert.ok(own);
  assert.equal(own.body.grants.length, 2);
  const view = roles.find((r) => r !== own);
  assert.ok(view.body.grants.every((g) => g.permission !== 'appointment.approve'));
  assert.equal(staff.length, 4);
  for (const key of ['move', 'refuse', 'conflict', 'own']) assert.ok(written.appts[key].id && written.appts[key].customerName);
});

test('S5 setup schedules two Vietnam days ahead', async () => {
  // 2026-11-23 18:00 UTC is already 24 November 01:00 in Vietnam, so the shift date is 26 November.
  const { written } = await runSetupS5(Date.UTC(2026, 10, 23, 18, 0, 0));
  assert.equal(written.date, '2026-11-26');
});

test('S5 handoff rejects a missing appointment, duplicate users and a bad date', () => {
  assert.equal(readS5Handoff(s5Handoff()).appts.conflict.id, id(12));
  const missing = s5Handoff();
  delete missing.appts.conflict;
  assert.throws(() => readS5Handoff(missing), /S5 handoff file is missing or invalid/);
  const duplicate = s5Handoff();
  duplicate.ktvB.userId = duplicate.ktvA.userId.toUpperCase();
  assert.throws(() => readS5Handoff(duplicate), /S5 handoff file is missing or invalid/);
  const badDate = s5Handoff();
  badDate.date = '25/11/2026';
  assert.throws(() => readS5Handoff(badDate), /S5 handoff file is missing or invalid/);
});

test('S5 failures map to exit 44 and 40', () => {
  const mapping = source.slice(source.indexOf('case "$step" in'));
  for (const [step, code] of [['s5-conflict', 44], ['s5-setup', 40]]) {
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step }, encoding: 'utf8',
    });
    assert.equal(result.status, code);
  }
});

test('work schedule UI changes select the browser gate', () => {
  const result = spawnSync('sh', ['scripts/smoke-zalo.sh', '--e2e-paths'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  const paths = new RegExp(result.stdout.trim());
  for (const file of ['components/shifts/schedule-grid.tsx', 'lib/shifts/move.ts', 'app/(main)/(app)/lich-lam-viec/page.tsx'])
    assert.ok(paths.test(`apps/web/${file}`), `browser gate must include ${file}`);
  assert.equal(paths.test('apps/web/components/ui/badge.tsx'), false);
});

test('S5 cleanup always attempts allowlist removal and reports a fixed failure label', async () => {
  const code = scheduleSpec.slice(scheduleSpec.indexOf('async function cleanup(h)'));
  for (const removalFails of [false, true]) {
    const files = [], logs = [];
    const cleanup = vm.runInNewContext(`${code}\ncleanup;`, {
      CONTROL_DIR: '/zalodata/scripted-zca', join,
      rmSync: (file, options) => {
        files.push(file);
        assert.equal(options.force, true);
        if (removalFails) throw new Error('private filesystem error');
      },
      console: { log: (line) => logs.push(line) },
    });
    await cleanup(s5Handoff());
    assert.deepEqual(files, [`/zalodata/scripted-zca/allow/${id(1)}`]);
    assert.deepEqual(logs, removalFails ? ['e2e-zalo: S5 cleanup failed (allowlist)'] : []);
  }
});

const driverSource = () => readFileSync(new URL('../../apps/api/test/smoke/zalo-smoke.ts', import.meta.url), 'utf8');
const transpile = (code) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

async function runSetupS5b({ now, s4Fails } = {}) {
  const driver = driverSource();
  const js = transpile(driver.slice(driver.indexOf('/** The Vietnam calendar date'), driver.indexOf('/** Resolves `true`')));
  const calls = [], writes = [];
  const RealDate = Date;
  class StepError extends Error {
    constructor(step, reason) { super(`${step}: ${reason}`); this.step = step; this.reason = reason; }
  }
  const run = vm.runInNewContext(`${js}\nsetupS5b;`, {
    randomBytes: () => Buffer.alloc(3, 1), say: () => undefined, StepError, Intl,
    Date: now === undefined ? RealDate : { now: () => now },
    setupS4: async (host, token, ctx, emit) => {
      assert.equal(emit, false);
      if (s4Fails) throw new StepError('s4-setup', 'no system role technician');
      return handoff();
    },
    writeHandoff: (step, data) => writes.push({ step, data }),
    expectStatus: async (step, promise, expected) => {
      const response = await promise;
      assert.equal(response.status, expected);
      return response.body;
    },
    call: async (host, method, path, body) => {
      calls.push({ method, path, body });
      return { status: 201, body: { id: id(70) } };
    },
  });
  await run('e2e.spa.localhost', 'test-token', { tenantId: id(1), branchId: id(52), accountId: id(2), owner: person(3) });
  return { calls, writes };
}

test('S5b setup keeps the S4 handoff keys and only adds a shift template', async () => {
  const { calls, writes } = await runSetupS5b();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].step, 's5b-setup');
  const data = writes[0].data;
  for (const key of Object.keys(handoff())) assert.deepEqual(data[key], handoff()[key], key);
  assert.equal(data.templateId, id(70));
  assert.match(data.templateName, /^Ca E2E /);
  assert.match(data.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path === `/branches/${id(52)}/shift-templates`).length, 1);
  assert.equal(calls.filter((c) => c.method === 'PUT' && c.path.includes('/shifts/')).length, 0);
  assert.equal(calls.filter((c) => c.method === 'PUT' && c.path.includes('booking-settings')).length, 0);
  assert.equal(calls.length, 1);
});

test('S5b setup schedules one Vietnam day ahead', async () => {
  // 2026-11-23 18:00 UTC is already 24 November in Vietnam, so tomorrow is 25 November.
  const { writes } = await runSetupS5b({ now: Date.UTC(2026, 10, 23, 18, 0, 0) });
  assert.equal(writes[0].data.date, '2026-11-25');
});

test('a failed s4-setup inside S5b surfaces as s5b-setup', async () => {
  await assert.rejects(runSetupS5b({ s4Fails: true }), (err) => err.step === 's5b-setup' && /technician/.test(err.reason));
});

test('setupS4 emits its handoff only by default', async () => {
  const driver = driverSource();
  const js = transpile(driver.slice(driver.indexOf('async function setupS4('), driver.indexOf('/** Resolves `true`')));
  for (const [args, expected] of [[[], 1], [[false], 0]]) {
    let inbound, writes = 0;
    const roles = ['manager', 'sale', 'technician'].map((systemKey, index) => ({ systemKey, id: id(20 + index) }));
    const run = vm.runInNewContext(`${js}\nsetupS4;`, {
      randomBytes: () => Buffer.alloc(3, 1), uuidv7: () => id(30), join, CONTROL_DIR: '/zalodata/scripted-zca',
      say: () => undefined, StepError: Error, items: (body) => body.items, Intl, Date,
      createStaff: async (host, token, role, name) => ({ ...person(40), name }),
      registerSyntheticDevice: async () => '0123456789abcdef',
      writeFileSync: (file, text) => { inbound = JSON.parse(text); }, renameSync: () => undefined,
      writeHandoff: () => { writes += 1; }, until: async (step, fn) => fn(),
      expectStatus: async (step, promise) => (await promise).body,
      call: async (host, method, path) => {
        if (path === '/roles') return { status: 200, body: { items: roles } };
        if (path === '/services') return { status: 201, body: { id: id(50) } };
        if (path === '/conversations') return { status: 200, body: { items: [{ id: id(51), channelAccountId: id(2) }] } };
        if (path.endsWith('/messages')) return { status: 200, body: { items: [{ direction: 'inbound', text: inbound.text }] } };
        return { status: 200, body: {} };
      },
    });
    const result = await run('e2e.spa.localhost', 'test-token', { tenantId: id(1), branchId: id(52), accountId: id(2), owner: person(3) }, ...args);
    assert.equal(writes, expected);
    assert.equal(result.serviceName.length > 0, true);
  }
});

test('S5b failures map to exit 50, 55 and 57; S4 and S5 mappings are unchanged', () => {
  const mapping = source.slice(source.indexOf('case "$step" in'));
  for (const [step, code] of [['s5b-setup', 50], ['s5b-approve', 55], ['s5b-myday', 57], ['s4-link', 31], ['s5-setup', 40]]) {
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step }, encoding: 'utf8',
    });
    assert.equal(result.status, code, step);
  }
});

test('my-day and leave UI changes select the browser gate', () => {
  const result = spawnSync('sh', ['scripts/smoke-zalo.sh', '--e2e-paths'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  const paths = new RegExp(result.stdout.trim());
  for (const file of ['components/my-day/my-day-page.tsx', 'app/(main)/(app)/lich-cua-toi/page.tsx'])
    assert.ok(paths.test(`apps/web/${file}`), `browser gate must include ${file}`);
  assert.equal(paths.test('apps/web/components/ui/badge.tsx'), false);
});

test('the S5 leave spec is in the browser command and the step mapping stays last', () => {
  const run = source.slice(source.indexOf('e2e-zalo \\\n  zalo-connect-reply'), source.indexOf('case "$step" in'));
  assert.ok(run.includes('s5-schedule-flow.spec.mjs s5-leave-flow.spec.mjs'));
  assert.ok(source.lastIndexOf('s5-leave-flow.spec.mjs') < source.indexOf('case "$step" in'));
  assert.equal(source.indexOf('case "$step" in'), source.lastIndexOf('case "$step" in'));
});

test('setup modes map driver failures to their reserved exit codes', () => {
  const modes = readFileSync(new URL('../../apps/api/test/smoke/smoke-mode.ts', import.meta.url), 'utf8');
  const driver = driverSource();
  const handler = driver.slice(driver.lastIndexOf('} catch (err) {') + 2, driver.lastIndexOf('} finally {') + 1);
  for (const [mode, code] of [['e2e-setup-s3', 20], ['e2e-setup-s4', 30], ['e2e-setup-s5', 40],
    ['e2e-setup-s5b', 50], ['e2e-setup-s6', 60], ['e2e-setup-s7', 70],
    ['e2e-advance-s7', 79], ['e2e-verify-s7', 80], ['e2e-setup-s8', 90], ['e2e-setup-s12', 110], ['e2e-setup-s24', 140], ['e2e-run-s24', 141], ['e2e-verify-s24', 142]]) {
    for (const failure of [new Error('private failure details'), { step: 'login', reason: 'HTTP 500' }]) {
      const process = { exitCode: undefined, stderr: { write: () => undefined } };
      const context = vm.createContext({ process, Error, failure,
        StepError: class { static [Symbol.hasInstance](err) { return typeof err?.step === 'string'; } } });
      vm.runInContext(transpile(`${modes.replaceAll('export ', '')}\nconst MODE = ${JSON.stringify(mode)};\ntry { throw failure; } ${handler}`), context);
      assert.equal(process.exitCode, code, `${mode}: ${failure.step ?? 'unexpected error'}`);
    }
  }
});

test('failed S6 setup runs the S3 cleanup path before exit 60', () => {
  const block = source.slice(source.indexOf('log "e2e setup S6:'), source.indexOf('log "e2e: the browser'));
  const result = spawnSync('sh', ['-c', `
    log() { :; }
    driver() { return 1; }
    cleanup_s3() { printf '%s\\n' "$*"; }
    fail() { exit "$1"; }
    COMPOSE=cleanup_s3
    S3_HANDOFF=/zalodata/scripted-zca/e2e/s3.json
    S6_HANDOFF=/zalodata/scripted-zca/e2e/s6.json
    ${block}
  `], { encoding: 'utf8' });
  assert.equal(result.status, 60);
  assert.match(result.stdout, /E2E_S3_CLEANUP_ONLY=1/);
  assert.match(result.stdout, /E2E_S3_HANDOFF=\/zalodata\/scripted-zca\/e2e\/s3.json/);
  assert.match(result.stdout, /e2e-zalo s3-inbox-flow\.spec\.mjs/);
  assert.ok(source.includes('fail 60 "e2e step s6-setup"'));
});

test('S6 handoff reaches the browser and is removed by the common cleanup', () => {
  assert.ok(source.includes('driver -e SMOKE_MODE=e2e-setup-s6 -e SMOKE_HANDOFF="$S6_HANDOFF"'));
  assert.ok(source.includes('S6_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s6.json'));
  const browser = source.slice(source.indexOf('log "e2e: the browser'), source.indexOf('case "$step" in'));
  assert.ok(browser.includes('-e E2E_S6_HANDOFF="$S6_HANDOFF"'));
  const cleanup = source.slice(source.indexOf('cleanup() {'), source.indexOf('trap cleanup EXIT'));
  assert.ok(cleanup.includes('"$S6_HANDOFF" "$S6_HANDOFF.tmp"'));
});

test('campaign UI changes select the browser gate without widening it to customers or the API', () => {
  const result = spawnSync('sh', ['scripts/smoke-zalo.sh', '--e2e-paths'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  const paths = new RegExp(result.stdout.trim());
  for (const file of ['apps/web/components/campaign/campaign-wizard.tsx', 'apps/web/lib/campaign/api.ts',
    'apps/web/app/(main)/(app)/campaign/moi/page.tsx', 'apps/web/app/(main)/(app)/cai-dat/campaign/page.tsx'])
    assert.ok(paths.test(file), `browser gate must include ${file}`);
  for (const file of ['apps/web/components/customer/x.tsx', 'apps/api/src/modules/campaign/x.ts'])
    assert.equal(paths.test(file), false, file);
});

for (const [step, code] of [
  ['s6-login', 61], ['s6-segment', 62], ['s6-campaign', 63], ['s6-approve', 64],
  ['s6-send', 65], ['s6-reply', 66], ['s6-stop', 67], ['s6-label', 68],
]) {
  test(`S6 failure at ${step} maps to exit ${code}`, () => {
    const mapping = source.slice(source.indexOf('case "$step" in'));
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step }, encoding: 'utf8',
    });
    assert.equal(result.status, code, step);
  });
}

for (const [step, code] of [['s4-exact', 81], ['s4-overlap', 82], ['s4-confirm', 39]]) {
  test(`S4 failure at ${step} maps to exit ${code}`, () => {
    const mapping = source.slice(source.indexOf('case "$step" in'));
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step }, encoding: 'utf8',
    });
    assert.equal(result.status, code, step);
  });
}

test('the S6 campaign spec precedes S7 in the browser command', () => {
  const browser = source.slice(source.indexOf('log "e2e: the browser'), source.indexOf('case "$step" in'));
  assert.match(browser, /s5-leave-flow\.spec\.mjs\s+s6-campaign-flow\.spec\.mjs\s+\\?\s*s7-campaign-flow\.spec\.mjs\s+s7-customer-flow\.spec\.mjs\s+\\?\s*s8-inventory-flow\.spec\.mjs\s+\\?\s*s12-customer-booking\.spec\.mjs\s+>"\$E2E_OUT"/);
});

const campaignSpec = () => readFileSync(new URL('./s6-campaign-flow.spec.mjs', import.meta.url), 'utf8');

test('S6 uses the conservative Vietnam send window at both margins', () => {
  const spec = campaignSpec();
  const code = spec.slice(spec.indexOf('const vnClock ='), spec.indexOf('/** The real UI'));
  const inside = vm.runInNewContext(`${code}\ninSendWindow;`, { Intl, Date });
  for (const [hm, expected] of [
    ['00:00', false], ['07:59', false], ['08:00', false], ['08:04', false], ['08:05', true],
    ['19:39', true], ['19:40', false], ['19:59', false], ['20:00', false], ['23:59', false],
  ]) assert.equal(inside(Date.parse(`2026-11-27T${hm}:00+07:00`)), expected, hm);
});

test('S6 scheduling respects the branch lead time and rolls over the Vietnam date', () => {
  const spec = campaignSpec();
  const code = spec.slice(spec.indexOf('function earliestStart('), spec.indexOf('/** The wizard'));
  const choose = vm.runInNewContext(`${code}\nearliestStart;`, { Date });
  const options = Array.from({ length: 24 }, (_, n) => `${String(8 + Math.floor(n / 2)).padStart(2, '0')}:${n % 2 ? '30' : '00'}`);
  for (const [hm, leadMs, date, time] of [
    ['07:39:59', 1_200_000, '2026-11-27', '08:00'], ['07:40:00', 1_200_000, '2026-11-27', '08:00'],
    ['07:45:00', 1_200_000, '2026-11-27', '08:30'], ['07:59:00', 1_200_000, '2026-11-27', '08:30'],
    ['08:04:00', 1_200_000, '2026-11-27', '08:30'], ['08:05:00', 30_000, '2026-11-27', '08:30'],
    ['19:10:00', 1_200_000, '2026-11-27', '19:30'], ['19:10:01', 1_200_000, '2026-11-28', '08:00'],
    ['19:29:00', 30_000, '2026-11-27', '19:30'], ['19:29:45', 30_000, '2026-11-28', '08:00'],
    ['19:40:00', 1_200_000, '2026-11-28', '08:00'], ['23:59:00', 1_200_000, '2026-11-28', '08:00'],
  ]) {
    const selected = choose(options, Date.parse(`2026-11-27T${hm}+07:00`), leadMs);
    assert.equal(selected.date, date, hm);
    assert.equal(selected.time, time, hm);
    assert.equal(selected.ms, Date.parse(`${date}T${time}:00+07:00`), hm);
  }
});

function campaignTiming(stepMs, inside, now) {
  const spec = campaignSpec();
  const helpers = spec.slice(spec.indexOf('function earliestStart('), spec.indexOf('/** The wizard'));
  const campaign = spec.slice(spec.indexOf("await step('s6-campaign'"), spec.indexOf("await step('s6-approve'"));
  const timing = campaign.slice(campaign.indexOf('const now = Date.now();'), campaign.indexOf('const rewrites ='));
  const slot = campaign.split('\n').find((line) => line.includes('const start = earliestStart('));
  assert.ok(slot);
  class Clock extends Date { static now() { return now; } }
  return vm.runInNewContext(`${helpers}
    const chooseSlot = earliestStart;
    let chosenLead;
    earliestStart = (options, now, lead) => {
      chosenLead = lead;
      return chooseSlot(options, now, lead);
    };
    ${timing}
    ${slot}
    ({ fixedStartsAt, start, chosenLead });`, {
    STEP_MS: stepMs, Date: Clock, inside, sentCount: undefined, inSendWindow: () => inside,
    options: Array.from({ length: 24 }, (_, n) => `${String(8 + Math.floor(n / 2)).padStart(2, '0')}:${n % 2 ? '30' : '00'}`),
  });
}

test('S6 inside start and UI slot share the step-based lead capped at 15 minutes', () => {
  const now = Date.parse('2026-11-27T19:39:00+07:00');
  for (const [stepMs, lead] of [
    [60_000, 150_000], [1_000, 32_000], [300_000, 630_000], [435_000, 900_000], [600_000, 900_000],
  ]) {
    const plan = campaignTiming(stepMs, true, now);
    assert.equal(plan.fixedStartsAt, new Date(now + lead).toISOString(), `fixed start, STEP_MS=${stepMs}`);
    assert.equal(plan.chosenLead, lead, `UI lead, STEP_MS=${stepMs}`);
    assert.ok(plan.start.ms >= now + lead);
    assert.ok(Date.parse(plan.fixedStartsAt) < Date.parse('2026-11-27T20:00:00+07:00'));
  }
});

test('S6 outside slot covers the full test budget with a 20-minute floor', () => {
  const now = Date.parse('2026-11-27T07:45:00+07:00');
  for (const [stepMs, lead, time] of [
    [1_000, 1_200_000, '08:30'], [60_000, 1_200_000, '08:30'],
    [120_000, 1_260_000, '08:30'], [600_000, 5_100_000, '09:30'],
  ]) {
    const plan = campaignTiming(stepMs, false, now);
    assert.equal(plan.chosenLead, lead, `outside lead, STEP_MS=${stepMs}`);
    assert.equal(plan.fixedStartsAt, null);
    assert.equal(plan.start.time, time);
    assert.ok(plan.start.ms >= now + lead);
  }
});

test('S6 start rewrite changes only string startsAt on campaign creates and updates', async () => {
  const spec = campaignSpec();
  const begin = spec.indexOf('async function rewriteStartsAt(');
  assert.notEqual(begin, -1, 'the inside-window timing rewrite must exist');
  const code = spec.slice(begin, spec.indexOf('/** The wizard'));
  const install = vm.runInNewContext(`${code}\nrewriteStartsAt;`, { URL });
  let handler, pattern;
  const fixed = '2026-11-27T01:07:00.000Z';
  const count = await install({ route: async (matcher, fn) => { pattern = matcher; handler = fn; } }, fixed);
  let changed = 0;
  for (const [method, path, body, rewrite] of [
    ['POST', '/api/campaigns', { name: 'Fixture', startsAt: '2026-11-28T01:00:00.000Z', segmentId: id(1) }, true],
    ['PATCH', `/api/campaigns/${id(2)}`, { version: 1, startsAt: '2026-11-28T01:30:00.000Z', template: 'Fixture' }, true],
    ['POST', '/api/campaigns', { name: 'Draft', startsAt: null }, false],
    ['PATCH', `/api/campaigns/${id(2)}`, { version: 2, name: 'Fixture' }, false],
    ['GET', '/api/campaigns', undefined, false],
    ['DELETE', `/api/campaigns/${id(2)}`, { startsAt: 'unchanged' }, false],
    ['POST', `/api/campaigns/${id(2)}/submit`, { version: 3 }, false],
  ]) {
    let continued = false, overrides;
    const before = JSON.stringify(body);
    const url = `http://e2e.spa.localhost${path}`;
    if (pattern.test(url)) await handler({
      request: () => ({ method: () => method, url: () => url, postDataJSON: () => body }),
      continue: async (options) => { continued = true; overrides = options; },
    });
    if (rewrite) {
      assert.equal(continued, true);
      assert.deepEqual(JSON.parse(overrides.postData), { ...body, startsAt: fixed });
      assert.deepEqual(Object.keys(overrides), ['postData']);
      changed += 1;
    } else assert.equal(overrides, undefined);
    assert.equal(JSON.stringify(body), before, 'the original body is not mutated');
    assert.equal(count(), changed);
  }
  assert.equal(count(), 2);
});

test('S6 handoff is consumed once and rejects duplicate actors or an invalid account', () => {
  const spec = campaignSpec();
  const code = spec.slice(spec.indexOf('const isPerson ='), spec.indexOf('const step = async'));
  const fixture = () => ({ tenantId: id(1), accountId: id(2), conversationId: id(8), customerId: id(9),
    customerUid: '9000000000000000001', host: 'e2e.spa.localhost', owner: person(3), manager: person(4), saleA: person(5) });
  const consume = (data, removed) => vm.runInNewContext(`${code}\ntakeHandoff();`, {
    UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    HANDOFF_DIR: '/zalodata/scripted-zca/e2e/', ROOT_DOMAIN: 'spa.localhost', resolve: (file) => file,
    process: { env: { E2E_S6_HANDOFF: '/zalodata/scripted-zca/e2e/test-s6.json' } },
    readFileSync: () => JSON.stringify(data), rmSync: (file) => removed.push(file),
  });
  const removed = [];
  assert.equal(consume(fixture(), removed).accountId, id(2));
  for (const change of [
    (h) => { h.saleA.userId = h.manager.userId.toUpperCase(); },
    (h) => { h.manager.login = h.owner.login.toUpperCase(); },
    (h) => { h.accountId = '../other-account'; },
  ]) {
    const data = fixture();
    change(data);
    assert.throws(() => consume(data, removed), /S6 handoff file is missing or invalid/);
  }
  assert.deepEqual(removed, Array(4).fill('/zalodata/scripted-zca/e2e/test-s6.json'));
});

test('S6 step failures print exactly one safe marker without private error details', async () => {
  const spec = campaignSpec();
  const code = spec.slice(spec.indexOf('const step = async'), spec.indexOf('async function personPage('));
  const logs = [];
  const step = vm.runInNewContext(`${code}\nstep;`, {
    STEP_MS: 1_000, test: { step: async (name, fn) => fn() }, console: { log: (line) => logs.push(line) },
  });
  await assert.rejects(step('s6-segment', async () => { throw new Error('private message content'); }),
    (err) => err.message === 'e2e-zalo: step s6-segment failed' && err.cause === undefined);
  assert.deepEqual(logs, ['e2e-zalo: FAILED at s6-segment']);
});

const s7Fixture = () => ({ tenantId: id(1), accountId: id(2), branchId: id(10),
  conversationId: id(8), customerId: id(9), appointmentId: id(11), date: '2026-12-01',
  customerUid: '9000000000000000001', host: 'e2e.spa.localhost', serviceName: 'S7 service',
  owner: person(3), manager: person(4), saleA: person(5),
  importPath: '/zalodata/scripted-zca/e2e/test-s7-import.xlsx',
  exportPath: '/zalodata/scripted-zca/e2e/test-s7-export.xlsx',
  importedNames: ['S7SWEEP-IMP-ABC-A', 'S7SWEEP-IMP-ABC-B'] });

function s7Driver(bindings = {}) {
  const driver = driverSource();
  const code = driver.slice(driver.indexOf('function s7Files('), driver.indexOf('/** Resolves `true`'));
  return vm.runInNewContext(`${transpile(code)}\n({ s7Files, readS7Handoff, advanceS7, verifyS7, setupS7 });`, {
    CONTROL_DIR: '/zalodata/scripted-zca', HANDOFF: '/zalodata/scripted-zca/e2e/test-s7.json',
    resolve: (...paths) => join(...paths), dirname: (file) => file.slice(0, file.lastIndexOf('/')), join,
    StepError: class extends Error { constructor(step, reason) { super(reason); this.step = step; this.reason = reason; } },
    readFileSync: () => JSON.stringify(s7Fixture()), writeFileSync: () => undefined, renameSync: () => undefined,
    Date, setTimeout, intEnv: () => 1, ...bindings,
  });
}

test('S7 handoff paths cannot escape the run, and both specs validate the complete shape', () => {
  const files = s7Driver().s7Files();
  assert.equal(files.importPath, s7Fixture().importPath);
  assert.equal(files.exportPath, s7Fixture().exportPath);
  assert.throws(() => s7Driver({ HANDOFF: '/zalodata/scripted-zca/e2e/../other-s7.json' }).s7Files());
  for (const filename of ['s7-campaign-flow.spec.mjs', 's7-customer-flow.spec.mjs']) {
    const spec = readFileSync(new URL(filename, import.meta.url), 'utf8');
    const code = spec.slice(spec.indexOf('const isPerson ='), spec.indexOf('const step = async'));
    const consume = (data) => vm.runInNewContext(`${code}\ntakeHandoff();`, {
      UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      HANDOFF_DIR: '/zalodata/scripted-zca/e2e/', ROOT_DOMAIN: 'spa.localhost',
      resolve: (file) => file, readFileSync: () => JSON.stringify(data),
      process: { env: { E2E_S7_HANDOFF: '/zalodata/scripted-zca/e2e/test-s7.json' } },
    });
    assert.equal(consume(s7Fixture()).appointmentId, id(11));
    for (const change of [
      (h) => { delete h.appointmentId; }, (h) => { h.saleA.userId = h.manager.userId; },
      (h) => { h.importPath = '/tmp/private.xlsx'; }, (h) => { h.owner.password = ''; },
    ]) {
      const h = s7Fixture(); change(h);
      assert.throws(() => consume(h), /S7 handoff file is missing or invalid/);
    }
  }
});

test('S7 watcher validates UUID before tenant access and acknowledges only enrolled recipients', async () => {
  let accesses = 0;
  for (const campaignId of ['../other', "x' OR true", id(20)]) {
    const writes = [], renames = [];
    const driver = s7Driver({
      existsSync: () => true,
      readFileSync: (file) => JSON.stringify(file.endsWith('.json') ? s7Fixture() : { campaignId }),
      withTenant: async () => { throw new Error('due_at fixture updates require the schema owner'); },
      asOwnerTenant: async (tenant, fn) => { accesses++; assert.equal(tenant, id(1)); return fn({ query: async (query, values) => {
        assert.deepEqual(Array.from(values), [campaignId, id(2), id(1)]);
        assert.match(query, /c\.tenant_id = \$3::uuid/);
        assert.match(query, /r\.status = 'pending'/);
        assert.match(query, /r\.enrollment_id IS NOT NULL/);
        return { rows: [{ id: id(30) }] };
      } }); },
      writeFileSync: (file, text) => writes.push({ file, text }), renameSync: (from, to) => renames.push({ from, to }),
    });
    if (campaignId !== id(20)) await assert.rejects(driver.advanceS7(), (err) => err.step === 's7-advance');
    else {
      await driver.advanceS7();
      assert.equal(JSON.parse(writes[0].text).campaignId, campaignId);
      assert.equal(renames[0].to, '/zalodata/scripted-zca/e2e/test-s7-advance.done');
    }
  }
  assert.equal(accesses, 1);
});

test('S7 import and export close the footer button when the dialog also has a close icon', async () => {
  const spec = readFileSync(new URL('./s7-customer-flow.spec.mjs', import.meta.url), 'utf8');
  const closes = [...spec.matchAll(/await dialog[^\n]*name: 'Đóng'[^\n]*\.click\(\);/g)];
  assert.equal(closes.length, 2);
  let clicked = 0;
  const dialog = {
    getByRole: () => { throw new Error('strict mode violation: two Đóng buttons'); },
    locator: (selector) => {
      assert.equal(selector, 'footer');
      return { getByRole: (role, options) => {
        assert.equal(role, 'button');
        assert.equal(options.name, 'Đóng');
        assert.equal(options.exact, true);
        return { click: async () => { clicked++; } };
      } };
    },
  };
  for (const [close] of closes) await vm.runInNewContext(`(async () => { ${close} })();`, { dialog });
  assert.equal(clicked, 2);
});

test('S7 watcher timeout uses the eight-step budget and maps to exit 79', async () => {
  let now = 0;
  const driver = s7Driver({ existsSync: () => false, Date: { now: () => (now += 1_000) },
    setTimeout: (fn) => { fn(); return 0; } });
  await assert.rejects(driver.advanceS7(), (err) => err.step === 's7-advance' && err.reason === 'timeout');
  assert.equal(now, 9_000);
});

test('S7 verifies row identity, count and phone masks without printing workbook cells', async () => {
  for (const [phones, names, ok] of [
    [['09xx xxx 123', '09xx xxx 456'], s7Fixture().importedNames, true],
    [['0912345678', '09xx xxx 456'], s7Fixture().importedNames, false],
    [['09xx xxx 123'], s7Fixture().importedNames.slice(0, 1), false],
    [['09xx xxx 123', '09xx xxx 456'], ['Other', 'Other'], false],
  ]) {
    const driver = s7Driver({ CUSTOMER_EXPORT_HEADERS: ['Họ tên', 'Số điện thoại'],
      readFileSync: (file) => file.endsWith('.json') ? JSON.stringify(s7Fixture()) : new Uint8Array(),
      readXlsx: async () => ({ rows: phones.map((phone, i) => ({ cells: [{ text: names[i] }, { text: phone }] })) }),
    });
    if (ok) await driver.verifyS7();
    else await assert.rejects(driver.verifyS7(), (err) => err.step === 's7-verify' && !/0912345678|Other/.test(err.message));
  }
});

test('S7 browser steps map to 71-78 and driver exits remain reserved', () => {
  const mapping = source.slice(source.indexOf('case "$step" in'));
  const steps = ['login', 'campaign', 'approve', 'complete', 'send', 'reply', 'import', 'export'];
  for (const [index, suffix] of steps.entries()) {
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step: `s7-${suffix}` }, encoding: 'utf8',
    });
    assert.equal(result.status, 71 + index);
  }
  for (const part of ['SMOKE_MODE=e2e-setup-s7', 'SMOKE_MODE=e2e-advance-s7', 'SMOKE_MODE=e2e-verify-s7',
    '-e E2E_S7_HANDOFF="$S7_HANDOFF"', 'kill "$S7_WATCHER_PID"', 'fail 70', 'fail 80']) assert.ok(source.includes(part), part);
});

// Tests-only S8 stage: missing wiring must fail assertions, never module loading.
function inventorySpec() {
  const file = new URL('./s8-inventory-flow.spec.mjs', import.meta.url);
  assert.ok(existsSync(file), 'S8 browser handoff consumer is not wired');
  return readFileSync(file, 'utf8');
}

const s8Fixture = () => ({ tenantId: id(1), branchId: id(2), host: 'e2e.spa.localhost',
  owner: person(3), ktv: person(4), otherKtv: person(5), sale: person(6),
  serviceId: id(7), serviceName: 'S8 service', customerId: id(8), customerName: 'S8 customer',
  appointmentId: id(9), date: '2026-12-01' });

test('S8 setup runs after owner authentication and returns before connecting a gateway', async () => {
  const driver = driverSource();
  const begin = driver.indexOf('async function run()');
  const end = driver.indexOf('\ntry {', begin);
  assert.ok(begin >= 0 && end > begin);
  const calls = [];
  const h = s8Fixture();
  const run = vm.runInNewContext(`${transpile(driver.slice(begin, end))}\nrun;`, {
    MODE: 'e2e-setup-s8', readSettings: () => undefined, say: () => undefined,
    setupTenant: async (options) => {
      calls.push('tenant');
      assert.equal(options.inventory, true, 'only S8 must request the inventory plan');
      return { tenant: { tenantId: h.tenantId, activation: { token: 'private-activation' } },
        email: h.owner.login, host: h.host };
    },
    loginOwner: async () => { calls.push('login'); return { token: 'private-token', password: h.owner.password }; },
    setupS8: async (host, token, context) => {
      calls.push('inventory');
      assert.equal(host, h.host);
      assert.equal(token, 'private-token');
      assert.equal(context.tenantId, h.tenantId);
      assert.equal(context.owner.login, h.owner.login);
      assert.equal(context.owner.password, h.owner.password);
    },
    connectAccount: () => assert.fail('S8 setup must not connect a gateway'),
  });
  assert.equal(await run(), false);
  assert.deepEqual(calls, ['tenant', 'login', 'inventory']);
});

test('S8 handoff writer publishes credentials privately and atomically with safe failures', () => {
  const driver = driverSource();
  const code = driver.slice(driver.indexOf('function writeHandoff('), driver.indexOf('const newPassword ='));
  for (const failing of [false, true]) {
    const writes = [], renames = [];
    const write = vm.runInNewContext(`${transpile(code)}\nwriteHandoff;`, {
      HANDOFF: '/zalodata/scripted-zca/e2e/test-s8.json', dirname: () => '/zalodata/scripted-zca/e2e',
      mkdirSync: () => undefined,
      writeFileSync: (file, text, options) => {
        writes.push({ file, text, options });
        if (failing) throw new Error('private password');
      },
      renameSync: (from, to) => renames.push([from, to]),
      StepError: class extends Error { constructor(step, reason) { super(reason); this.step = step; } },
    });
    if (failing) {
      assert.throws(() => write('s8-setup', s8Fixture()),
        (err) => err.step === 's8-setup' && err.message === 'cannot write the e2e handoff file');
      assert.equal(renames.length, 0);
    } else {
      write('s8-setup', s8Fixture());
      assert.deepEqual(JSON.parse(writes[0].text), s8Fixture());
      assert.equal(writes[0].file, '/zalodata/scripted-zca/e2e/test-s8.json.tmp');
      assert.equal(writes[0].options.mode, 0o600);
      assert.equal(writes[0].options.flag, 'wx');
      assert.deepEqual(renames, [[writes[0].file, '/zalodata/scripted-zca/e2e/test-s8.json']]);
    }
  }
});

test('S8 handoff consumes private files on success, missing files and invalid actors', () => {
  const spec = inventorySpec();
  const begin = spec.indexOf('const isPerson ='), end = spec.indexOf('const step = async');
  assert.ok(begin >= 0 && end > begin, 'S8 must expose the guarded handoff reader before step handling');
  const removed = [];
  const file = '/zalodata/scripted-zca/e2e/test-s8.json';
  const consume = (data, path = file) => vm.runInNewContext(`${spec.slice(begin, end)}\ntakeHandoff();`, {
    UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    HANDOFF_DIR: '/zalodata/scripted-zca/e2e/', ROOT_DOMAIN: 'spa.localhost', resolve: (path) => join(path),
    process: { env: { E2E_S8_HANDOFF: path } },
    readFileSync: () => { if (data === undefined) throw new Error('private missing file'); return data; },
    rmSync: (path, options) => { assert.equal(options.force, true); removed.push(path); },
  });
  assert.equal(consume(JSON.stringify(s8Fixture())).appointmentId, id(9));
  let attempts = 1;
  for (const key of ['owner', 'ktv', 'otherKtv', 'sale']) {
    for (const change of [
      (h) => { delete h[key]; },
      (h) => { h[key].password = ''; },
      (h) => { h[key].userId = 'not-a-uuid'; },
      (h) => { const other = key === 'owner' ? 'ktv' : 'owner'; h[key].userId = h[other].userId.toUpperCase(); },
      (h) => { const other = key === 'owner' ? 'ktv' : 'owner'; h[key].login = h[other].login.toUpperCase(); },
    ]) {
      const h = s8Fixture(); change(h);
      assert.throws(() => consume(JSON.stringify(h)), /S8 handoff file is missing or invalid/);
      attempts++;
    }
  }
  for (const data of [undefined, '{', JSON.stringify({ ...s8Fixture(), appointmentId: '../other' })]) {
    assert.throws(() => consume(data), /S8 handoff file is missing or invalid/);
    attempts++;
  }
  assert.deepEqual(removed, Array(attempts).fill(file));
  for (const path of ['/tmp/private.json', '/zalodata/scripted-zca/e2e/../private.json', ''])
    assert.throws(() => consume(JSON.stringify(s8Fixture()), path), /E2E_S8_HANDOFF must be under the e2e handoff directory/);
  assert.equal(removed.length, attempts, 'never remove an untrusted path');
});

test('S8 shell setup follows S7 and forwards its handoff to the appended browser journey', () => {
  assert.ok(source.includes('\nS8_HANDOFF=\n'), 'S8 cleanup variable must be initialized before traps');
  assert.ok(source.includes('S8_HANDOFF=/zalodata/scripted-zca/e2e/$RUN_ID-s8.json'));
  const invocation = 'driver -e SMOKE_MODE=e2e-setup-s8 -e SMOKE_HANDOFF="$S8_HANDOFF"';
  const setupAt = source.indexOf(invocation), browserAt = source.indexOf('log "e2e: the browser');
  assert.ok(setupAt > source.indexOf('SMOKE_MODE=e2e-setup-s7') && setupAt < browserAt,
    'S8 setup must follow S7 and precede the browser');
  const browser = source.slice(browserAt, source.indexOf('case "$step" in'));
  assert.ok(browser.includes('-e E2E_S8_HANDOFF="$S8_HANDOFF"'));
  assert.match(browser, /zalo-connect-reply\.spec\.mjs s3-inbox-flow\.spec\.mjs s4-booking-flow\.spec\.mjs/);
  assert.match(browser, /s7-customer-flow\.spec\.mjs\s+\\?\s*s8-inventory-flow\.spec\.mjs\s+\\?\s*s12-customer-booking\.spec\.mjs\s+>"\$E2E_OUT"/);
});

test('failed S8 setup cleans S3 before mapped exit 90', () => {
  const begin = source.indexOf('log "e2e setup S8:');
  assert.notEqual(begin, -1, 'S8 shell setup is not wired');
  const block = source.slice(begin, source.indexOf('log "e2e: the browser'));
  const result = spawnSync('sh', ['-c', `
    log() { :; }
    driver() { return 1; }
    cleanup_s3() { printf '%s\\n' "$*"; }
    fail() { exit "$1"; }
    COMPOSE=cleanup_s3
    S3_HANDOFF=/zalodata/scripted-zca/e2e/s3.json
    S8_HANDOFF=/zalodata/scripted-zca/e2e/s8.json
    ${block}
  `], { encoding: 'utf8' });
  assert.equal(result.status, 90);
  assert.match(result.stdout, /E2E_S3_CLEANUP_ONLY=1/);
  assert.match(result.stdout, /E2E_S3_HANDOFF=\/zalodata\/scripted-zca\/e2e\/s3.json/);
  assert.match(result.stdout, /e2e-zalo s3-inbox-flow\.spec\.mjs/);
});

test('common cleanup removes S8 final and temporary handoffs on success and failure', () => {
  const cleanup = source.slice(source.indexOf('cleanup() {'), source.indexOf('trap cleanup EXIT'));
  assert.ok(cleanup.includes('"$S8_HANDOFF" "$S8_HANDOFF.tmp"'), 'S8 private files must join common cleanup');
  const dir = mkdtempSync(join(tmpdir(), 'e2e-cleanup-'));
  const commandLog = join(dir, 'commands');
  try {
    for (const status of [0, 1]) {
      writeFileSync(commandLog, '', { mode: 0o600 });
      const result = spawnSync('sh', ['-c', `
      docker() { :; }
      compose() { printf '%s\\n' "$*" >>"$CLEANUP_COMMAND_LOG"; }
      COMPOSE=compose
      WORKER_SWAPPED=1
      S8_HANDOFF=/zalodata/scripted-zca/e2e/test-s8.json
      ${cleanup}
      (exit ${status})
      cleanup
    `], { encoding: 'utf8', env: { ...process.env, CLEANUP_COMMAND_LOG: commandLog } });
      assert.equal(result.status, status);
      const commands = readFileSync(commandLog, 'utf8');
      assert.match(commands, /-f .*\/test-s8\.json \/zalodata\/scripted-zca\/e2e\/test-s8\.json\.tmp/);
      assert.match(commands, /up -d worker/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S8 setup and browser failure markers map precisely to 90-99', () => {
  const mapping = source.slice(source.indexOf('case "$step" in'));
  for (const [index, suffix] of ['setup', 'login', 'product', 'norm', 'order', 'receive', 'extra', 'complete', 'dashboard', 'navigation'].entries()) {
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step: `s8-${suffix}` }, encoding: 'utf8',
    });
    assert.equal(result.status, 90 + index, `s8-${suffix}`);
  }
});

test('S8 browser failures emit one fixed marker without private error details', async () => {
  const spec = inventorySpec();
  const begin = spec.indexOf('const step = async'), end = spec.indexOf('async function personPage(');
  assert.ok(begin >= 0 && end > begin);
  const logs = [];
  const step = vm.runInNewContext(`${spec.slice(begin, end)}\nstep;`, {
    STEP_MS: 1_000, test: { step: async (name, fn) => fn() }, console: { log: (line) => logs.push(line) },
  });
  await assert.rejects(step('s8-login', async () => { throw new Error('private password'); }),
    (err) => err.message === 'e2e-zalo: step s8-login failed' && err.cause === undefined);
  assert.deepEqual(logs.filter((line) => line.startsWith('e2e-zalo: FAILED at ')), ['e2e-zalo: FAILED at s8-login']);
  assert.ok(logs.every((line) => !line.includes('private password')));
});

test('S8 fetch capture preserves streamed Requests and correlates the exact UI POST key', async () => {
  const spec = inventorySpec();
  const begin = spec.indexOf('function observeInventorySubmission(');
  const end = spec.indexOf("test('S8 inventory:", begin);
  assert.ok(begin >= 0 && end > begin, 'S8 must capture the upload before native fetch consumes it');
  for (const path of [`/inventory/purchase-orders/${id(1)}/receipts`, `/inventory/appointments/${id(2)}/consumption`]) {
    const url = `http://e2e.spa.localhost/api${path}`;
    const calls = [], bodies = [];
    let nativeFails = false;
    const response = new Response('native response', { status: 201 });
    const native = async function (...args) {
      calls.push({ receiver: this, args });
      if (nativeFails) throw new Error('native failure');
      const [input, init] = args;
      if (input instanceof Request) {
        assert.equal(input.bodyUsed, false, 'capture must not consume the original upload');
        bodies.push(await input.json());
      } else bodies.push(JSON.parse(init.body));
      return response;
    };
    const window = { fetch: native };
    const install = vm.runInNewContext(`${spec.slice(begin, end)}\nobserveInventorySubmission;`, {
      window, location: new URL('http://e2e.spa.localhost/lich-hen'), Request, Headers, URL,
    });
    const capture = install(path);
    const streamed = (target, key) => new Request(target, {
      method: 'POST', headers: { 'Idempotency-Key': key, 'Content-Type': 'application/json' },
      body: new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"lines":[{"enteredQuantity":"5"}],"note":"fixture"}'));
        controller.close();
      } }), duplex: 'half',
    });
    const input = streamed(url, 'ui-key');
    const init = { credentials: 'include', signal: new AbortController().signal };
    try {
      assert.equal(await window.fetch(input, init), response);
      assert.equal(calls[0].receiver, window);
      assert.equal(calls[0].args[0], input);
      assert.equal(calls[0].args[1], init);
      assert.deepEqual(JSON.parse(JSON.stringify(capture.take('ui-key'))), bodies[0]);
      assert.throws(() => capture.take('ui-key'), /S8 request capture is missing or invalid/);

      // No Request conversion or cloning for unrelated Next/RSC/auth or another inventory path.
      for (const target of ['/api/auth/refresh', '/kho?_rsc=fixture',
        `/api${path}/other`, `http://other.spa.localhost/api${path}`]) {
        const unrelated = streamed(new URL(target, url), 'unrelated-key');
        unrelated.clone = () => assert.fail('unrelated requests must pass through without cloning');
        assert.equal(await window.fetch(unrelated), response);
        assert.equal(calls.at(-1).args.length, 1);
        assert.equal(calls.at(-1).args[0], unrelated);
        assert.throws(() => capture.take('unrelated-key'), /S8 request capture is missing or invalid/);
      }

      // Relative string and URL inputs retain their original identity and options, too.
      for (const target of [`/api${path}`, new URL(url)]) {
        const options = { method: 'POST', headers: { 'Idempotency-Key': 'relative-key' }, body: '{"lines":[]}' };
        assert.equal(await window.fetch(target, options), response);
        assert.equal(calls.at(-1).args[0], target);
        assert.equal(calls.at(-1).args[1], options);
        assert.deepEqual(JSON.parse(JSON.stringify(capture.take('relative-key'))), { lines: [] });
      }
      await window.fetch(streamed(url, 'actual-key'));
      assert.throws(() => capture.take('wrong-key'), /S8 request capture is missing or invalid/);
      await window.fetch(streamed(url, 'cleanup-key'));
    } finally {
      capture.dispose();
    }
    assert.equal(window.fetch, native, 'cleanup must restore native fetch');
    assert.throws(() => capture.take('cleanup-key'), /S8 request capture is missing or invalid/);
    capture.dispose();
    assert.equal(window.fetch, native, 'cleanup must be idempotent');
    const failedCapture = install(path);
    nativeFails = true;
    try {
      await assert.rejects(window.fetch(streamed(url, 'failed-key')), /native failure/);
    } finally {
      failedCapture.dispose();
    }
    assert.equal(window.fetch, native, 'native rejection must still allow cleanup');
    assert.throws(() => failedCapture.take('failed-key'), /S8 request capture is missing or invalid/);
  }
});

test('S12 setup block sits after S8 and before the browser, with one driver call', () => {
  const begin = source.indexOf('log "e2e setup S12:');
  assert.ok(begin > source.indexOf('log "e2e setup S8:'), 'S12 block must follow S8');
  const block = source.slice(begin, source.indexOf('log "e2e: the browser'));
  assert.equal(block.match(/^driver /gm).length, 1);
  assert.match(block, /driver -e SMOKE_MODE=e2e-setup-s12 -e SMOKE_HANDOFF="\$S12_HANDOFF"/);
  assert.equal((source.match(/fail 110/g) ?? []).length, 1);
  assert.match(source.slice(source.indexOf('log "e2e: the browser'), source.indexOf('case "$step" in')),
    /-e E2E_S12_HANDOFF="\$S12_HANDOFF"/);
});

test('S12 failed setup cleans S3 before mapped exit 110', () => {
  const block = source.slice(source.indexOf('log "e2e setup S12:'), source.indexOf('log "e2e: the browser'));
  const result = spawnSync('sh', ['-c', `
    log() { :; }
    driver() { return 1; }
    cleanup_s3() { printf '%s\\n' "$*"; }
    fail() { exit "$1"; }
    COMPOSE=cleanup_s3
    S3_HANDOFF=/zalodata/scripted-zca/e2e/s3.json
    S12_HANDOFF=/zalodata/scripted-zca/e2e/s12.json
    ${block}
  `], { encoding: 'utf8' });
  assert.equal(result.status, 110);
  assert.match(result.stdout, /E2E_S3_CLEANUP_ONLY=1/);
  assert.match(result.stdout, /e2e-zalo s3-inbox-flow\.spec\.mjs/);
});

test('S12 common cleanup removes the final and temporary handoffs on success and failure', () => {
  const cleanup = source.slice(source.indexOf('cleanup() {'), source.indexOf('trap cleanup EXIT'));
  assert.ok(cleanup.includes('"$S12_HANDOFF" "$S12_HANDOFF.tmp"'));
  const dir = mkdtempSync(join(tmpdir(), 'e2e-cleanup-'));
  const commandLog = join(dir, 'commands');
  try {
    for (const status of [0, 1]) {
      writeFileSync(commandLog, '', { mode: 0o600 });
      const result = spawnSync('sh', ['-c', `
      docker() { :; }
      compose() { printf '%s\\n' "$*" >>"$CLEANUP_COMMAND_LOG"; }
      COMPOSE=compose
      WORKER_SWAPPED=1
      S12_HANDOFF=/zalodata/scripted-zca/e2e/test-s12.json
      ${cleanup}
      (exit ${status})
      cleanup
    `], { encoding: 'utf8', env: { ...process.env, CLEANUP_COMMAND_LOG: commandLog } });
      assert.equal(result.status, status);
      assert.match(readFileSync(commandLog, 'utf8'),
        /\/test-s12\.json \/zalodata\/scripted-zca\/e2e\/test-s12\.json\.tmp/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S12 failure markers map to 110 and unknown S12 steps to 1', () => {
  const mapping = source.slice(source.indexOf('case "$step" in'));
  for (const [step, code] of [['s12-setup', 110], ['s12-bogus', 1]]) {
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step }, encoding: 'utf8',
    });
    assert.equal(result.status, code, step);
  }
});

async function runSetupS12({ s4Fails } = {}) {
  const driver = driverSource();
  const js = transpile(driver.slice(driver.indexOf('/** The Vietnam calendar date'), driver.indexOf('/** Resolves `true`')));
  const writes = [], fixtureCalls = [];
  class StepError extends Error {
    constructor(step, reason) { super(`${step}: ${reason}`); this.step = step; this.reason = reason; }
  }
  const run = vm.runInNewContext(`${js}\nsetupS12;`, {
    say: () => undefined, StepError, CONTROL_DIR: '/zalodata/scripted-zca',
    setupS4: async (host, token, ctx, emit) => {
      assert.equal(emit, false);
      if (s4Fails) throw new StepError('s4-setup', 'no system role technician');
      return handoff();
    },
    setupTenant: async () => ({ tenant: { tenantId: id(80), activation: { token: 'private-activation' } },
      email: 'other@example.invalid', host: 'other.spa.localhost' }),
    loginOwner: async () => ({ token: 'other-token', password: 'other-password' }),
    s12E2eFixture: async (ctx, request, staff, base) => {
      fixtureCalls.push(ctx);
      return { ...base, serviceId: id(81), other: ctx.other,
        branch1: { id: id(52), name: 'B1' }, branch2: { id: id(82), name: 'B2' } };
    },
    writeHandoff: (step, data) => writes.push({ step, data }),
    expectStatus: async () => ({}), call: async () => ({ status: 200, body: {} }), createStaff: async () => person(9),
  });
  const result = await run('e2e.spa.localhost', 'test-token',
    { tenantId: id(1), branchId: id(52), accountId: id(2), owner: person(3) });
  return { result, writes, fixtureCalls };
}

test('S12 setup keeps the S4 handoff keys, adds new ones and uses another tenant', async () => {
  const { result, writes, fixtureCalls } = await runSetupS12();
  assert.equal(result, undefined);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].step, 's12-setup');
  for (const key of Object.keys(handoff())) assert.deepEqual(writes[0].data[key], handoff()[key], key);
  assert.equal(writes[0].data.serviceId, id(81));
  assert.deepEqual(writes[0].data.branch1, { id: id(52), name: 'B1' });
  assert.deepEqual(writes[0].data.branch2, { id: id(82), name: 'B2' });
  assert.notEqual(writes[0].data.other.tenantId, id(1));
  assert.equal(fixtureCalls[0].controlDir, '/zalodata/scripted-zca');
});

test('S12 a failed s4-setup surfaces as s12-setup', async () => {
  await assert.rejects(runSetupS12({ s4Fails: true }), (err) => err.step === 's12-setup' && /technician/.test(err.reason));
});

test('S12 run() sets up after the connection and keeps the account', async () => {
  const driver = driverSource();
  const begin = driver.indexOf('async function run()');
  const end = driver.indexOf('\ntry {', begin);
  const calls = [];
  const run = vm.runInNewContext(`${transpile(driver.slice(begin, end))}\nrun;`, {
    MODE: 'e2e-setup-s12', readSettings: () => undefined, say: () => undefined,
    setupTenant: async (options) => {
      calls.push('tenant');
      assert.equal(options.customerApp, true);
      return { tenant: { tenantId: id(1), activation: { token: 'private-activation' } }, email: 'o@example.invalid', host: 'h.spa.localhost' };
    },
    loginOwner: async () => { calls.push('login'); return { token: 'private-token', password: 'pw' }; },
    connectAccount: async () => { calls.push('connect'); return { branchId: id(52), accountId: id(2) }; },
    waitQr: async () => { calls.push('qr'); },
    scanConnected: async () => { calls.push('connected'); return '/zalodata/scripted-zca/' + id(2); },
    setupS12: async (host, token, ctx) => {
      calls.push('s12');
      assert.equal(ctx.accountId, id(2));
      assert.equal(ctx.branchId, id(52));
    },
    call: (host, method, path) => { calls.push(`${method} ${path}`); return Promise.resolve({ status: 204, body: {} }); },
  });
  assert.equal(await run(), false);
  assert.deepEqual(calls, ['tenant', 'login', 'connect', 'qr', 'connected', 's12']);
});

// S12-06b: the customer-app browser spec (static checks only; the browser runs at the sprint gate).
const s12Spec = () => {
  const file = new URL('./s12-customer-booking.spec.mjs', import.meta.url);
  assert.ok(existsSync(file), 'S12 customer booking spec is missing');
  return readFileSync(file, 'utf8');
};
const S12_STEP_NAMES = ['s12-login', 's12-push-optin', 's12-book', 's12-pending', 's12-approve',
  's12-status', 's12-notice', 's12-push', 's12-deeplink', 's12-propose', 's12-nonotice', 's12-reject', 's12-token'];

test('S12 spec static: imports, forbidden constructs and console literals', () => {
  const spec = s12Spec();
  for (const match of spec.matchAll(/^import [^;]*? from '([^']+)';/gm))
    assert.ok(match[1].startsWith('node:') || match[1] === '@playwright/test', match[1]);
  for (const bad of ['.skip(', '.only(', 'test.fixme', 'waitForTimeout']) assert.ok(!spec.includes(bad), bad);
  for (const match of spec.matchAll(/console\.log\((['`])([^'`]*)\1/g))
    assert.match(match[2], /^e2e-zalo: ((detail|FAILED at|ok) |S12 cleanup failed \()/, match[2]);
});

test('S12 step map: thirteen steps in order map to 111-123 and unknown to 1', () => {
  const names = [...s12Spec().matchAll(/await step\('(s12-[a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(names, S12_STEP_NAMES);
  assert.equal(new Set(names).size, 13);
  const mapping = source.slice(source.indexOf('case "$step" in'));
  for (const [index, name] of [...S12_STEP_NAMES, 's12-bogus'].entries()) {
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step: name }, encoding: 'utf8',
    });
    assert.equal(result.status, name === 's12-bogus' ? 1 : 111 + index, name);
  }
});

test('S12 browser command appends the spec after S8 and before the output redirect', () => {
  const browser = source.slice(source.indexOf('log "e2e: the browser'), source.indexOf('case "$step" in'));
  assert.match(browser, /s8-inventory-flow\.spec\.mjs\s+\\?\s*s12-customer-booking\.spec\.mjs\s+>"\$E2E_OUT"/);
  assert.ok(browser.includes('-e E2E_S12_HANDOFF="$S12_HANDOFF"'));
});

function readS12Handoff(data, { removed = [] } = {}) {
  const spec = s12Spec();
  const code = spec.slice(spec.indexOf('const isPerson ='), spec.indexOf('function recordFile()'));
  return vm.runInNewContext(`${code}\ntakeHandoff();`, {
    UUID: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    HANDOFF_DIR: '/zalodata/scripted-zca/e2e/', ROOT_DOMAIN: 'spa.localhost', resolve: (file) => file,
    process: { env: { E2E_S12_HANDOFF: '/zalodata/scripted-zca/e2e/test-s12.json' } },
    readFileSync: () => JSON.stringify(data), rmSync: (file) => removed.push(file),
  });
}
const s12Handoff = () => ({ ...handoff(), serviceId: id(8), branch1: { id: id(9), name: 'Branch 1' },
  branch2: { id: id(10), name: 'Branch 2' }, ktv2: person(11),
  customers: { a: { phone: '0900000001', uid: 'uid-a' }, b: { phone: '0900000002', uid: 'uid-b' } },
  other: { tenantId: id(12), host: 'other.spa.localhost', owner: { login: 'o@example.invalid', password: 'test-only-password' } } });

test('S12 gate paths: customer app code selects the browser gate, tests and assets do not', () => {
  const result = spawnSync('sh', ['scripts/smoke-zalo.sh', '--e2e-paths'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  const paths = new RegExp(result.stdout.trim());
  for (const file of ['apps/customer-web/components/booking-flow.tsx', 'apps/customer-web/lib/portal/booking.ts',
    'apps/customer-web/app/dat-lich/page.tsx', 'apps/customer-web/messages/vi.json'])
    assert.ok(paths.test(file), `browser gate must include ${file}`);
  for (const file of ['apps/customer-web/test/booking-flow.test.tsx', 'apps/customer-web/public/icon.png',
    'apps/web/components/customer/x.tsx', 'apps/api/src/modules/campaign/x.ts'])
    assert.equal(paths.test(file), false, file);
});

test('S12 spec static: bookViaApi only in the 06c steps, distinct days 1-4, day 5 for the token link', () => {
  const spec = s12Spec();
  assert.doesNotMatch(spec, /\.(skip|only)\(|waitForTimeout/);
  const calls = [...spec.matchAll(/bookViaApi\(([^)]*)\)/g)].map((m) => m[1]);
  const defIndex = spec.indexOf('async function bookViaApi(');
  assert.ok(defIndex > 0, 'bookViaApi helper is missing');
  const used = [];
  for (const match of spec.matchAll(/bookViaApi\((\w+), ([\w.]+), (\d+)\)/g)) {
    const at = match.index;
    if (at === defIndex + 'async function '.length) continue;
    const before = [...spec.slice(0, at).matchAll(/await step\('(s12-[a-z-]+)'/g)].at(-1)?.[1];
    assert.ok(['s12-propose', 's12-nonotice', 's12-reject', 's12-token'].includes(before), `bookViaApi in ${before}`);
    used.push(Number(match[3]));
  }
  assert.ok(calls.length >= 4);
  assert.deepEqual([...used].sort(), [1, 2, 3, 4]);
  assert.equal(spec.match(/vietnamDay\(5\)/g)?.length, 1, 'day 5 belongs to the token step only');
});

test('S12 handoff: a valid file reads, every invalid one throws and the file is always removed', () => {
  const removed = [];
  assert.equal(readS12Handoff(s12Handoff(), { removed }).customers.a.uid, 'uid-a');
  assert.equal(removed.length, 1);
  const bad = [];
  const same = s12Handoff(); same.customers.b.phone = same.customers.a.phone; bad.push(same);
  const sameUid = s12Handoff(); sameUid.customers.b.uid = 'uid-a'; bad.push(sameUid);
  const host = s12Handoff(); host.other.host = host.host; bad.push(host);
  const noBranch = s12Handoff(); delete noBranch.branch2; bad.push(noBranch);
  const root = s12Handoff(); root.host = 'e2e.example.com'; bad.push(root);
  const hash = s12Handoff(); hash.endpointHash = 'xyz'; bad.push(hash);
  for (const data of bad) {
    const gone = [];
    assert.throws(() => readS12Handoff(data, { removed: gone }), /S12 handoff file is missing or invalid/);
    assert.equal(gone.length, 1, 'rmSync must run on invalid data too');
  }
});

test('S12 spec asserts the boundaries: one booking POST, idempotent replay, isolation and no extra send', () => {
  const spec = s12Spec();
  for (const part of ["expect(apptPosts).toHaveLength(1)", "expect(replay.body?.id).toBe(appointmentId)",
    "'idempotency-key'", "expect([401, 404]).toContain(crossRes.status)", "'cancel-404'", "'b-detail-404'",
    "'no-extra-send'", 'Chưa báo khách', 'allow', 'portal-codes.jsonl', 'lookups.json'])
    assert.ok(spec.includes(part), part);
});

test('S34 steps live in the S2 spec and map to exit 105-107', () => {
  const spec = readFileSync(new URL('./zalo-connect-reply.spec.mjs', import.meta.url), 'utf8');
  const names = [...spec.matchAll(/await step\('(s34-[a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(names, ['s34-profile', 's34-find', 's34-reply']);
  const mapping = source.slice(source.indexOf('case "$step" in'));
  for (const [index, name] of names.entries()) {
    const result = spawnSync('sh', ['-c', `fail() { exit "$1"; }\n${mapping}`], {
      env: { ...process.env, step: name }, encoding: 'utf8',
    });
    assert.equal(result.status, 105 + index, name);
  }
});
