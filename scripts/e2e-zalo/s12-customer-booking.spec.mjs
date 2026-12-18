// DEV/TEST ONLY (S12-06b): customer app through the real UI, fake Zalo SDK and recording push transport.
// The driver owns files; finally removes synthetic devices, the fake channel and the code/lookup files.
// Never print codes, credentials, phone numbers, push endpoints, cookies or raw Playwright errors.
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const CONTROL_DIR = '/zalodata/scripted-zca';
const HANDOFF_DIR = `${CONTROL_DIR}/e2e/`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const seconds = (process.env.E2E_STEP_TIMEOUT_S || '60').trim();
if (!/^\d{1,3}$/.test(seconds) || +seconds < 1 || +seconds > 600)
  throw new Error('E2E_STEP_TIMEOUT_S must be a whole number 1-600');
const STEP_MS = Number(seconds) * 1000;
const wait = { timeout: STEP_MS };
const ROOT_DOMAIN = process.env.TENANT_ROOT_DOMAIN?.trim() || 'spa.localhost';
const test = base.extend({
  launchOptions: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const caddy = await lookup('caddy', { family: 4 });
      await use({ args: [`--host-resolver-rules=MAP *.${ROOT_DOMAIN} ${caddy.address}`, '--no-proxy-server'] });
    },
    { scope: 'worker' },
  ],
});
test.use({ trace: 'off', video: 'off', screenshot: 'off' });
test.describe.configure({ mode: 'serial' });
const PUSH_KINDS = ['appointment_confirmed', 'appointment_proposed', 'appointment_rejected'];
const isPerson = (p) => typeof p?.login === 'string' && p.login.length > 0 &&
  typeof p.password === 'string' && p.password.length > 0 && UUID.test(p.userId) &&
  typeof p.name === 'string' && p.name.length > 0;
const isCustomer = (c) => /^0\d{9}$/.test(c?.phone) && typeof c.uid === 'string' && c.uid.length > 0;
function takeHandoff() {
  const file = process.env.E2E_S12_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error('E2E_S12_HANDOFF must be under the e2e handoff directory');
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    const hostOk = (v) => typeof v === 'string' && /^[a-z0-9.-]+$/.test(v) && v.endsWith(`.${ROOT_DOMAIN}`);
    if (!(UUID.test(h?.tenantId) && UUID.test(h.accountId) && UUID.test(h.serviceId) &&
      UUID.test(h.branch1?.id) && UUID.test(h.branch2?.id) && UUID.test(h.other?.tenantId) &&
      typeof h.branch1.name === 'string' && hostOk(h.host) && hostOk(h.other.host) &&
      h.other.host !== h.host && h.owner?.login && h.owner?.password &&
      h.other.owner?.login && h.other.owner?.password &&
      ['manager', 'saleA', 'ktv', 'otherKtv', 'ktv2'].every((key) => isPerson(h[key])) &&
      typeof h.serviceName === 'string' && h.serviceName.length > 0 &&
      /^[0-9a-f]{16}$/.test(h.endpointHash) && isCustomer(h.customers?.a) && isCustomer(h.customers?.b) &&
      h.customers.a.phone !== h.customers.b.phone && h.customers.a.uid !== h.customers.b.uid))
      throw new Error('invalid');
    return h;
  } catch {
    throw new Error('e2e-zalo: the S12 handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
  }
}

