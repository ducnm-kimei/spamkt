// DEV/TEST ONLY (S4-16g): real UI, fake Zalo SDK and recording push transport; no real services.
// The driver owns files; finally removes synthetic devices and the fake channel via the API.
// Never print credentials, booking links, phone numbers, push endpoints or raw Playwright errors.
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

let s4Handoff;
let s4Record;
let s4ConversationId;
let s4Phone;

const isPerson = (p) => typeof p?.login === 'string' && p.login.length > 0 &&
  typeof p.password === 'string' && p.password.length > 0 && UUID.test(p.userId) &&
  typeof p.name === 'string' && p.name.length > 0;
function takeHandoff() {
  const file = process.env.E2E_S4_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error('E2E_S4_HANDOFF must be under the e2e handoff directory');
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    if (!(UUID.test(h?.tenantId) && UUID.test(h.accountId) &&
      typeof h.host === 'string' && /^[a-z0-9.-]+$/.test(h.host) &&
      h.host.endsWith(`.${ROOT_DOMAIN}`) && h.owner?.login && h.owner?.password &&
      ['saleA', 'manager', 'ktv', 'otherKtv'].every((key) => isPerson(h[key])) &&
      h.ktv.userId.toLowerCase() !== h.otherKtv.userId.toLowerCase() &&
      typeof h.serviceName === 'string' && h.serviceName.length > 0 &&
      typeof h.endpointHash === 'string' && /^[0-9a-f]{16}$/.test(h.endpointHash)))
      throw new Error('invalid');
    return h;
  } catch {
    throw new Error('e2e-zalo: the S4 handoff file is missing or invalid');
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
const step = async (name, fn) => {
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
    await test.step(name, () => fn(detail), { timeout: STEP_MS });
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
  if (date && await page.getByLabel('Ngày đặt lịch', { exact: true }).inputValue() !== date) {
    const changed = publicResponse(page, '/slots', 'GET');
    await page.getByLabel('Ngày đặt lịch', { exact: true }).fill(date);
    response = await changed;
  }
  expect(response.status()).toBe(200);
  return (await response.json()).slots;
}

// A slot about to start can be refused (startsAt < now) before the click lands: keep a margin.
const ahead = (list) => list.filter((slot) => Date.parse(slot.startsAt) - Date.now() >= 5 * 60_000);

test('S4 booking: customer message to completed appointment', async ({ browser }) => {
  test.setTimeout(9 * STEP_MS + 60_000);
  const contexts = [];
  let h, record, saleA, manager, ktv, customer, duplicate, bookingUrl, date, appointmentId;
  let conversationId, managerEndpoints, ktvEndpoints;
  let passed = false;
  const at = (path) => `http://${h.host}${path}`;
  const log = () => saleA.getByRole('log', { name: 'Tin nhắn', exact: true });
  const sheet = (page) => page.getByRole('dialog', { name: h.serviceName, exact: true });
  const completedStatus = (page) => sheet(page).locator('span.rounded-badge').filter({ hasText: /^Hoàn thành$/ });
  // The current recording worker writes payload.id as conversationId even for appointment kinds.
  const pushes = (kind) => pushLines(record).filter((line) => line.kind === kind &&
    (line.appointmentId ?? line.conversationId) === appointmentId);
  const noSalePush = () => expect(pushes('appointment_pending').filter((p) => p.endpoint === h.endpointHash)).toHaveLength(0);
  try {
    await step('s4-link', async (detail) => {
      h = await detail('handoff', takeHandoff);
      record = await detail('push-record-path', recordFile);
      s4Handoff = h;
      s4Record = record;
      saleA = await detail('sale-context', () => personPage(browser, contexts));
      manager = await detail('manager-context', () => personPage(browser, contexts));
      ktv = await detail('ktv-context', () => personPage(browser, contexts));
      await detail('sale-login', () => logIn(saleA, at, h.saleA));
      await detail('manager-login', () => logIn(manager, at, h.manager));
      await detail('ktv-login', () => logIn(ktv, at, h.ktv));
      // The setup registers only Sale A; exercise delivery/exclusion with devices for all staff.
      managerEndpoints = [await detail('manager-device', () => registerDevice(h, h.manager))];
      ktvEndpoints = [await detail('ktv-device', () => registerDevice(h, h.ktv))];
      await detail('other-ktv-device', () => registerDevice(h, h.otherKtv));
      await detail('open-inbox', () => saleA.goto(at('/hop-chat')));
      const thread = saleA.getByRole('link').filter({ hasText: 'e2e S4 inbound ' });
      await detail('seeded-thread-count', () => expect(thread).toHaveCount(1, wait));
      const href = await detail('seeded-thread-href', () => thread.getAttribute('href'));
      conversationId = /\/hop-chat\/([0-9a-f-]{36})/i.exec(href ?? '')?.[1];
      s4ConversationId = conversationId;
      await detail('conversation-id', () => expect(UUID.test(conversationId)).toBe(true));
      await detail('open-thread', () => thread.click());
      await detail('booking-link-button', () => saleA.getByRole('button', { name: 'Gửi link đặt lịch', exact: true }).click());
      await detail('confirm-booking-link', () => saleA.getByRole('dialog', { name: 'Gửi link đặt lịch?', exact: true })
        .getByRole('button', { name: 'Gửi link', exact: true }).click());
      const message = log().locator('[data-slot="message"]').filter({ hasText: '/dat-lich/' });
      await detail('booking-message-count', () => expect(message).toHaveCount(1, wait));
      await detail('booking-message-sent', () => expect(message.getByText('Đã gửi', { exact: true })).toBeVisible(wait));
      // Read the body paragraph so the adjacent sender/time cannot be appended to the token.
      const text = await detail('booking-message-text', () => message.locator('p').filter({ hasText: '/dat-lich/' }).textContent());
      // Phone masking may alter a numeric hostname; use the path on the known tenant host.
      const bookingHref = /\/dat-lich\/[A-Za-z0-9_-]+/.exec(text ?? '')?.[0];
      await detail('booking-url-present', () => expect(Boolean(bookingHref)).toBe(true));
      const url = await detail('booking-url-parse', () => new URL(bookingHref, at('/')));
      await detail('booking-url-host', () => expect(url.host).toBe(h.host));
      await detail('booking-url-path', () => expect(url.pathname).toMatch(/^\/dat-lich\/[A-Za-z0-9_-]+$/));
      bookingUrl = url.href;
    });

    await step('s4-hold', async (detail) => {
      customer = await detail('customer-context', () => personPage(browser, contexts));
      let holds = 0, requests = 0;
      customer.on('request', (req) => {
        if (req.method() !== 'POST') return;
        const path = new URL(req.url()).pathname;
        if (/\/public\/booking\/[^/]+\/hold$/.test(path)) holds++;
        if (/\/public\/booking\/[^/]+\/requests$/.test(path)) requests++;
      });
      let slots = ahead(await detail('initial-slots', () => openSlots(customer, bookingUrl, h.serviceName)));
      const input = customer.getByLabel('Ngày đặt lịch', { exact: true });
      date = await detail('initial-date', () => input.inputValue());
      const max = await detail('last-bookable-date', () => input.getAttribute('max'));
      while (!slots.length && date < max) {
        date = new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
        const loaded = publicResponse(customer, '/slots', 'GET');
        await detail('next-slot-date', () => input.fill(date));
        const res = await detail('next-slots-response', () => loaded);
        await detail('next-slots-status', () => expect(res.status()).toBe(200));
        slots = ahead(await detail('next-slots-body', async () => (await res.json()).slots));
      }
      await detail('available-slot-count', () => expect(slots.length).toBeGreaterThan(0));
      // Two tabs on the same link can replace its hold, but only one request may consume it.
      duplicate = await detail('duplicate-context', () => personPage(browser, contexts));
      await detail('duplicate-slots', () => openSlots(duplicate, bookingUrl, h.serviceName, date));
      const slotName = new Intl.DateTimeFormat('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit',
      }).format(new Date(slots[0].startsAt));
      await detail('select-slot', () => customer.getByRole('button', { name: slotName, exact: true }).click());
      await detail('contact-name', () => customer.getByLabel('Tên', { exact: true }).fill('Khách E2E'));
      s4Phone = `090${Date.now().toString().slice(-7)}`;
      await detail('contact-phone', () => customer.getByLabel('Số điện thoại', { exact: true }).fill(s4Phone));
      await detail('customer-consent', () => customer.getByRole('checkbox', { name: /^Tôi đồng ý cung cấp thông tin để / }).check());
      await detail('duplicate-select-slot', () => duplicate.getByRole('button', { name: slotName, exact: true }).click());
      await detail('duplicate-consent', () => duplicate.getByRole('checkbox', { name: /^Tôi đồng ý cung cấp thông tin để / }).check());
      const submitted = publicResponse(customer, '/requests', 'POST');
      await detail('submit-booking', () => customer.getByRole('button', { name: 'Xác nhận đặt lịch', exact: true }).click());
      await detail('submit-status', async () => expect((await submitted).status()).toBe(201));
      await detail('pending-receipt', () => expect(customer.getByText('Chờ nhân viên xác nhận', { exact: true })).toBeVisible(wait));
      await detail('hold-request-count', () => expect(holds).toBe(1));
      await detail('submit-request-count', () => expect(requests).toBe(1));
      await detail('reload-booking', () => customer.reload());
      await detail('reloaded-service', () => expect(customer.getByRole('radio', { name: h.serviceName, exact: false })).toBeVisible(wait));
      await detail('masked-local-phone', () => expect(customer.getByRole('main')).not.toContainText(s4Phone, wait));
      await detail('masked-international-phone', () => expect(customer.getByRole('main')).not.toContainText(`+84${s4Phone.slice(1)}`, wait));
      const conflict = publicResponse(duplicate, '/requests', 'POST');
      await detail('duplicate-submit', () => duplicate.getByRole('button', { name: 'Xác nhận đặt lịch', exact: true }).click());
      await detail('duplicate-conflict-status', async () => expect((await conflict).status()).toBe(409));
      await detail('duplicate-refusal-visible', () => expect(duplicate.getByRole('heading', {
        name: 'Bạn đang có một yêu cầu đặt lịch với spa. Vui lòng kiểm tra Zalo hoặc liên hệ spa.', exact: true,
      })).toBeVisible(wait));
      await detail('final-hold-request-count', () => expect(holds).toBe(1));
      await detail('final-submit-request-count', () => expect(requests).toBe(1));
    });

    await step('s4-pending', async (detail) => {
      await detail('open-manager-calendar', () => manager.goto(at('/lich-hen')));
      await detail('calendar-heading', () => expect(manager.getByRole('heading', { name: 'Lịch hẹn', exact: true })).toBeVisible(wait));
      await detail('open-pending-tab', () => manager.getByRole('tab', { name: /^Chờ duyệt/ }).click());
      const row = manager.getByRole('tabpanel').getByRole('link').filter({ hasText: h.serviceName });
      await detail('pending-row-count', () => expect(row).toHaveCount(1, wait));
      await detail('pending-row-status', () => expect(row.getByText('Chờ duyệt', { exact: true })).toBeVisible(wait));
      appointmentId = await detail('pending-row-id', async () => new URL(await row.getAttribute('href'), at('/')).searchParams.get('id'));
      await detail('appointment-id-valid', () => expect(UUID.test(appointmentId)).toBe(true));
      await detail('pending-push-count', () => expect.poll(() => pushes('appointment_pending').length, wait).toBe(1));
      await detail('pending-push-manager', () => expect(managerEndpoints).toContain(pushes('appointment_pending')[0].endpoint));
      await detail('pending-push-no-sale', noSalePush);
      await detail('open-pending-detail', () => row.click()); // UI barrier before re-reading the record.
      await detail('pending-detail-approve-button', () => expect(sheet(manager).getByRole('button', { name: 'Duyệt', exact: true })).toBeVisible(wait));
      await detail('barrier-pending-push-count', () => expect(pushes('appointment_pending')).toHaveLength(1));
      await detail('barrier-pending-push-no-sale', noSalePush);
    });

    await step('s4-approve', async (detail) => {
      await detail('open-approval-dialog', () => sheet(manager).getByRole('button', { name: 'Duyệt', exact: true }).click());
      const dialog = manager.getByRole('dialog', { name: 'Duyệt lịch hẹn', exact: true });
      await detail('select-performer', () => dialog.getByRole('radio', { name: h.ktv.name, exact: true }).check());
      await detail('confirm-approval', () => dialog.getByRole('button', { name: 'Xác nhận duyệt', exact: true }).click());
      await detail('approval-dialog-closed', () => expect(dialog).toBeHidden(wait));
      await detail('approved-check-in-button', () => expect(sheet(manager).getByRole('button', { name: 'Check-in', exact: true })).toBeVisible(wait));
      await detail('approved-performer-name', () => expect(sheet(manager).getByText(h.ktv.name, { exact: true })).toBeVisible(wait));
    });

    await step('s4-sent', async (detail) => {
      await detail('open-customer-thread', () => saleA.goto(at(`/hop-chat/${conversationId}`)));
      // The request also queues a received notice: its sent label cannot prove approval delivery.
      const result = log().locator('[data-slot="message"]').filter({ hasText: 'đã xác nhận lịch' })
        .filter({ hasText: h.serviceName });
      await detail('confirmation-message-count', () => expect(result).toHaveCount(1, wait));
      await detail('confirmation-message-sent', () => expect(result.getByText('Đã gửi', { exact: true })).toBeVisible(wait));
      await detail('thread-send-error-count', () => expect(log().getByText('Lỗi', { exact: true })).toHaveCount(0, wait));
    });

    await step('s4-ktv', async (detail) => {
      await detail('open-performer-calendar', () => ktv.goto(at(`/lich-hen?date=${date}`)));
      const panel = ktv.getByRole('tabpanel');
      const row = panel.getByRole('link').filter({ hasText: h.serviceName }).first();
      await detail('performer-appointment-visible', () => expect(row).toBeVisible(wait));
      await detail('performer-appointment-confirmed', () => expect(row.getByText('Đã xác nhận', { exact: true })).toBeVisible(wait));
      const ids = await detail('performer-calendar-ids', () => panel.getByRole('link').evaluateAll((links) => links.map((link) =>
        new URL(link.href).searchParams.get('id'))));
      await detail('performer-calendar-scope', () => expect([...new Set(ids)]).toEqual([appointmentId]));
      await detail('performer-no-unassigned-region', () => expect(panel.getByRole('region', { name: 'Chưa gán', exact: true })).toHaveCount(0, wait));
      await detail('other-ktv-fixture', () => expect(isPerson(h.otherKtv) && h.otherKtv.userId !== h.ktv.userId).toBe(true));
      const other = await detail('other-ktv-context', () => personPage(browser, contexts));
      await detail('other-ktv-login', () => logIn(other, at, h.otherKtv));
      const loaded = other.waitForResponse((res) => new URL(res.url()).pathname === '/api/appointments' && res.request().method() === 'GET', wait);
      await detail('open-other-ktv-calendar', () => other.goto(at(`/lich-hen?date=${date}`)));
      const response = await detail('other-ktv-list-response', () => loaded);
      await detail('other-ktv-list-status', () => expect(response.status()).toBe(200));
      const items = await detail('other-ktv-list-body', async () => (await response.json()).items);
      await detail('other-ktv-appointment-excluded', () => expect(items.map((item) => item.id)).not.toContain(appointmentId));
      await detail('other-ktv-calendar-loaded', () => expect(other.getByText('Đang tải lịch hẹn', { exact: true })).toBeHidden(wait));
      await detail('other-ktv-no-appointment-link', () => expect(other.getByRole('tabpanel').getByRole('link').and(other.locator(`[href*="${appointmentId}"]`))).toHaveCount(0, wait));
      await detail('performer-assignment-push', () => expect.poll(() => pushes('appointment_assigned').filter((p) => ktvEndpoints.includes(p.endpoint)).length, wait).toBe(1));
      await detail('assignment-push-count', () => expect(pushes('appointment_assigned')).toHaveLength(1));
      await detail('assignment-push-no-others', () => expect(pushes('appointment_assigned').filter((p) => !ktvEndpoints.includes(p.endpoint))).toHaveLength(0));
    });

    await step('s4-done', async (detail) => {
      await detail('manager-check-in', () => sheet(manager).getByRole('button', { name: 'Check-in', exact: true }).click());
      await detail('checked-in-status', () => expect(sheet(manager).getByText('Đã check-in', { exact: true })).toBeVisible(wait));
      await detail('open-performer-detail', () => ktv.goto(at(`/lich-hen?date=${date}&id=${appointmentId}`)));
      await detail('performer-start', () => sheet(ktv).getByRole('button', { name: 'Đang làm', exact: true }).click());
      await detail('performer-complete-enabled', () => expect(sheet(ktv).getByRole('button', { name: 'Hoàn thành', exact: true })).toBeEnabled(wait));
      await detail('performer-complete', () => sheet(ktv).getByRole('button', { name: 'Hoàn thành', exact: true }).click());
      await detail('performer-complete-button-gone', () => expect(sheet(ktv).getByRole('button', { name: 'Hoàn thành', exact: true })).toHaveCount(0, wait));
      await detail('performer-completed-status', () => expect(completedStatus(ktv)).toHaveText('Hoàn thành', wait));
      await detail('reload-manager-detail', () => manager.reload());
      await detail('manager-complete-button-gone', () => expect(sheet(manager).getByRole('button', { name: 'Hoàn thành', exact: true })).toHaveCount(0, wait));
      await detail('manager-completed-status', () => expect(completedStatus(manager)).toHaveText('Hoàn thành', wait));
      await detail('history-heading', () => expect(sheet(manager).getByRole('heading', { name: 'Lịch sử', exact: true })).toBeVisible(wait));
      const transitions = sheet(manager).getByRole('listitem').filter({ hasText: '→' });
      await detail('history-transition-count', () => expect(transitions).toHaveCount(4, wait));
      for (const [status, label] of [['Đã xác nhận', 'history-confirmed'], ['Đã check-in', 'history-checked-in'], ['Đang làm', 'history-in-progress'], ['Hoàn thành', 'history-completed']])
        await detail(label, () => expect(transitions.filter({ hasText: new RegExp(`→ ${status}$`) })).toHaveCount(1, wait));
      await detail('final-pending-push-count', () => expect(pushes('appointment_pending')).toHaveLength(1));
      await detail('final-pending-push-no-sale', noSalePush);
      await detail('final-assignment-push-endpoints', () => expect(pushes('appointment_assigned').map((p) => p.endpoint)).toEqual(ktvEndpoints));
    });
    passed = true;
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h && !passed) await cleanup(h);
  }
});

