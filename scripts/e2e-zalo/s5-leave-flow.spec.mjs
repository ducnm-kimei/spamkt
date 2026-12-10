// DEV/TEST ONLY (S5-16f): real UI and HTTP API, fake Zalo SDK, no real service.
// One serial flow on the fresh tenant of SMOKE_MODE=e2e-setup-s5b: shift roster -> use_shifts -> customer
// slots -> leave request -> approval -> "Cần xử lý" -> technician's "Lịch của tôi".
// Never print credentials, names, booking links, reasons or raw Playwright errors.
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync, rmSync } from 'node:fs';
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

const isPerson = (p) => typeof p?.login === 'string' && p.login.length > 0 &&
  typeof p.password === 'string' && p.password.length > 0 && UUID.test(p.userId) &&
  typeof p.name === 'string' && p.name.length > 0;
function takeHandoff() {
  const file = process.env.E2E_S5B_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error('E2E_S5B_HANDOFF must be under the e2e handoff directory');
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    if (!(UUID.test(h?.tenantId) && UUID.test(h.accountId) && typeof h.host === 'string' && /^[a-z0-9.-]+$/.test(h.host) &&
      h.host.endsWith(`.${ROOT_DOMAIN}`) && h.owner?.login && h.owner?.password &&
      ['manager', 'saleA', 'ktv', 'otherKtv'].every((key) => isPerson(h[key])) &&
      typeof h.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(h.date) &&
      typeof h.templateName === 'string' && h.templateName.length > 0 &&
      typeof h.serviceName === 'string' && h.serviceName.length > 0))
      throw new Error('invalid');
    return h;
  } catch {
    throw new Error('e2e-zalo: the S5b handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
  }
}
const step = async (name, fn) => {
  try {
    await test.step(name, fn, { timeout: STEP_MS });
  } catch (err) {
    console.log(`e2e-zalo: FAILED at ${name}`);
    console.log(`e2e-zalo: reason ${String(err?.message ?? err).split('\n')[0].slice(0, 200)}`);
    throw new Error(`e2e-zalo: step ${name} failed`, { cause: err });
  }
  console.log(`e2e-zalo: ok ${name}`);
};
async function personPage(browser, contexts, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh', viewport });
  contexts.push(context);
  await context.addInitScript(
    "try { localStorage.setItem('spamkt.push.onboarding', 'later'); } catch (e) { void e; }",
  );
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_MS);
  page.setDefaultNavigationTimeout(STEP_MS);
  return page;
}
/** On a failed wait on the leave page: counts and the URL path only, never page text or secrets. */
async function leavePageDiagnostics(page, meStatus) {
  const count = async (locator) => locator.count().catch(() => -1);
  const counts = {
    meStatus,
    h1: await count(page.locator('h1')),
    status403: await count(page.getByText('403', { exact: true })),
    heading: await count(page.getByRole('heading', { name: 'Nghỉ & đổi ca' })),
    readOnly: await count(page.getByText('Trang này chỉ hiện yêu cầu của chính bạn', { exact: false })),
    noBranch: await count(page.getByText('Bạn chưa thuộc cơ sở nào', { exact: false })),
    forbidden: await count(page.getByText('Bạn chưa có quyền truy cập', { exact: true })),
    path: new URL(page.url()).pathname,
  };
  console.log(`e2e-zalo: s5b-leave page ${JSON.stringify(counts)}`);
}
async function logIn(page, at, person) {
  await page.goto(at('/dang-nhap'));
  await page.getByLabel('Số điện thoại hoặc email', { exact: true }).fill(person.login);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page).not.toHaveURL(/dang-nhap/, wait);
}
const publicResponse = (page, suffix, method) => page.waitForResponse((res) =>
  new URL(res.url()).pathname.endsWith(suffix) && res.request().method() === method,
  wait,
);
async function openSlots(page, url, serviceName, date) {
  await page.goto(url);
  await page.getByRole('radio', { name: serviceName, exact: false }).check();
  const loaded = publicResponse(page, '/slots', 'GET');
  await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  let response = await loaded;
  if (await page.getByLabel('Ngày đặt lịch', { exact: true }).inputValue() !== date) {
    const changed = publicResponse(page, '/slots', 'GET');
    await page.getByLabel('Ngày đặt lịch', { exact: true }).fill(date);
    response = await changed;
  }
  expect(response.status()).toBe(200);
  return (await response.json()).slots;
}
function uuidv7() {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('S5 leave flow: roster, use_shifts, slots, leave, approval, affected and my day', async ({ browser }) => {
  test.setTimeout(9 * STEP_MS + 120_000);
  const contexts = [];
  let h, ownerToken, branchId, bookingUrl, affected;
  const at = (path) => `http://${h.host}${path}`;
  const D = () => h.date;
  const ok = (res, status) => { expect(res.status).toBe(status); return res.body; };
  try {
    await step('s5b-roster', async () => {
      h = takeHandoff();
      ownerToken = await loginToken(h, h.owner);
      const branches = ok(await api(h.host, 'GET', '/branches', undefined, ownerToken), 200);
      branchId = branches?.items?.[0]?.id;
      expect(UUID.test(branchId)).toBe(true);
      const page = await personPage(browser, contexts);
      await logIn(page, at, h.owner);
      await page.goto(at(`/lich-lam-viec?tab=tuan&date=${D()}`));
      const cellLabel = `Xếp ca cho ${h.ktv.name} ngày ${D().slice(8, 10)}/${D().slice(5, 7)}`;
      await page.getByRole('button', { name: cellLabel, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Xếp ca', exact: true });
      await dialog.getByRole('checkbox', { name: new RegExp(escapeRe(h.templateName)) }).check();
      await dialog.getByRole('button', { name: 'Lưu ca', exact: true }).click();
      await expect(dialog).toHaveCount(0, wait);
      const list = ok(await api(h.host, 'GET', `/branches/${branchId}/shifts?from=${D()}&to=${D()}`, undefined, ownerToken), 200);
      const mine = (list?.items ?? []).filter((s) => s.userId === h.ktv.userId);
      expect(mine).toHaveLength(1);
      expect(Date.parse(mine[0].startsAt)).toBe(Date.parse(`${D()}T02:00:00.000Z`));
      expect(Date.parse(mine[0].endsAt)).toBe(Date.parse(`${D()}T04:00:00.000Z`));
      // S16 (C2): every role holder starts with a weekly "full day" default, which applies on any day
      // without an explicit shift. Give each other staff member the same 09:00-11:00 shift on this
      // day, so the shifts alone decide the open times checked in s5b-customer.
      const ownerId = JSON.parse(Buffer.from(ownerToken.split('.')[1], 'base64url').toString('utf8')).sub;
      for (const userId of [ownerId, h.manager.userId, h.saleA.userId, h.otherKtv.userId]) {
        expect(UUID.test(userId)).toBe(true);
        ok(await api(h.host, 'PUT', `/branches/${branchId}/shifts/${userId}/${D()}`,
          { version: 0, templateIds: [h.templateId] }, ownerToken), 200);
      }
    });

    await step('s5b-enable', async () => {
      const page = await personPage(browser, contexts);
      await logIn(page, at, h.owner);
      await page.goto(at('/cai-dat/ca-lam'));
      await expect(page.getByRole('heading', { name: 'Dùng ca làm', exact: true })).toBeVisible(wait);
      const toggle = page.getByRole('switch', { name: 'Đặt lịch theo ca làm của cơ sở', exact: true });
      await expect(toggle).toBeEnabled(wait);
      await toggle.click();
      const confirm = page.getByRole('dialog', { name: 'Bật dùng ca làm?', exact: true });
      await expect.poll(async () => (await confirm.isVisible()) || (await toggle.getAttribute('aria-checked')) === 'true', wait).toBe(true);
      if (await confirm.isVisible()) await confirm.getByRole('button', { name: 'Vẫn bật', exact: true }).click();
      await expect(toggle).toHaveAttribute('aria-checked', 'true', wait);
      await expect(toggle).toHaveText('Đang bật');
      const settings = ok(await api(h.host, 'GET', `/branches/${branchId}/booking-settings`, undefined, ownerToken), 200);
      expect(settings?.useShifts).toBe(true);
    });

    await step('s5b-customer', async () => {
      const sale = await personPage(browser, contexts);
      await logIn(sale, at, h.saleA);
      await sale.goto(at('/hop-chat'));
      const thread = sale.getByRole('link').filter({ hasText: 'e2e S4 inbound ' });
      await expect(thread).toHaveCount(1, wait);
      await thread.click();
      await sale.getByRole('button', { name: 'Gửi link đặt lịch', exact: true }).click();
      await sale.getByRole('dialog', { name: 'Gửi link đặt lịch?', exact: true })
        .getByRole('button', { name: 'Gửi link', exact: true }).click();
      const message = sale.getByRole('log', { name: 'Tin nhắn', exact: true })
        .locator('[data-slot="message"]').filter({ hasText: '/dat-lich/' });
      await expect(message).toHaveCount(1, wait);
      await expect(message.getByText('Đã gửi', { exact: true })).toBeVisible(wait);
      const text = await message.locator('p').filter({ hasText: '/dat-lich/' }).textContent();
      const href = /\/dat-lich\/[A-Za-z0-9_-]+/.exec(text ?? '')?.[0];
      expect(Boolean(href)).toBe(true);
      bookingUrl = new URL(href, at('/')).href;
      const customer = await personPage(browser, contexts);
      const slots = await openSlots(customer, bookingUrl, h.serviceName, D());
      const lo = Date.parse(`${D()}T02:00:00Z`), hi = Date.parse(`${D()}T04:00:00Z`);
      expect(slots.length).toBeGreaterThan(0);
      expect(slots.every((s) => Date.parse(s.startsAt) >= lo && Date.parse(s.startsAt) < hi)).toBe(true);
      const slot = (name) => customer.getByRole('button', { name, exact: true });
      await expect(slot('09:00')).toBeVisible(wait);
      await expect(slot('10:30')).toBeVisible(wait);
      for (const name of ['08:30', '11:00', '14:00']) await expect(slot(name)).toHaveCount(0);
    });

    await step('s5b-leave', async () => {
      // The confirmed appointment goes in first (the leave request then overlaps it): 10:00 is inside the shift.
      // API fixture: its own awaited block, every call checked on status before any page opens.
      {
      const services = ok(await api(h.host, 'GET', '/services', undefined, ownerToken), 200);
      const service = (services?.items ?? []).find((s) => s.name === h.serviceName);
      expect(UUID.test(service?.id)).toBe(true);
      const customerName = `Khach E2E nghi ${randomBytes(3).toString('hex')}`;
      const customer = ok(await api(h.host, 'POST', '/customers', { fullName: customerName, primaryBranchId: branchId }, ownerToken), 201);
      const rooms = ok(await api(h.host, 'GET', `/branches/${branchId}/resources`, undefined, ownerToken), 200);
      const room = (rooms?.items ?? []).find((r) => r.kind === 'room');
      expect(UUID.test(room?.id)).toBe(true);
      const appt = ok(await api(h.host, 'POST', '/appointments', {
        customerId: customer.id, branchId, serviceId: service.id, startsAt: `${D()}T10:00:00+07:00`,
        performerUserId: h.ktv.userId, resourceId: room.id, status: 'confirmed',
      }, ownerToken, { 'Idempotency-Key': uuidv7() }), 200);
      expect(UUID.test(appt?.id)).toBe(true);
      affected = { id: appt.id, customerName };
      }
      const page = await personPage(browser, contexts, { width: 390, height: 844 });
      await logIn(page, at, h.ktv);
      // Status of the page's own /me read only (never its body), for the diagnostics below.
      let meStatus = 'none';
      page.on('response', (res) => {
        if (new URL(res.url()).pathname === '/api/me') meStatus = String(res.status());
      });
      await page.goto(at('/lich-lam-viec/nghi'), { waitUntil: 'domcontentloaded' });
      const requestButton = page.getByRole('button', { name: 'Xin nghỉ', exact: true });
      // Shorter than the step budget, so the diagnostics still run inside the step on a failed wait.
      const pageWait = { timeout: Math.floor((STEP_MS * 2) / 3) };
      try {
        await expect(page.getByRole('heading', { name: 'Nghỉ & đổi ca' })).toBeVisible(pageWait);
        await expect(requestButton).toBeVisible(pageWait);
      } catch (err) {
        await leavePageDiagnostics(page, meStatus);
        throw err;
      }
      await requestButton.click();
      const dialog = page.getByRole('dialog', { name: 'Xin nghỉ', exact: true });
      await dialog.getByLabel('Từ ngày', { exact: true }).fill(D());
      await dialog.getByLabel('Đến ngày', { exact: true }).fill(D());
      await dialog.getByLabel('Lý do (không bắt buộc)', { exact: true }).fill('e2e nghi');
      await dialog.getByRole('button', { name: 'Gửi yêu cầu', exact: true }).click();
      await expect(dialog).toHaveCount(0, wait);
      await expect(page.getByText('Chờ duyệt', { exact: true })).toBeVisible(wait);
    });

    await step('s5b-approve', async () => {
      const page = await personPage(browser, contexts);
      await logIn(page, at, h.manager);
      await page.goto(at('/lich-lam-viec/nghi'));
      await page.getByRole('tab', { name: /^Chờ duyệt/ }).click();
      const rows = page.getByRole('tabpanel').getByRole('listitem');
      await expect(rows).toHaveCount(1, wait);
      await rows.first().getByRole('button', { name: 'Duyệt', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Duyệt yêu cầu này?', exact: true });
      await expect(dialog).toContainText('Còn 1 lịch hẹn đã nhận bị ảnh hưởng', wait);
      await dialog.getByRole('button', { name: 'Vẫn duyệt', exact: true }).click();
      await expect(dialog).toHaveCount(0, wait);
      await expect(page.getByRole('tabpanel').getByRole('listitem')).toHaveCount(0, wait);
      const list = ok(await api(h.host, 'GET',
        `/branches/${branchId}/time-off?from=${D()}&to=${addDays(D(), 1)}&status=approved`, undefined, ownerToken), 200);
      expect((list?.items ?? []).filter((r) => r.userId === h.ktv.userId && r.status === 'approved')).toHaveLength(1);
    });

    await step('s5b-affected', async () => {
      const page = await personPage(browser, contexts);
      await logIn(page, at, h.manager);
      await page.goto(at('/'));
      await expect(page.getByText('Cần xử lý', { exact: true })).toBeVisible(wait);
      // The dashboard has no <main> landmark of its own: scope to the stat card.
      const card = page.locator('[data-card="affectedAppointments"]');
      await expect(card).toHaveCount(1, wait);
      await expect(card).toContainText(/Cần xử lý\s*1(?!\d)/, wait);
      const token = await loginToken(h, h.manager);
      const res = ok(await api(h.host, 'GET', `/appointments/affected?branchId=${branchId}`, undefined, token), 200);
      expect((res?.items ?? []).map((item) => item.appointmentId)).toEqual([affected.id]);
      // The dashboard card has no link target yet: the day view shows the affected appointment.
      await page.goto(at(`/lich-hen?tab=ngay&date=${D()}`));
      await expect(page.getByText(affected.customerName).first()).toBeVisible(wait);
    });

    await step('s5b-myday', async () => {
      const token = await loginToken(h, h.ktv);
      const json = ok(await api(h.host, 'GET', '/me/today', undefined, token), 200);
      const raw = JSON.stringify(json);
      for (const key of ['skinCondition', 'allergies', 'contraindications', 'notes', 'photos'])
        expect(raw.includes(`"${key}"`)).toBe(false);
      const hasTomorrow = (json.shifts ?? []).some((s) => s.workDate !== json.date);
      const page = await personPage(browser, contexts, { width: 390, height: 844 });
      await logIn(page, at, h.ktv);
      await page.goto(at('/lich-cua-toi'));
      await expect(page.getByRole('heading', { name: 'Lịch của tôi' }).first()).toBeVisible(wait);
      await expect(page.getByText('Hôm nay bạn chưa có lịch hẹn.', { exact: true })).toBeVisible(wait);
      await expect(page.getByText(/^Ngày mai: /)).toHaveCount(hasTomorrow ? 1 : 0, wait);
      expect(/\d{10}/.test(await page.getByRole('main').innerText())).toBe(false);
      // Own scope: the technician's schedule never lists the other technician's row.
      await page.goto(at(`/lich-lam-viec?tab=tuan&date=${D()}`));
      await expect(page.getByRole('heading').first()).toBeVisible(wait);
      await expect(page.getByText(h.otherKtv.name, { exact: true })).toHaveCount(0);
    });
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) await cleanup(h);
  }
});

async function api(host, method, path, body, token, extra = {}) {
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
async function cleanup(h) {
  for (const person of [h.saleA, h.manager, h.ktv, h.otherKtv]) {
    try {
      const token = await loginToken(h, person);
      for (const device of await devices(h, token)) {
        const res = await api(h.host, 'DELETE', `/push/subscriptions/${device.id}`, undefined, token);
        if (res.status < 200 || res.status >= 300) throw new Error('remove');
      }
    } catch { console.log('e2e-zalo: S5b cleanup failed (remove device)'); }
  }
  try {
    const token = await loginToken(h, h.owner);
    const res = await api(h.host, 'DELETE', `/channel-accounts/${h.accountId}`, undefined, token);
    if (res.status < 200 || res.status >= 300) throw new Error('remove');
  } catch { console.log('e2e-zalo: S5b cleanup failed (remove account)'); }
  try {
    rmSync(join(CONTROL_DIR, 'allow', h.tenantId), { force: true });
  } catch { console.log('e2e-zalo: S5b cleanup failed (allowlist)'); }
}