function recordFile() {
  const file = process.env.E2E_PUSH_RECORD?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR) || !file.endsWith('.jsonl'))
    throw new Error('E2E_PUSH_RECORD must be a .jsonl file under the e2e handoff directory');
  return file;
}
function pushLines(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim())
    .map((line) => JSON.parse(line)) : [];
}
const step = async (name, fn, timeout = STEP_MS) => {
  let label = 'setup', reported = false;
  const report = () => {
    if (!reported) { reported = true; console.log(`e2e-zalo: detail ${name} ${label}`); }
  };
  const detail = async (fixedLabel, run) => {
    label = fixedLabel;
    try { return await run(); } catch {
      report();
      throw new Error(`e2e-zalo: step ${name} failed`);
    }
  };
  try {
    await test.step(name, () => fn(detail), { timeout });
  } catch {
    report(); // Also diagnose an outer step timeout without logging twice on an inner failure.
    console.log(`e2e-zalo: FAILED at ${name}`);
    throw new Error(`e2e-zalo: step ${name} failed`);
  }
  console.log(`e2e-zalo: ok ${name}`);
};
async function personPage(browser, contexts) {
  const context = await browser.newContext({ locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
  contexts.push(context);
  await context.addInitScript(
    "try { localStorage.setItem('spamkt.push.onboarding', 'later'); } catch (e) { void e; }",
  );
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_MS);
  page.setDefaultNavigationTimeout(STEP_MS);
  return page;
}
async function logIn(page, at, person) {
  await page.goto(at('/dang-nhap'));
  await page.getByLabel('Số điện thoại hoặc email', { exact: true }).fill(person.login);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page).not.toHaveURL(/dang-nhap/, wait);
}
// A slot about to start can be refused (startsAt < now) before the click lands: keep a margin.
const ahead = (list) => list.filter((slot) => Date.parse(slot.startsAt) - Date.now() >= 5 * 60_000);
const sha16 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
/** A customer-context push stub: the permission prompt and PushManager are fake, the endpoint is synthetic. */
function pushStub() {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${randomUUID()}`;
  return { endpoint, hash: sha16(endpoint), p256dh: keys.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url') };
}
function installStub(context, stub) {
  return context.addInitScript((s) => {
    const g = globalThis;
    g.__s12Asked = 0;
    const b64 = (v) => Uint8Array.from(atob(v.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
    let permission = 'default';
    let current = null;
    Object.defineProperty(g.Notification, 'permission', { configurable: true, get: () => permission });
    g.Notification.requestPermission = async () => { g.__s12Asked += 1; permission = 'granted'; return 'granted'; };
    const subscription = {
      endpoint: s.endpoint,
      expirationTime: null,
      getKey: (name) => b64(name === 'auth' ? s.auth : s.p256dh),
      toJSON: () => ({ endpoint: s.endpoint, expirationTime: null, keys: { p256dh: s.p256dh, auth: s.auth } }),
    };
    g.PushManager.prototype.subscribe = async () => { current = subscription; return subscription; };
    g.PushManager.prototype.getSubscription = async () => current;
  }, stub);
}
/** Same-origin fetch inside a customer page (Chromium resolves the tenant host; APIRequestContext does not). */
const inPage = (page, method, path, { body, headers } = {}) => page.evaluate(async (a) => {
  const res = await fetch(a.path, { method: a.method, credentials: 'same-origin',
    headers: { accept: 'application/json', ...(a.body ? { 'content-type': 'application/json' } : {}), ...a.headers },
    body: a.body ? JSON.stringify(a.body) : undefined });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json };
}, { method, path, body, headers });
const vietnamDay = (offset) => new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const jsonl = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()) : []);
const sentCount = (file, uid) => jsonl(file).map((l) => JSON.parse(l)).filter((m) => m.threadId === uid).length;
function portalCode(dir, uid) {
  const lines = jsonl(join(dir, 'portal-codes.jsonl')).map((l) => JSON.parse(l)).filter((m) => m.threadId === uid);
  const text = String(lines.at(-1)?.text ?? '').normalize('NFC');
  const digits = [...text.matchAll(/\b(\d{6})\b/g)].at(-1)?.[1];
  if (!digits) throw new Error('code');
  return digits;
}
async function register(page, at, customer, code) {
  await page.goto(at('/khach/dang-nhap'));
  await page.getByRole('button', { name: 'Đăng ký', exact: true }).click();
  await page.getByLabel('Số điện thoại', { exact: true }).fill(customer.phone);
  await page.getByRole('button', { name: 'Nhận mã Zalo', exact: true }).click();
  let digits = '';
  await expect.poll(() => { try { digits = code(); return true; } catch { return false; } },
    { timeout: STEP_MS, intervals: [500, 1000] }).toBe(true);
  await page.getByLabel('Mã 6 số', { exact: false }).fill(digits);
  await page.getByRole('button', { name: 'Xác minh', exact: true }).click();
  await page.getByLabel('Họ và tên', { exact: true }).fill('Khách E2E');
  const password = `E2e-${randomBytes(6).toString('hex')}Aa1`;
  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
  await page.getByRole('checkbox', { name: 'Tôi đồng ý với điều khoản', exact: false }).check();
  await page.getByRole('button', { name: 'Đăng ký', exact: true }).click();
  return password;
}

const hhmm = (iso) => new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' })
  .format(new Date(iso));
const publicResponse = (page, suffix, method) => page.waitForResponse((res) =>
  new URL(res.url()).pathname.endsWith(suffix) && res.request().method() === method, wait);
async function openSlots(page, url, serviceName, date) {
  await page.goto(url);
  await page.getByRole('radio', { name: serviceName, exact: false }).check();
  const loaded = publicResponse(page, '/slots', 'GET');
  await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  let response = await loaded;
  if (date && await page.getByLabel('Ngày đặt lịch', { exact: true }).inputValue() !== date) {
    const changed = publicResponse(page, '/slots', 'GET');
    await page.getByLabel('Ngày đặt lịch', { exact: true }).fill(date);
    response = await changed;
  }
  expect(response.status()).toBe(200);
  return (await response.json()).slots;
}

test('S12 customer app: sign in, book, approval, notice, push and isolation', async ({ browser }) => {
  test.setTimeout(30 * STEP_MS + 60_000);
  const contexts = [];
  let h, record, dir, sentFile, manager, saleA, ktv, otherKtv, pageA, pageB, stubA, stubB;
  let appointmentId, sentBefore, noZaloBase, bookKey, bookBody, otherHash, passwordA;
  const registered = [];
  const holdPosts = [], apptPosts = [];
  const at = (path) => `http://${h.host}${path}`;
  const sheet = (page) => page.getByRole('dialog', { name: h.serviceName, exact: true });
  const pushes = (...kinds) => pushLines(record).filter((l) => kinds.includes(l.kind) &&
    (l.appointmentId ?? l.conversationId) === appointmentId);
  const customerPushes = () => pushes(...PUSH_KINDS);
  const pushFor = (id, ...kinds) => pushLines(record).filter((l) => kinds.includes(l.kind) &&
    (l.appointmentId ?? l.conversationId) === id);
  /** Customer-authenticated booking through the real endpoints (same cookie as the page). */
  async function bookViaApi(page, branchId, dayOffset) {
    const res = await inPage(page, 'GET', `/api/portal/public/slots?branch=${branchId}&service=${h.serviceId}&date=${vietnamDay(dayOffset)}`);
    const slot = ahead(res.body?.slots ?? [])[0];
    if (!slot) throw new Error('slot');
    const hold = await inPage(page, 'POST', '/api/portal/me/holds', { body: { branchId, serviceId: h.serviceId, startsAt: slot.startsAt } });
    if (hold.status >= 300 || !hold.body?.holdId) throw new Error('hold');
    const made = await inPage(page, 'POST', '/api/portal/me/appointments',
      { body: { holdId: hold.body.holdId, serviceId: h.serviceId }, headers: { 'idempotency-key': randomUUID() } });
    if (made.status >= 300 || !UUID.test(made.body?.id)) throw new Error('appointment');
    return { id: made.body.id, startsAt: slot.startsAt };
  }
  const listBadges = (page, label) => page.getByText(label, { exact: true });
  const watch = (page) => page.on('request', (req) => {
    if (req.method() !== 'POST') return;
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/portal/me/holds')) holdPosts.push(req);
    if (path.endsWith('/portal/me/appointments')) apptPosts.push(req);
  });
  async function customerPage(stub) {
    const page = await personPage(browser, contexts);
    await installStub(page.context(), stub);
    return page;
  }
  try {
    await step('s12-login', async (detail) => {
      h = await detail('handoff', takeHandoff);
      record = await detail('push-record-path', recordFile);
      dir = join(CONTROL_DIR, h.accountId);
      sentFile = join(dir, 'sent.jsonl');
      stubA = pushStub();
      stubB = pushStub();
      pageA = await detail('customer-a-context', () => customerPage(stubA));
      pageB = await detail('customer-b-context', () => customerPage(stubB));
      manager = await detail('manager-context', () => personPage(browser, contexts));
      saleA = await detail('sale-context', () => personPage(browser, contexts));
      ktv = await detail('ktv-context', () => personPage(browser, contexts));
      otherKtv = await detail('other-ktv-context', () => personPage(browser, contexts));
      for (const [page, person, label] of [[manager, h.manager, 'manager'], [saleA, h.saleA, 'sale'],
        [ktv, h.ktv, 'ktv'], [otherKtv, h.otherKtv, 'other-ktv']])
        await detail(`${label}-login`, () => logIn(page, at, person));
      registered.push(await detail('manager-device', () => registerDevice(h, h.manager)));
      registered.push(await detail('ktv-device', () => registerDevice(h, h.ktv)));
      registered.push(await detail('other-ktv-device', () => registerDevice(h, h.otherKtv)));
      otherHash = await detail('other-owner-device', () => registerDevice({ host: h.other.host }, h.other.owner));
      await detail('warm-up-a', () => pageA.goto(at('/khach/')));
      await detail('warm-up-b', () => pageB.goto(at('/khach/')));
      passwordA = await detail('register-a', () => register(pageA, at, h.customers.a, () => portalCode(dir, h.customers.a.uid)));
      await detail('register-b', () => register(pageB, at, h.customers.b, () => portalCode(dir, h.customers.b.uid)));
      await detail('code-line-is-b', () => {
        const lines = jsonl(join(dir, 'portal-codes.jsonl')).map((l) => JSON.parse(l));
        expect(lines.some((m) => m.threadId === h.customers.b.uid)).toBe(true);
        expect(portalCode(dir, h.customers.b.uid)).toMatch(/^\d{6}$/);
      });
      rmSync(join(dir, 'portal-codes.jsonl'), { force: true });
      for (const [page, label] of [[pageA, 'a'], [pageB, 'b']]) {
        await detail(`${label}-list`, () => page.goto(at('/khach/lich-hen')));
        await detail(`${label}-signed-in`, () => expect(page.getByRole('link', { name: 'Đăng nhập', exact: true })).toHaveCount(0, wait));
        await detail(`${label}-empty-list`, () => expect(page.getByText('Bạn chưa có lịch sắp tới.', { exact: true })).toBeVisible(wait));
      }
    }, 3 * STEP_MS);

    await step('s12-push-optin', async (detail) => {
      for (const [page, label] of [[pageA, 'a'], [pageB, 'b']]) {
        await detail(`${label}-account`, () => page.goto(at('/khach/tai-khoan')));
        await detail(`${label}-heading`, () => expect(page.getByRole('heading', { name: 'Thông báo lịch hẹn', exact: false })).toBeVisible(wait));
        await detail(`${label}-asked-before`, async () => expect(await page.evaluate(() => globalThis.__s12Asked)).toBe(0));
        const posted = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/portal/me/push-subscriptions') &&
          res.request().method() === 'POST', wait);
        await detail(`${label}-enable`, () => page.getByRole('button', { name: 'Bật thông báo', exact: true }).click());
        await detail(`${label}-subscribed`, async () => expect((await posted).status()).toBeLessThan(300));
        await detail(`${label}-asked-after`, async () => expect(await page.evaluate(() => globalThis.__s12Asked)).toBeGreaterThanOrEqual(1));
        await detail(`${label}-on-text`, () => expect(page.getByText('Đang bật trên thiết bị này', { exact: true })).toBeVisible(wait));
      }
    });

    await step('s12-book', async (detail) => {
      watch(pageA);
      let day = 0, slot;
      await detail('find-slot', async () => {
        for (; day < 7 && !slot; day++) {
          const res = await inPage(pageA, 'GET', `/api/portal/public/slots?branch=${h.branch1.id}&service=${h.serviceId}&date=${vietnamDay(day)}`);
          slot = ahead(res.body?.slots ?? [])[0];
          if (slot) break;
        }
        expect(slot).toBeTruthy();
      });
      const fmt = (o) => new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', ...o }).format(new Date(slot.startsAt));
      const time = fmt({ hour: '2-digit', minute: '2-digit' });
      const [d, m] = vietnamDay(day).slice(5).split('-').reverse().map(Number);
      await detail('open-book', () => pageA.goto(at('/khach/dat-lich')));
      await detail('pick-branch', () => pageA.getByRole('radio', { name: h.branch1.name, exact: false }).check());
      await detail('pick-service', () => pageA.getByRole('radio', { name: h.serviceName, exact: false }).check());
      await detail('pick-day', () => pageA.getByRole('button', { name: new RegExp(`^(CN|T[2-7]) ${d}/${m}$`) }).click());
      await detail('pick-slot', () => pageA.locator('label.khach-slot').filter({ hasText: new RegExp(`^${time}$`) }).click());
      await detail('confirm-heading', () => expect(pageA.getByRole('heading', { name: 'Xác nhận', exact: false })).toBeVisible(wait));
      await detail('note', () => pageA.getByLabel('Ghi chú cho spa', { exact: false }).fill('Ghi chú E2E S12'));
      await detail('double-submit', () => pageA.getByRole('button', { name: 'Đặt lịch', exact: true }).dblclick());
      await detail('done', () => expect(pageA.getByText('Chờ spa xác nhận.', { exact: false })).toBeVisible(wait));
      await detail('one-appointment-post', () => expect(apptPosts).toHaveLength(1));
      await detail('one-hold-post', () => expect(holdPosts.length).toBeGreaterThanOrEqual(1));
      bookKey = await detail('idempotency-key', () => apptPosts[0].headers()['idempotency-key']);
      bookBody = JSON.parse(apptPosts[0].postData() ?? '{}');
      const first = await detail('first-response', async () => (await (await apptPosts[0].response()).json()));
      appointmentId = first.id;
      await detail('appointment-id', () => expect(UUID.test(appointmentId)).toBe(true));
      const replay = await detail('replay', () => inPage(pageA, 'POST', '/api/portal/me/appointments', { body: bookBody, headers: { 'idempotency-key': bookKey } }));
      await detail('replay-same-id', () => expect(replay.body?.id).toBe(appointmentId));
      await detail('open-list', () => pageA.goto(at('/khach/lich-hen')));
      await detail('pending-badge-once', () => expect(listBadges(pageA, 'Chờ duyệt')).toHaveCount(1, wait));
    });

    await step('s12-pending', async (detail) => {
      await detail('open-calendar', () => manager.goto(at('/lich-hen')));
      await detail('pending-tab', () => manager.getByRole('tab', { name: /^Chờ duyệt/ }).click());
      const row = manager.getByRole('tabpanel').getByRole('link').filter({ hasText: h.serviceName });
      await detail('row-count', () => expect(row).toHaveCount(1, wait));
      await detail('row-id', async () => expect(new URL(await row.getAttribute('href'), at('/')).searchParams.get('id')).toBe(appointmentId));
      const staffPending = () => pushes('appointment_pending');
      await detail('pending-push-once', () => expect.poll(() => staffPending().length, wait).toBe(1));
      await detail('pending-push-manager', () => expect(staffPending()[0].endpoint).toBe(registered[0]));
      const excluded = [h.endpointHash, stubA.hash, stubB.hash, otherHash, ...registered.slice(1)];
      await detail('pending-push-excluded', () => expect(staffPending().filter((p) => excluded.includes(p.endpoint))).toHaveLength(0));
      await detail('open-sheet', () => row.click());
      await detail('approve-visible', () => expect(sheet(manager).getByRole('button', { name: 'Duyệt', exact: true })).toBeVisible(wait));
      await detail('barrier-once', () => expect(staffPending()).toHaveLength(1));
      await detail('barrier-excluded', () => expect(staffPending().filter((p) => excluded.includes(p.endpoint))).toHaveLength(0));
    });

    await step('s12-approve', async (detail) => {
      sentBefore = { a: sentCount(sentFile, h.customers.a.uid), b: sentCount(sentFile, h.customers.b.uid) };
      await detail('open-dialog', () => sheet(manager).getByRole('button', { name: 'Duyệt', exact: true }).click());
      const dialog = manager.getByRole('dialog', { name: 'Duyệt lịch hẹn', exact: true });
      await detail('pick-performer', () => dialog.getByRole('radio', { name: h.ktv.name, exact: true }).check());
      await detail('confirm', () => dialog.getByRole('button', { name: 'Xác nhận duyệt', exact: true }).click());
      await detail('dialog-closed', () => expect(dialog).toBeHidden(wait));
      await detail('check-in-visible', () => expect(sheet(manager).getByRole('button', { name: 'Check-in', exact: true })).toBeVisible(wait));
    });

    await step('s12-status', async (detail) => {
      await detail('reload-a', () => pageA.goto(at('/khach/lich-hen')));
      await detail('confirmed-badge', () => expect(listBadges(pageA, 'Đã xác nhận')).toHaveCount(1, wait));
      await detail('no-cancel-button', () => expect(pageA.getByRole('button', { name: /hủy/i })).toHaveCount(0));
      await detail('cancel-404', async () => expect((await inPage(pageA, 'POST', `/api/portal/me/appointments/${appointmentId}/cancel`, { body: {} })).status).toBe(404));
      await detail('no-performer-text', () => expect(pageA.getByText(h.ktv.name, { exact: false })).toHaveCount(0));
      await detail('open-list-b', () => pageB.goto(at('/khach/lich-hen')));
      await detail('b-empty', () => expect(pageB.getByText('Bạn chưa có lịch sắp tới.', { exact: true })).toBeVisible(wait));
      await detail('b-no-rows', () => expect(pageB.getByText(h.serviceName, { exact: false })).toHaveCount(0));
      await detail('b-detail-404', async () => expect((await inPage(pageB, 'GET', `/api/portal/me/appointments/${appointmentId}`)).status).toBe(404));
    });

    await step('s12-notice', async (detail) => {
      await detail('a-notified-once', () => expect.poll(() => sentCount(sentFile, h.customers.a.uid), wait).toBe(sentBefore.a + 1));
      await detail('b-not-notified', () => expect(sentCount(sentFile, h.customers.b.uid)).toBe(sentBefore.b));
      await detail('no-missing-account-flag', () => expect(sheet(manager).getByText('Chưa báo khách', { exact: false })).toHaveCount(0));
    });

    await step('s12-push', async (detail) => {
      const staff = [h.endpointHash, stubB.hash, ...registered];
      await detail('confirmed-once', () => expect.poll(() => customerPushes().length, wait).toBe(1));
      const check = () => {
        const [line] = customerPushes();
        expect(line.kind).toBe('appointment_confirmed');
        expect(line.endpoint).toBe(stubA.hash);
        expect(customerPushes().filter((p) => p.endpoint !== stubA.hash)).toHaveLength(0);
        expect(pushLines(record).filter((p) => p.endpoint === stubA.hash && !PUSH_KINDS.includes(p.kind))).toHaveLength(0);
        expect(pushLines(record).filter((p) => staff.includes(p.endpoint) && PUSH_KINDS.includes(p.kind))).toHaveLength(0);
        expect(pushLines(record).filter((p) => p.endpoint === otherHash)).toHaveLength(0);
      };
      await detail('push-shape', check);
      await detail('navigate', () => pageA.goto(at('/khach/lich-hen')));
      await detail('badge-after-navigate', () => expect(listBadges(pageA, 'Đã xác nhận')).toHaveCount(1, wait));
      await detail('push-still-once', check);
      await detail('no-extra-send', () => expect(sentCount(sentFile, h.customers.a.uid)).toBe(sentBefore.a + 1));
    });

    await step('s12-deeplink', async (detail) => {
      await detail('a-opens-list', () => pageA.goto(at('/khach/lich-hen')));
      await detail('a-sees-service', () => expect(pageA.getByText(h.serviceName, { exact: false }).first()).toBeVisible(wait));
      await detail('a-sees-confirmed', () => expect(listBadges(pageA, 'Đã xác nhận')).toHaveCount(1, wait));
      await detail('b-opens-list', () => pageB.goto(at('/khach/lich-hen')));
      await detail('b-empty', () => expect(pageB.getByText('Bạn chưa có lịch sắp tới.', { exact: true })).toBeVisible(wait));
      await detail('b-detail-404', async () => expect((await inPage(pageB, 'GET', `/api/portal/me/appointments/${appointmentId}`)).status).toBe(404));
      const anon = await detail('anonymous-context', () => personPage(browser, contexts));
      await detail('anonymous-open', () => anon.goto(at('/khach/lich-hen')));
      await detail('anonymous-login-link', async () => expect(await anon.getByRole('link', { name: 'Đăng nhập', exact: true }).getAttribute('href'))
        .toMatch(/\/dang-nhap.*tiep-tuc/));
      const cookie = await detail('portal-cookie', async () => (await pageA.context().cookies()).find((c) => c.name === 'spa_portal')?.value);
      const crossRes = await detail('cross-tenant-portal', () => api(h.other.host, 'GET', '/portal/me/appointments?tab=upcoming', undefined, undefined, cookie ? { cookie: `spa_portal=${cookie}` } : undefined));
      await detail('cross-tenant-status', () => expect([401, 404]).toContain(crossRes.status));
      await detail('cross-tenant-no-items', () => expect(crossRes.body?.items).toBeUndefined());
      const otherToken = await detail('other-owner-token', () => loginToken({ host: h.other.host }, h.other.owner));
      const list = await detail('other-owner-list', () => api(h.other.host, 'GET', '/appointments', undefined, otherToken));
      await detail('other-owner-list-clean', () => expect((list.body?.items ?? []).map((i) => i.id)).not.toContain(appointmentId));
    });

    await step('s12-propose', async (detail) => {
      const sentBaseA = sentCount(sentFile, h.customers.a.uid);
      const booked = await detail('book-a', () => bookViaApi(pageA, h.branch1.id, 1));
      const id = booked.id;
      const day = vietnamDay(1);
      const original = hhmm(booked.startsAt);
      const pageA2 = await detail('a2-page', () => pageA.context().newPage());
      pageA2.setDefaultTimeout(STEP_MS);
      await detail('a2-open', () => pageA2.goto(at('/khach/lich-hen')));
      await detail('manager-open-sheet', () => manager.goto(at(`/lich-hen?date=${day}&id=${id}`)));
      await detail('propose-action', () => sheet(manager).getByRole('button', { name: 'Đề xuất giờ', exact: true }).click());
      const dialog = manager.getByRole('dialog', { name: 'Đề xuất giờ khác', exact: true });
      await detail('proposal-performer', () => dialog.getByRole('combobox', { name: 'Người làm', exact: true }).selectOption({ label: h.ktv.name }));
      const alt = dialog.getByRole('button', { name: /^\d{2}:\d{2}$/ }).filter({ hasNotText: new RegExp(`^${original}$`) }).first();
      await detail('proposal-slot', () => alt.click());
      const proposedTime = (await detail('proposal-slot-time', () => alt.innerText())).trim();
      const proposed = manager.waitForResponse((res) => new URL(res.url()).pathname.endsWith(`/appointments/${id}/propose`) &&
        res.request().method() === 'POST', wait);
      await detail('send-proposal', () => dialog.getByRole('button', { name: 'Gửi đề xuất', exact: true }).click());
      await detail('proposal-status', async () => expect((await proposed).status()).toBe(200));
      await detail('proposal-dialog-closed', () => expect(dialog).toBeHidden(wait));
      const open = async (page) => {
        await page.goto(at('/khach/lich-hen'));
        const item = page.getByRole('listitem').filter({ hasText: /Spa đề xuất / });
        await expect(item).toHaveCount(1, wait);
        await item.getByRole('button', { name: /^Xem/ }).click();
        await expect(page.getByRole('button', { name: 'Đồng ý giờ mới', exact: true })).toBeVisible(wait);
      };
      await detail('a-proposal-visible', () => open(pageA));
      await detail('a-proposal-time', () => expect(pageA.getByText(proposedTime, { exact: false }).first()).toBeVisible(wait));
      await detail('a2-proposal-visible', () => open(pageA2));
      const accepted = pageA.waitForResponse((res) => new URL(res.url()).pathname.endsWith(`/appointments/${id}/accept-proposal`) &&
        res.request().method() === 'POST', wait);
      await detail('a-accept', () => pageA.getByRole('button', { name: 'Đồng ý giờ mới', exact: true }).click());
      await detail('a-accept-status', async () => expect((await accepted).status()).toBeLessThan(300));
      await detail('a-confirmed-badge', async () => {
        await pageA.goto(at('/khach/lich-hen'));
        await expect(listBadges(pageA, 'Đã xác nhận')).toHaveCount(2, wait);
      });
      const stale = pageA2.waitForResponse((res) => new URL(res.url()).pathname.endsWith(`/appointments/${id}/accept-proposal`) &&
        res.request().method() === 'POST', wait);
      await detail('a2-stale-accept', () => pageA2.getByRole('button', { name: 'Đồng ý giờ mới', exact: true }).click());
      await detail('a2-stale-refused', async () => expect((await stale).status()).toBeGreaterThanOrEqual(400));
      await detail('a2-stale-notice', () => expect(pageA2.getByText(/^(Đề xuất đã thay đổi\. Đã tải lại danh sách\.|Đề xuất đã hết hạn\.)$/)).toBeVisible(wait));
      await detail('a2-one-confirmed', async () => {
        await pageA2.goto(at('/khach/lich-hen'));
        await expect(listBadges(pageA2, 'Đã xác nhận')).toHaveCount(2, wait);
        await expect(listBadges(pageA2, 'Đề xuất giờ khác')).toHaveCount(0);
      });
      await detail('zalo-notices-settled', () => expect.poll(() => sentCount(sentFile, h.customers.a.uid), wait).toBe(sentBaseA + 2));
      await detail('proposed-push-once', () => expect.poll(() => pushFor(id, 'appointment_proposed').length, wait).toBe(1));
      const others = [stubB.hash, h.endpointHash, otherHash, ...registered];
      await detail('proposed-push-a-only', () => {
        expect(pushFor(id, 'appointment_proposed')[0].endpoint).toBe(stubA.hash);
        expect(pushLines(record).filter((p) => others.includes(p.endpoint) && PUSH_KINDS.includes(p.kind))).toHaveLength(0);
      });
    }, 3 * STEP_MS);

    await step('s12-nonotice', async (detail) => {
      const booked = await detail('book-a', () => bookViaApi(pageA, h.branch2.id, 2));
      const id = booked.id;
      const owner = await detail('owner-context', () => personPage(browser, contexts));
      await detail('owner-login', () => logIn(owner, at, h.owner));
      const ownerSheet = () => owner.getByRole('dialog', { name: h.serviceName, exact: true });
      await detail('owner-open-sheet', () => owner.goto(at(`/lich-hen?date=${vietnamDay(2)}&id=${id}`)));
      const before = sentCount(sentFile, h.customers.a.uid);
      noZaloBase = before;
      await detail('open-dialog', () => ownerSheet().getByRole('button', { name: 'Duyệt', exact: true }).click());
      const dialog = owner.getByRole('dialog', { name: 'Duyệt lịch hẹn', exact: true });
      await detail('pick-performer', () => dialog.getByRole('radio', { name: h.ktv2.name, exact: true }).check());
      await detail('confirm', () => dialog.getByRole('button', { name: 'Xác nhận duyệt', exact: true }).click());
      await detail('dialog-closed', () => expect(dialog).toBeHidden(wait));
      await detail('label-after-reload', () => expect(async () => {
        await owner.reload();
        await expect(ownerSheet().getByText('Chưa báo khách', { exact: false })).toBeVisible({ timeout: 3000 });
      }).toPass({ timeout: STEP_MS }));
      await detail('label-stays', async () => {
        await owner.reload();
        await expect(ownerSheet().getByText('Chưa báo khách', { exact: false })).toBeVisible(wait);
      });
      await detail('confirmed-push-once', () => expect.poll(() => pushFor(id, 'appointment_confirmed').length, wait).toBe(1));
      await detail('confirmed-push-a', () => expect(pushFor(id, 'appointment_confirmed')[0].endpoint).toBe(stubA.hash));
      await detail('no-zalo-send', () => expect(sentCount(sentFile, h.customers.a.uid)).toBe(before));
      await detail('label-after-push', () => expect(ownerSheet().getByText('Chưa báo khách', { exact: false })).toBeVisible(wait));
      await detail('a-list-confirmed', async () => {
        await pageA.goto(at('/khach/lich-hen'));
        await expect(listBadges(pageA, 'Đã xác nhận')).toHaveCount(3, wait);
      });
    }, 3 * STEP_MS);

    await step('s12-reject', async (detail) => {
      const rejectAs = async (id, day) => {
        await manager.goto(at(`/lich-hen?date=${day}&id=${id}`));
        await sheet(manager).getByRole('button', { name: 'Từ chối', exact: true }).click();
        const dialog = manager.getByRole('dialog', { name: 'Từ chối yêu cầu', exact: true });
        await dialog.getByRole('radio', { name: 'Dịch vụ tạm ngưng hoặc hết chỗ', exact: false }).check();
        await dialog.getByRole('button', { name: 'Từ chối', exact: true }).click();
        await expect(dialog).toBeHidden(wait);
        await expect(sheet(manager).getByText('Từ chối', { exact: true }).first()).toBeVisible(wait);
      };
      const history = async (page) => {
        await page.goto(at('/khach/lich-hen'));
        await page.getByRole('button', { name: 'Lịch sử', exact: true }).click();
      };
      const bookedB = await detail('book-b', () => bookViaApi(pageB, h.branch1.id, 3));
      const bookedA = await detail('book-a', () => bookViaApi(pageA, h.branch1.id, 4));
      const countA = () => pushLines(record).filter((p) => p.endpoint === stubA.hash && PUSH_KINDS.includes(p.kind)).length;
      const countBefore = countA();
      const out = await detail('logout', () => inPage(pageA, 'POST', '/api/portal/auth/logout'));
      await detail('logout-204', () => expect(out.status).toBe(204));
      await detail('me-401', async () => expect((await inPage(pageA, 'GET', '/api/portal/me')).status).toBe(401));
      await detail('reject-a', () => rejectAs(bookedA.id, vietnamDay(4)));
      await detail('rejected-zalo-notice-a', () => expect.poll(() => sentCount(sentFile, h.customers.a.uid), wait).toBe(noZaloBase + 1));
      await detail('reject-b', () => rejectAs(bookedB.id, vietnamDay(3)));
      await detail('rejected-push-b-once', () => expect.poll(() => pushFor(bookedB.id, 'appointment_rejected').length, wait).toBe(1));
      await detail('rejected-push-b-only', () => {
        expect(pushFor(bookedB.id, 'appointment_rejected')[0].endpoint).toBe(stubB.hash);
        expect(pushFor(bookedB.id, ...PUSH_KINDS).filter((p) => p.endpoint !== stubB.hash)).toHaveLength(0);
      });
      await detail('no-push-after-logout', () => expect(countA()).toBe(countBefore));
      await detail('b-history', async () => {
        await history(pageB);
        await expect(listBadges(pageB, 'Từ chối')).toHaveCount(1, wait);
      });
      await detail('relogin', async () => {
        await pageA.goto(at('/khach/dang-nhap'));
        await pageA.getByLabel('Số điện thoại', { exact: true }).fill(h.customers.a.phone);
        await pageA.getByLabel('Mật khẩu', { exact: true }).fill(passwordA);
        await pageA.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
        await expect(pageA).not.toHaveURL(/dang-nhap/, wait);
      });
      await detail('a-history', async () => {
        await history(pageA);
        await expect(listBadges(pageA, 'Từ chối')).toHaveCount(1, wait);
      });
      await detail('no-push-after-relogin', () => expect(countA()).toBe(countBefore));
    }, 4 * STEP_MS);

    await step('s12-token', async (detail) => {
      await detail('open-inbox', () => saleA.goto(at('/hop-chat')));
      const thread = saleA.getByRole('link').filter({ hasText: 'e2e S4 inbound ' });
      await detail('thread-count', () => expect(thread).toHaveCount(1, wait));
      await detail('open-thread', () => thread.click());
      await detail('link-button', () => saleA.getByRole('button', { name: 'Gửi link đặt lịch', exact: true }).click());
      await detail('link-confirm', () => saleA.getByRole('dialog', { name: 'Gửi link đặt lịch?', exact: true })
        .getByRole('button', { name: 'Gửi link', exact: true }).click());
      const message = saleA.getByRole('log', { name: 'Tin nhắn', exact: true })
        .locator('[data-slot="message"]').filter({ hasText: '/dat-lich/' }).last();
      await detail('link-sent', () => expect(message.getByText('Đã gửi', { exact: true })).toBeVisible(wait));
      await detail('no-zalo-send-after-link', () => expect(sentCount(sentFile, h.customers.a.uid)).toBe(noZaloBase + 1));
      const text = await detail('link-text', () => message.locator('p').filter({ hasText: '/dat-lich/' }).textContent());
      const href = /\/dat-lich\/[A-Za-z0-9_-]+/.exec(text ?? '')?.[0];
      await detail('link-present', () => expect(Boolean(href)).toBe(true));
      const bookingUrl = new URL(href, at('/')).href;
      const anon = await detail('anonymous-context', () => personPage(browser, contexts));
      const day = vietnamDay(5);
      const slots = ahead(await detail('open-slots', () => openSlots(anon, bookingUrl, h.serviceName, day)));
      await detail('two-slots', () => expect(slots.length).toBeGreaterThan(1));
      const x = slots[0];
      // The service lasts 30 min: take a second slot well clear of x so it survives the refresh after x is held.
      const y = slots.find((s) => new Date(s.startsAt).getTime() - new Date(x.startsAt).getTime() >= 60 * 60_000);
      await detail('non-overlapping-slot', () => expect(y).toBeTruthy());
      const openPendingTab = async () => {
        const tab = manager.getByRole('tab', { name: /^Chờ duyệt/ });
        await tab.click();
        await expect(tab).toHaveAttribute('aria-selected', 'true', wait);
        await expect(manager.getByRole('tabpanel').getByRole('status')).toHaveCount(0, wait);
      };
      const pendingRows = manager.getByRole('tabpanel').getByRole('link').filter({ hasText: h.serviceName });
      const pendingBefore = await detail('pending-before', async () => {
        await manager.goto(at('/lich-hen'));
        await openPendingTab();
        return pendingRows.count();
      });
      const hold = await detail('portal-hold', () => inPage(pageA, 'POST', '/api/portal/me/holds',
        { body: { branchId: h.branch1.id, serviceId: h.serviceId, startsAt: x.startsAt } }));
      await detail('portal-hold-status', () => expect(hold.status).toBeLessThan(300));
      await detail('click-x', () => anon.getByRole('button', { name: hhmm(x.startsAt), exact: true }).click());
      await detail('x-refused', () => expect(anon.getByText('Giờ này vừa có người đặt, chọn giờ khác.', { exact: true })).toBeVisible(wait));
      await detail('click-y', () => anon.getByRole('button', { name: hhmm(y.startsAt), exact: true }).click());
      await detail('contact-name', () => anon.getByLabel('Tên', { exact: true }).fill('Khách E2E token'));
      await detail('contact-phone', () => anon.getByLabel('Số điện thoại', { exact: true }).fill(`090${Date.now().toString().slice(-7)}`));
      await detail('consent', () => anon.getByRole('checkbox', { name: /^Tôi đồng ý cung cấp thông tin để / }).check());
      const submitted = publicResponse(anon, '/requests', 'POST');
      await detail('submit', () => anon.getByRole('button', { name: 'Xác nhận đặt lịch', exact: true }).click());
      await detail('submit-201', async () => expect((await submitted).status()).toBe(201));
      await detail('receipt', () => expect(anon.getByText('Chờ nhân viên xác nhận', { exact: true })).toBeVisible(wait));
      const own = await detail('portal-submit', () => inPage(pageA, 'POST', '/api/portal/me/appointments',
        { body: { holdId: hold.body?.holdId, serviceId: h.serviceId }, headers: { 'idempotency-key': randomUUID() } }));
      await detail('portal-submit-status', () => expect(own.status).toBeLessThan(300));
      await detail('manager-two-new', async () => {
        await manager.reload();
        await openPendingTab();
        await expect(pendingRows).toHaveCount(pendingBefore + 2, wait);
      });
      await detail('a-only-own', async () => {
        await pageA.goto(at('/khach/lich-hen'));
        await expect(listBadges(pageA, 'Chờ duyệt')).toHaveCount(1, wait);
      });
      await detail('b-none', async () => {
        await pageB.goto(at('/khach/lich-hen'));
        await expect(pageB.getByText('Bạn chưa có lịch sắp tới.', { exact: true })).toBeVisible(wait);
        await expect(listBadges(pageB, 'Chờ duyệt')).toHaveCount(0);
      });
    }, 3 * STEP_MS);
    } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) await cleanup(h);
  }
});