test('S4 proposal: customer confirms another time', async ({ browser }) => {
  test.setTimeout(4 * STEP_MS + 60_000);
  const contexts = [];
  const h = s4Handoff;
  const record = s4Record;
  if (!h || !record || !s4ConversationId || !s4Phone) throw new Error('S4 handoff state was not retained');
  let saleA, manager, customer, bookingUrl, proposalUrl, date, appointmentId, pendingBefore, proposedTime;
  let passed = false;
  const at = (path) => `http://${h.host}${path}`;
  const log = () => saleA.getByRole('log', { name: 'Tin nhắn', exact: true });
  const sheet = (page) => page.getByRole('dialog', { name: h.serviceName, exact: true });
  const pendingTab = () => manager.getByRole('tab', { name: /^Chờ duyệt/ });
  const pendingCountResponse = () => publicResponse(manager, '/api/appointments/pending-count', 'GET');
  async function readPendingCount(loaded) {
    const response = await loaded;
    expect(response.status()).toBe(200);
    const { count } = await response.json();
    // The tab initially renders zero while the real count is loading.
    await expect(pendingTab()).toHaveText(`Chờ duyệt (${count})`, wait);
    return count;
  }
  const calendarRow = () => manager.getByRole('tabpanel').getByRole('link')
    .and(manager.locator(`[href*="id=${appointmentId}"]`));
  const pushes = (kind) => pushLines(record).filter((line) => line.kind === kind &&
    (line.appointmentId ?? line.conversationId) === appointmentId);

  try {
    await step('s4-propose', async (detail) => {
      saleA = await detail('sale-context', () => personPage(browser, contexts));
      manager = await detail('manager-context', () => personPage(browser, contexts));
      customer = await detail('customer-context', () => personPage(browser, contexts));
      await detail('sale-login', () => logIn(saleA, at, h.saleA));
      await detail('manager-login', () => logIn(manager, at, h.manager));
      await detail('open-thread', () => saleA.goto(at(`/hop-chat/${s4ConversationId}`)));
      await detail('booking-link-button', () => saleA.getByRole('button', { name: 'Gửi link đặt lịch', exact: true }).click());
      await detail('confirm-booking-link', () => saleA.getByRole('dialog', { name: 'Gửi link đặt lịch?', exact: true })
        .getByRole('button', { name: 'Gửi link', exact: true }).click());
      const messages = log().locator('[data-slot="message"]').filter({ hasText: '/dat-lich/' });
      await detail('fresh-booking-message-count', () => expect(messages).toHaveCount(2, wait));
      const message = messages.last();
      await detail('fresh-booking-message-sent', () => expect(message.getByText('Đã gửi', { exact: true })).toBeVisible(wait));
      const text = await detail('fresh-booking-message-text', () => message.locator('p').filter({ hasText: '/dat-lich/' }).textContent());
      const bookingHref = /\/dat-lich\/[A-Za-z0-9_-]+/.exec(text ?? '')?.[0];
      await detail('fresh-booking-url-present', () => expect(Boolean(bookingHref)).toBe(true));
      bookingUrl = new URL(bookingHref, at('/')).href;

      let slots = ahead(await detail('initial-slots', () => openSlots(customer, bookingUrl, h.serviceName)));
      const input = customer.getByLabel('Ngày đặt lịch', { exact: true });
      date = await detail('initial-date', () => input.inputValue());
      const max = await detail('last-bookable-date', () => input.getAttribute('max'));
      // Leave at least one alternative on the same day, even near closing time.
      while (slots.length < 2 && date < max) {
        date = new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
        const loaded = publicResponse(customer, '/slots', 'GET');
        await detail('next-slot-date', () => input.fill(date));
        const res = await detail('next-slots-response', () => loaded);
        await detail('next-slots-status', () => expect(res.status()).toBe(200));
        slots = ahead(await detail('next-slots-body', async () => (await res.json()).slots));
      }
      await detail('available-slot-count', () => expect(slots.length).toBeGreaterThan(1));
      const slotName = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' })
        .format(new Date(slots[0].startsAt));
      await detail('select-slot', () => customer.getByRole('button', { name: slotName, exact: true }).click());
      await detail('contact-name', () => customer.getByLabel('Tên', { exact: true }).fill('Khách E2E'));
      await detail('contact-phone', () => customer.getByLabel('Số điện thoại', { exact: true }).fill(s4Phone));
      await detail('customer-consent', () => customer.getByRole('checkbox', { name: /^Tôi đồng ý cung cấp thông tin để / }).check());
      const submitted = publicResponse(customer, '/requests', 'POST');
      await detail('submit-booking', () => customer.getByRole('button', { name: 'Xác nhận đặt lịch', exact: true }).click());
      await detail('submit-status', async () => expect((await submitted).status()).toBe(201));
      await detail('pending-receipt', () => expect(customer.getByText('Chờ nhân viên xác nhận', { exact: true })).toBeVisible(wait));

      const pendingLoaded = pendingCountResponse();
      await detail('open-manager-calendar', () => manager.goto(at('/lich-hen')));
      await detail('open-pending-tab', () => pendingTab().click());
      const row = manager.getByRole('tabpanel').getByRole('link').filter({ hasText: h.serviceName });
      await detail('pending-row-count', () => expect(row).toHaveCount(1, wait));
      await detail('pending-row-status', () => expect(row.getByText('Chờ duyệt', { exact: true })).toBeVisible(wait));
      await detail('pending-badge-before-proposal', async () => {
        pendingBefore = await readPendingCount(pendingLoaded);
        expect(pendingBefore).toBeGreaterThan(0);
      });
      appointmentId = await detail('pending-row-id', async () => new URL(await row.getAttribute('href'), at('/')).searchParams.get('id'));
      await detail('appointment-id-valid', () => expect(UUID.test(appointmentId)).toBe(true));
      await detail('pending-push-count', () => expect.poll(() => pushes('appointment_pending').length, wait).toBe(1));
      await detail('proposal-failure-push-count', () => expect(pushes('appointment_proposal_failed')).toHaveLength(0));
      await detail('open-pending-detail', () => row.click());
      await detail('proposal-action-visible', () => expect(sheet(manager).getByRole('button', { name: 'Đề xuất giờ', exact: true })).toBeVisible(wait));
      await detail('sale-open-pending-detail', () => saleA.goto(at(`/lich-hen?date=${date}&id=${appointmentId}`)));
      await detail('sale-pending-detail-visible', () => expect(sheet(saleA).getByText('Chờ duyệt', { exact: true }).first()).toBeVisible(wait));
      await detail('sale-proposal-action-absent', () => expect(sheet(saleA).getByRole('button', { name: 'Đề xuất giờ', exact: true })).toHaveCount(0, wait));
      await detail('open-proposal-dialog', () => sheet(manager).getByRole('button', { name: 'Đề xuất giờ', exact: true }).click());
      const dialog = manager.getByRole('dialog', { name: 'Đề xuất giờ khác', exact: true });
      await detail('proposal-performer', () => dialog.getByRole('combobox', { name: 'Người làm', exact: true }).selectOption({ label: h.ktv.name }));
      // Availability excludes this appointment, so its original time is also free;
      // proposing that unchanged start is rejected by the API with 422.
      const proposalTime = dialog.getByRole('button', { name: /^\d{2}:\d{2}$/ })
        .filter({ hasNotText: new RegExp(`^${slotName}$`) }).first();
      await detail('proposal-slot', () => proposalTime.click());
      proposedTime = (await detail('proposal-slot-time', () => proposalTime.innerText())).trim();
      const proposed = publicResponse(manager, `/appointments/${appointmentId}/propose`, 'POST');
      await detail('send-proposal', () => dialog.getByRole('button', { name: 'Gửi đề xuất', exact: true }).click());
      await detail('proposal-response-status', async () => expect((await proposed).status()).toBe(200));
      await detail('proposal-dialog-closed', () => expect(dialog).toBeHidden(wait));
      await detail('open-proposed-calendar', () => manager.goto(at(`/lich-hen?date=${date}`)));
      await detail('proposed-row-status', () => expect(calendarRow().getByText('Đề xuất giờ khác', { exact: true })).toBeVisible(wait));
      await detail('open-customer-thread', () => saleA.goto(at(`/hop-chat/${s4ConversationId}`)));
      const proposalMessage = log().locator('[data-slot="message"]')
        .filter({ hasText: 'đề xuất lịch' }).filter({ hasText: h.serviceName })
        .filter({ hasText: '/dat-lich/' });
      await detail('proposal-message-count', () => expect(proposalMessage).toHaveCount(1, wait));
      await detail('proposal-message-sent', () => expect(proposalMessage.getByText('Đã gửi', { exact: true })).toBeVisible(wait));
      const proposalText = await detail('proposal-message-text', () => proposalMessage.locator('p').filter({ hasText: '/dat-lich/' }).textContent());
      const proposalHref = /\/dat-lich\/[A-Za-z0-9_-]+/.exec(proposalText ?? '')?.[0];
      await detail('proposal-url-present', () => expect(Boolean(proposalHref)).toBe(true));
      proposalUrl = new URL(proposalHref, at('/')).href;
      await detail('proposal-url-distinct', () => expect(proposalUrl !== bookingUrl).toBe(true));
      await detail('final-pending-count', () => expect(pushes('appointment_pending')).toHaveLength(1));
      await detail('no-assignment-before-confirm', () => expect(pushes('appointment_assigned')).toHaveLength(0));
      await detail('proposal-failure-push-count', () => expect(pushes('appointment_proposal_failed')).toHaveLength(0));
    });

    await step('s4-confirm', async (detail) => {
      await detail('open-proposal', () => customer.goto(proposalUrl));
      await detail('proposal-heading', () => expect(customer.getByRole('heading', { name: 'Spa đề xuất giờ mới', exact: true })).toBeVisible(wait));
      const time = customer.locator('dl > div').filter({ hasText: 'Giờ đề xuất:' }).locator('time');
      await detail('proposed-time', () => expect(time).toContainText(proposedTime, wait));
      let confirmRequests = 0;
      customer.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/proposal/confirm'))
          confirmRequests++;
      });
      const confirm = customer.getByRole('button', { name: 'Xác nhận giờ mới', exact: true });
      const confirmed = publicResponse(customer, '/proposal/confirm', 'POST');
      await detail('double-confirm-proposal', () => confirm
        .evaluate((button) => { button.click(); button.click(); }));
      await detail('confirm-response-status', async () => expect((await confirmed).status()).toBe(200));
      await detail('confirmed-state', () => expect(customer.getByRole('heading', { name: 'Lịch hẹn đã được xác nhận', exact: true })).toBeVisible(wait));
      await detail('single-confirm-request', () => expect(confirmRequests).toBe(1));
      await detail('confirm-button-gone', () => expect(confirm).toHaveCount(0, wait));
      // Successful confirmation revokes the token. Used and unknown links show the same page.
      const unavailable = () => expect(customer.getByText(
        'Link không hợp lệ hoặc đã hết hạn. Vui lòng nhắn Zalo cho spa để nhận link mới.', { exact: true },
      )).toBeVisible(wait);
      await detail('reload-used-proposal', () => customer.reload());
      await detail('used-proposal-not-found', unavailable);
      await detail('open-unknown-proposal', () => customer.goto(at(`/dat-lich/${randomBytes(32).toString('base64url')}`)));
      await detail('unknown-proposal-not-found', unavailable);
      const pendingLoaded = pendingCountResponse();
      await detail('open-confirmed-calendar', () => manager.goto(at(`/lich-hen?date=${date}`)));
      await detail('confirmed-row-status', () => expect(calendarRow().getByText('Đã xác nhận', { exact: true })).toBeVisible(wait));
      await detail('pending-badge-after-confirm', async () => expect(await readPendingCount(pendingLoaded)).toBe(pendingBefore - 1));
      await detail('confirmed-history', () => calendarRow().click());
      const history = sheet(manager).getByRole('listitem');
      await detail('confirmed-history-row', () => expect(history.filter({ hasText: /→ Đã xác nhận$/ })).toHaveCount(1, wait));
      await detail('confirmed-from-proposed', () => expect(history.filter({ hasText: /Đề xuất giờ khác → Đã xác nhận$/ })).toHaveCount(1, wait));
      await detail('final-pending-push-count', () => expect(pushes('appointment_pending')).toHaveLength(1));
      await detail('final-proposal-failure-count', () => expect(pushes('appointment_proposal_failed')).toHaveLength(0));
    });
    passed = true;
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h && !passed) await cleanup(h);
  }
});