/** HTTP through Caddy; APIRequestContext does not share Chromium's tenant host resolver. */
async function api(host, method, path, body, token, extra) {
  const caddy = await lookup('caddy', { family: 4 });
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { host, accept: 'application/json' };
  if (method !== 'GET') {
    headers.origin = `http://${host}`;
    headers['sec-fetch-site'] = 'same-origin';
    headers['content-length'] = String(payload === undefined ? 0 : Buffer.byteLength(payload));
    if (payload !== undefined) headers['content-type'] = 'application/json';
  }
  if (token) headers.authorization = `Bearer ${token}`;
  Object.assign(headers, extra);
  return new Promise((done, fail) => {
    const req = httpRequest({ host: caddy.address, port: 80, path: `/api${path}`, method, headers, timeout: 15_000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => {
        let body;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        done({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', fail);
    req.end(payload);
  });
}
async function loginToken(h, person) {
  const res = await api(h.host, 'POST', '/auth/login', { identifier: person.login, password: person.password });
  if (res.status !== 200 || typeof res.body?.accessToken !== 'string') throw new Error('login');
  return res.body.accessToken;
}
async function devices(h, token) {
  const list = await api(h.host, 'GET', '/push/subscriptions', undefined, token);
  if (list.status !== 200 || !Array.isArray(list.body?.items)) throw new Error('devices');
  return list.body.items;
}
async function registerDevice(h, person) {
  const keys = createECDH('prime256v1');
  keys.generateKeys();
  const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${randomUUID()}`;
  const res = await api(h.host, 'POST', '/push/subscriptions', { subscription: { endpoint,
    keys: { p256dh: keys.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  } }, await loginToken(h, person));
  if (res.status !== 200) throw new Error('register device');
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 16);
}
async function cleanup(h) {
  const targets = [[h, [h.manager, h.ktv, h.otherKtv, h.saleA]], [{ host: h.other.host }, [h.other.owner]]];
  for (const [where, people] of targets) for (const person of people) {
    try {
      const token = await loginToken(where, person);
      for (const device of await devices(where, token)) {
        const res = await api(where.host, 'DELETE', `/push/subscriptions/${device.id}`, undefined, token);
        if (res.status < 200 || res.status >= 300) throw new Error('remove');
      }
    } catch { console.log('e2e-zalo: S12 cleanup failed (remove device)'); }
  }
  try {
    const token = await loginToken(h, h.owner);
    const res = await api(h.host, 'DELETE', `/channel-accounts/${h.accountId}`, undefined, token);
    if (res.status < 200 || res.status >= 300) throw new Error('remove');
  } catch { console.log('e2e-zalo: S12 cleanup failed (remove account)'); }
  try {
    for (const id of [h.tenantId, h.other.tenantId]) rmSync(join(CONTROL_DIR, 'allow', id), { force: true });
    for (const file of ['lookups.json', 'portal-codes.jsonl']) rmSync(join(CONTROL_DIR, h.accountId, file), { force: true });
  } catch { console.log('e2e-zalo: S12 cleanup failed (files)'); }
}