test('S4 exact time and overlap policy', async ({ browser }) => {
  test.setTimeout(3 * STEP_MS + 60_000);
  const contexts = [];
  const h = s4Handoff;
  if (!h || !s4Record || !s4ConversationId || !s4Phone) throw new Error('S4 handoff state was not retained');
  const conversationId = s4ConversationId;
  const phone = s4Phone;
  const D = new Date(Date.now() + 7 * 3600_000 + 5 * 86_400_000).toISOString().slice(0, 10);
  let saleA, owner, manager, customer, url1, url2, name, id;
  const at = (path) => `http://${h.host}${path}`;
  const log = () => saleA.getByRole('log', { name: 'Tin nhắn', exact: true });
  const field = (page, label) => page.getByLabel(label, { exact: true });

  async function freshLink(detail) {
    await detail('fresh-link-open-thread', () => saleA.goto(at(`/hop-chat/${conversationId}`)));
    const messages = log().locator('[data-slot="message"]').filter({ hasText: '/dat-lich/' });
    await detail('fresh-link-first-message', () => expect(messages.first()).toBeVisible(wait));
    await detail('fresh-link-button', () => saleA.getByRole('button', { name: 'Gửi link đặt lịch', exact: true }).click());
    const dialog = saleA.getByRole('dialog', { name: 'Gửi link đặt lịch?', exact: true });
    await detail('fresh-link-branch-loaded', () => expect(dialog.getByText(/^Gửi cho khách link đặt lịch của cơ sở/)).toBeVisible(wait));
    const sent = saleA.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/booking-link') &&
      res.request().method() === 'POST', wait);
    await detail('fresh-link-confirm', () => dialog.getByRole('button', { name: 'Gửi link', exact: true }).click());
    const response = await detail('fresh-link-response', () => sent);
    await detail('fresh-link-status', () => expect([200, 201]).toContain(response.status()));
    const body = await detail('fresh-link-body', () => response.json());
    const url = body?.message?.linkUrl ?? /\/dat-lich\/[A-Za-z0-9_-]+/.exec(body?.message?.text ?? '')?.[0] ?? '';
    const path = /\/dat-lich\/[A-Za-z0-9_-]+/.exec(url)?.[0];
    await detail('fresh-link-url-present', () => expect(Boolean(path)).toBe(true));
    return detail('fresh-link-url', () => new URL(path, at('/')).href);
  }

  async function pickExact(url, detail) {
    await detail('exact-open-slots', () => openSlots(customer, url, h.serviceName, D));
    const performerLoaded = publicResponse(customer, '/slots', 'GET');
    await detail('exact-pick-performer', () => customer.getByRole('combobox', { name: /^Chuyên viên/ })
      .selectOption({ label: h.ktv.name }));
    const performerResponse = await detail('exact-performer-slots', () => performerLoaded);
    await detail('exact-performer-slots-status', () => expect(performerResponse.status()).toBe(200));
    await detail('exact-fill-time', () => field(customer, 'Giờ cụ thể').fill('10:05'));
    const held = publicResponse(customer, '/hold', 'POST');
    await detail('exact-submit-time', () => customer.getByRole('button', { name: 'Chọn giờ này', exact: true }).click());
    const response = await detail('exact-hold-response', () => held);
    return response.status();
  }

  async function openForm(detail) {
    await detail('open-calendar', () => manager.goto(at(`/lich-hen?date=${D}`)));
    await detail('open-create-dialog', () => manager.getByRole('button', { name: 'Tạo lịch hẹn', exact: true }).click());
    const dialog = manager.getByRole('dialog', { name: 'Tạo lịch hẹn', exact: true });
    await detail('pick-customer-search', () => dialog.getByRole('searchbox', { name: 'Tìm khách', exact: true }).fill(name));
    await detail('pick-customer-result', () => dialog.getByRole('button', { name: new RegExp('^' + name) }).click());
    await detail('pick-branch', () => dialog.getByRole('combobox', { name: /^Cơ sở/ }).selectOption({ index: 1 }));
    await detail('pick-service', () => dialog.getByRole('combobox', { name: /^Dịch vụ/ })
      .selectOption({ label: h.serviceName }));
    await detail('pick-performer', () => dialog.getByRole('combobox', { name: /^Người làm/ })
      .selectOption({ label: h.ktv.name }));
    await detail('pick-date', () => field(dialog, 'Ngày').fill(D));
    return dialog;
  }

  try {
    await step('s4-exact', async (detail) => {
      saleA = await detail('sale-context', () => personPage(browser, contexts));
      owner = await detail('owner-context', () => personPage(browser, contexts));
      manager = await detail('manager-context', () => personPage(browser, contexts));
      customer = await detail('customer-context', () => personPage(browser, contexts));
      await detail('sale-login', () => logIn(saleA, at, h.saleA));
      await detail('owner-login', () => logIn(owner, at, h.owner));
      await detail('manager-login', () => logIn(manager, at, h.manager));
      url1 = await detail('fresh-link-1', () => freshLink(detail));
      await detail('step-mode-slots', () => openSlots(customer, url1, h.serviceName, D));
      await detail('step-mode-slot-visible', () => expect(customer.getByRole('button', { name: '10:00', exact: true })).toBeVisible(wait));
      await detail('step-mode-no-exact-submit', () => expect(customer.getByRole('button', { name: 'Chọn giờ này', exact: true })).toHaveCount(0, wait));
      await detail('open-booking-settings', () => owner.goto(at('/cai-dat/dat-lich')));
      await detail('open-advanced-settings', () => owner.locator('summary')
        .filter({ hasText: 'Nâng cao: tin nhắn tự động' }).click());
      const exactSaved = publicResponse(owner, '/tenant/booking', 'PATCH');
      await detail('enable-exact-start', () => owner.getByRole('radio', { name: /^Giờ cụ thể/ }).click());
      await detail('exact-start-status', async () => expect((await exactSaved).status()).toBe(200));
      await detail('exact-start-checked', () => expect(owner.getByRole('radio', { name: /^Giờ cụ thể/ })).toBeChecked(wait));
      await detail('exact-booking-hold', async () => expect(await pickExact(url1, detail)).toBe(200));
      await detail('exact-booking-name', () => field(customer, 'Tên').fill('Khách E2E'));
      await detail('exact-booking-phone', () => field(customer, 'Số điện thoại').fill(phone));
      await detail('exact-booking-consent', () => customer.getByRole('checkbox', { name: /^Tôi đồng ý cung cấp thông tin để / }).check());
      const requested = publicResponse(customer, '/requests', 'POST');
      await detail('exact-booking-submit', () => customer.getByRole('button', { name: 'Xác nhận đặt lịch', exact: true }).click());
      await detail('exact-booking-status', async () => expect((await requested).status()).toBe(201));
      await detail('exact-booking-receipt', () => expect(customer.getByText('Chờ nhân viên xác nhận', { exact: true })).toBeVisible(wait));
      url2 = await detail('fresh-link-2', () => freshLink(detail));
    });

    await step('s4-overlap', async (detail) => {
      const raw = randomBytes(3).toString('hex');
      name = 'E-two-E S-four overlap ' + raw.replace(/[0-9]/g, (d) => String.fromCharCode(103 + Number(d)));
      const token = await detail('owner-token', () => loginToken(h, h.owner));
      const conversations = await detail('list-conversations', () => api(h.host, 'GET', '/conversations', undefined, token));
      await detail('list-conversations-status', () => expect(conversations.status).toBe(200));
      const item = conversations.body?.items?.find((entry) => entry.id === conversationId);
      await detail('conversation-customer', () => expect(UUID.test(item?.customerId)).toBe(true));
      const current = await detail('get-customer', () => api(h.host, 'GET', `/customers/${item.customerId}`, undefined, token));
      await detail('get-customer-status', () => expect(current.status).toBe(200));
      const renamed = await detail('rename-customer', () => api(h.host, 'PATCH', `/customers/${item.customerId}`, { version: current.body?.version, fullName: name }, token));
      await detail('rename-customer-status', () => expect(renamed.status).toBe(200));

      const blockedForm = await detail('open-form-block', () => openForm(detail));
      await detail('blocked-slot-disabled', () => expect(blockedForm.getByRole('button', {
        name: '10:00, đã kín', exact: true,
      })).toBeDisabled(wait));

      const policySaved = publicResponse(owner, '/tenant/booking', 'PATCH');
      const overlapToggle = owner.getByRole('checkbox', { name: 'Cho phép nhân viên đặt trùng lịch', exact: true });
      await detail('enable-overlap-policy', () => overlapToggle.click());
      const askPolicy = owner.getByRole('dialog', { name: 'Bật đặt trùng lịch?', exact: true });
      await detail('confirm-overlap-policy', () => askPolicy.getByRole('button', { name: 'Bật', exact: true }).click());
      await detail('overlap-policy-status', async () => expect((await policySaved).status()).toBe(200));
      await detail('overlap-policy-checked', () => expect(overlapToggle).toBeChecked(wait));

      const form = await detail('open-form-overlap', () => openForm(detail));
      await detail('exact-off-grid-time', () => field(form, 'Giờ cụ thể').fill('10:05'));
      const createdOffGrid = publicResponse(manager, '/api/appointments', 'POST');
      await detail('save-off-grid', () => form.getByRole('button', { name: 'Lưu lịch hẹn', exact: true }).click());
      await detail('off-grid-conflict-status', async () => expect((await createdOffGrid).status()).toBe(409));
      await detail('off-grid-conflict-message', () => expect(form.getByText(
        'Giờ này vừa có người đặt, chọn giờ khác', { exact: true,
      })).toBeVisible(wait));

      await detail('choose-busy-slot', () => form.getByRole('button', {
        name: '10:00, đã kín, có thể đặt trùng', exact: true,
      }).click());
      await detail('save-overlap', () => form.getByRole('button', { name: 'Lưu lịch hẹn', exact: true }).click());
      const ask = manager.getByRole('dialog', { name: 'Đặt trùng lịch?', exact: true });
      await detail('ask-overlap-reason', () => expect(ask.getByRole('button', { name: 'Vẫn đặt', exact: true })).toBeDisabled(wait));
      await detail('overlap-reason', () => ask.getByRole('combobox', { name: /^Lý do đặt trùng/ }).selectOption('customer_request'));
      const created = publicResponse(manager, '/api/appointments', 'POST');
      await detail('confirm-overlap', () => ask.getByRole('button', { name: 'Vẫn đặt', exact: true }).click());
      const createdResponse = await detail('overlap-create-response', () => created);
      await detail('overlap-create-status', () => expect(createdResponse.status()).toBe(200));
      id = await detail('overlap-appointment-id', async () => (await createdResponse.json())?.id);
      await detail('overlap-appointment-id-valid', () => expect(UUID.test(id)).toBe(true));
      await detail('overlap-form-closed', () => expect(form).toBeHidden(wait));

      await detail('open-overlap-calendar', () => manager.goto(at(`/lich-hen?date=${D}`)));
      const row = manager.getByRole('tabpanel').getByRole('link').and(manager.locator(`[href*="id=${id}"]`));
      await detail('overlap-row-badge', () => expect(row.getByText('Đặt trùng', { exact: true })).toBeVisible(wait));

      await detail('public-exact-hold-blocked', async () => expect(await pickExact(url2, detail)).toBe(409));
      await detail('public-slot-taken-toast', () => expect(customer.getByText(
        'Giờ này vừa có người đặt, chọn giờ khác.', { exact: true,
      }).first()).toBeVisible(wait));
      await detail('public-busy-slot-hidden', () => expect(customer.getByRole('button', { name: '10:00', exact: true })).toHaveCount(0, wait));
    });
    console.log('e2e-zalo: PASSED');
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) await cleanup(h);
  }
});

/** HTTP through Caddy; APIRequestContext does not share Chromium's tenant host resolver. */
async function api(host, method, path, body, token) {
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
  for (const person of [h.saleA, h.manager, h.ktv, h.otherKtv]) {
    try {
      const token = await loginToken(h, person);
      for (const device of await devices(h, token)) {
        const res = await api(h.host, 'DELETE', `/push/subscriptions/${device.id}`, undefined, token);
        if (res.status < 200 || res.status >= 300) throw new Error('remove');
      }
    } catch { console.log('e2e-zalo: S4 cleanup failed (remove device)'); }
  }
  try {
    const token = await loginToken(h, h.owner);
    const res = await api(h.host, 'DELETE', `/channel-accounts/${h.accountId}`, undefined, token);
    if (res.status < 200 || res.status >= 300) throw new Error('remove');
  } catch { console.log('e2e-zalo: S4 cleanup failed (remove account)'); }
  try {
    rmSync(join(CONTROL_DIR, 'allow', h.tenantId), { force: true });
  } catch { console.log('e2e-zalo: S4 cleanup failed (allowlist)'); }
}
