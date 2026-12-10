// DEV/TEST ONLY: real UI, file-driven fake SDK. Failures print only the step marker.
// s7-login 71; campaign 72; approve 73; complete 74; send 75; assigned reply 76.
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
const test = base.extend({ launchOptions: [
  // eslint-disable-next-line no-empty-pattern
  async ({}, use) => {
    const caddy = await lookup('caddy', { family: 4 });
    await use({ args: [`--host-resolver-rules=MAP *.${ROOT_DOMAIN} ${caddy.address}`, '--no-proxy-server'] });
  }, { scope: 'worker' },
] });
test.use({ trace: 'off', video: 'off', screenshot: 'off' });
test.describe.configure({ mode: 'serial' });

const isPerson = (p) => typeof p?.login === 'string' && p.login.length > 0 &&
  typeof p.password === 'string' && p.password.length > 0 && UUID.test(p.userId) &&
  typeof p.name === 'string' && p.name.length > 0;
function takeHandoff() {
  const file = process.env.E2E_S7_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR) || !file.endsWith('-s7.json'))
    throw new Error('E2E_S7_HANDOFF must be under the e2e handoff directory');
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    if (!(['tenantId', 'accountId', 'branchId', 'conversationId', 'customerId', 'appointmentId'].every((key) => UUID.test(h?.[key])) &&
      typeof h.host === 'string' && /^[a-z0-9.-]+$/.test(h.host) && h.host.endsWith(`.${ROOT_DOMAIN}`) &&
      typeof h.customerUid === 'string' && /^\d{1,30}$/.test(h.customerUid) &&
      typeof h.owner?.login === 'string' && h.owner.login.length > 0 &&
      typeof h.owner.password === 'string' && h.owner.password.length > 0 &&
      isPerson(h.manager) && isPerson(h.saleA) && h.manager.userId.toLowerCase() !== h.saleA.userId.toLowerCase() &&
      new Set([h.owner.login.toLowerCase(), h.manager.login.toLowerCase(), h.saleA.login.toLowerCase()]).size === 3 &&
      typeof h.serviceName === 'string' && h.serviceName.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(h.date) &&
      h.importPath === file.replace(/\.json$/, '-import.xlsx') && h.exportPath === file.replace(/\.json$/, '-export.xlsx') &&
      Array.isArray(h.importedNames) && h.importedNames.length === 2 && new Set(h.importedNames).size === 2 &&
      h.importedNames.every((name) => typeof name === 'string' && /^S7SWEEP-IMP-[A-Z0-9]+-[AB]$/.test(name))))
      throw new Error('invalid');
    return h;
  } catch { throw new Error('e2e-zalo: the S7 handoff file is missing or invalid'); }
  // Both specs and the verifier share this handoff; smoke-zalo.sh removes it afterwards.
}
const step = async (name, fn, timeout = STEP_MS) => {
  try { await test.step(name, fn, { timeout }); }
  catch (error) {
    const message = String(error?.message ?? error);
    const category = /strict mode violation/i.test(message)
      ? 'strict-locator'
      : /timeout|timed out/i.test(message)
        ? 'timeout'
        : /ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(message)
          ? 'connection-refused'
          : 'assertion-or-action';
    console.log(`e2e-zalo: detail ${name} ${category}`);
    console.log(`e2e-zalo: FAILED at ${name}`);
    // eslint-disable-next-line preserve-caught-error -- attaching cause exposes private Playwright details.
    throw new Error(`e2e-zalo: step ${name} failed`);
  }
  console.log(`e2e-zalo: ok ${name}`);
};
async function personPage(browser, contexts) {
  const context = await browser.newContext({ locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1280, height: 900 } });
  contexts.push(context);
  await context.addInitScript("try { localStorage.setItem('spamkt.push.onboarding', 'later'); } catch (e) { void e; }");
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_MS); page.setDefaultNavigationTimeout(STEP_MS);
  return page;
}
async function logIn(page, at, person) {
  await page.goto(at('/dang-nhap'));
  await page.getByRole('textbox', { name: 'Số điện thoại hoặc email', exact: true }).fill(person.login);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page).not.toHaveURL(/dang-nhap/, wait);
}
const vnClock = (now) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(now));
const inSendWindow = (now) => { const hm = vnClock(now); return hm >= '08:00' && hm < '20:00'; };
async function nextStep(page, heading) {
  const target = page.getByRole('heading', { name: heading, exact: true, level: 2 });
  await expect.poll(async () => {
    if (await target.isVisible()) return true;
    await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
    return target.isVisible();
  }, { ...wait, intervals: [550] }).toBe(true);
}
function inbound(h, text, files) {
  const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
  const file = join(CONTROL_DIR, h.accountId, `inbound-${msgId}.json`);
  files.push(`${file}.tmp`, file);
  // The browser writes as root; the fake gateway reads the shared volume as node.
  writeFileSync(`${file}.tmp`, JSON.stringify({ msgId, uid: h.customerUid, text }), { mode: 0o644 });
  renameSync(`${file}.tmp`, file);
}

test('S7 event campaign: submit, approve, complete appointment, send and assigned reply', async ({ browser }) => {
  test.setTimeout(10 * STEP_MS + 120_000);
  const contexts = [], files = [];
  const suffix = randomBytes(5)
    .toString('hex')
    .toUpperCase()
    .replace(/[0-9]/g, (digit) => String.fromCharCode(65 + Number(digit)));
  const campaignName = `S7SWEEP-NAME-${suffix}`, template = `S7SWEEP-TPL-${suffix} {ten_khach}`;
  const reply = `S7SWEEP-REPLY-${suffix}`;
  let h, manager, owner, campaignId;
  const at = (path) => `http://${h.host}${path}`;
  try {
    await step('s7-login', async () => {
      h = takeHandoff();
      manager = await personPage(browser, contexts); owner = await personPage(browser, contexts);
      await logIn(manager, at, h.manager); await logIn(owner, at, h.owner);
    });
    await step('s7-campaign', async () => {
      await manager.goto(at('/campaign/moi'));
      // S17: the page opens on the template picker; the full wizard is behind "Tự tạo từ đầu".
      await manager.getByRole('button', { name: 'Tự tạo từ đầu', exact: true }).click();
      await manager.getByRole('textbox', { name: 'Tên campaign', exact: true }).fill(campaignName);
      await manager.getByRole('radio', { name: 'Theo sự kiện', exact: true }).check();
      await manager.getByRole('combobox', { name: 'Cơ sở', exact: true }).selectOption(h.branchId);
      await manager.getByRole('combobox', { name: 'Tài khoản Zalo gửi', exact: true }).selectOption(h.accountId);
      // The component's label is "Hoàn thành dịch vụ"; one hour is the minimum 60 minutes.
      await manager.getByRole('combobox', { name: 'Kích hoạt', exact: true }).selectOption({ label: 'Hoàn thành dịch vụ' });
      await manager.getByRole('checkbox', { name: 'Mọi dịch vụ', exact: true }).check();
      await manager.getByRole('spinbutton', { name: 'Độ trễ', exact: true }).fill('1');
      await manager.getByRole('combobox', { name: 'Độ trễ', exact: true }).selectOption({ label: 'giờ' });
      await nextStep(manager, 'Đối tượng');
      await nextStep(manager, 'Nội dung');
      await manager.getByRole('textbox', { name: 'Nội dung tin nhắn', exact: true }).fill(template);
      await nextStep(manager, 'Lịch gửi');
      const end = new Date(Date.now() + 7 * 3_600_000 + 7 * 86_400_000).toISOString().slice(0, 10);
      await manager.getByLabel('Ngày kết thúc', { exact: true }).fill(end);
      await nextStep(manager, 'Xác nhận');
      let submitState = 'unknown';
      try {
        await expect.poll(async () => {
          if (!new URL(manager.url()).pathname.endsWith('/moi')) return true;
          const submit = manager.getByRole('button', { name: 'Gửi duyệt', exact: true });
          const ready = await submit.evaluateAll((buttons) => buttons.length === 1 &&
            !buttons[0].disabled && buttons[0].getAttribute('aria-disabled') !== 'true');
          submitState = ready ? 'enabled' : 'disabled';
          if (!ready) return false;
          await submit.click({ timeout: 500 }).catch(() => undefined);
          return !new URL(manager.url()).pathname.endsWith('/moi');
        }, { ...wait, intervals: [550] }).toBe(true);
      } catch (error) {
        if (submitState === 'disabled') console.log('e2e-zalo: detail s7-campaign submit-disabled');
        throw error;
      }
      campaignId = new URL(manager.url()).pathname.split('/').pop();
      expect(UUID.test(campaignId)).toBe(true);
      await expect(manager.getByText('Chờ duyệt', { exact: true }).first()).toBeVisible(wait);
      await expect(manager.getByRole('button', { name: 'Duyệt', exact: true })).toHaveCount(0, wait);
    });
    await step('s7-approve', async () => {
      await owner.goto(at(`/campaign/${campaignId}`));
      await owner.getByRole('button', { name: 'Duyệt', exact: true }).click();
      const dialog = owner.getByRole('dialog', { name: 'Duyệt campaign?', exact: true });
      await dialog.getByRole('button', { name: 'Duyệt', exact: true }).click();
      await expect(dialog).toBeHidden(wait);
      await expect(owner.getByText('Đang gửi', { exact: true }).first()).toBeVisible(wait);
    });
    await step('s7-complete', async () => {
      await owner.goto(at(`/lich-hen?date=${h.date}&id=${h.appointmentId}`));
      const sheet = owner.getByRole('dialog', { name: h.serviceName, exact: true });
      await sheet.getByRole('button', { name: 'Hoàn thành', exact: true }).click();
      await expect(sheet.getByRole('button', { name: 'Hoàn thành', exact: true })).toHaveCount(0, wait);
      await expect(sheet.getByText('Hoàn thành', { exact: true })).toBeVisible(wait);
      const request = process.env.E2E_S7_HANDOFF.replace(/\.json$/, '-advance.req');
      const done = request.replace(/\.req$/, '.done');
      files.push(`${request}.tmp`, request, `${done}.tmp`, done);
      writeFileSync(`${request}.tmp`, JSON.stringify({ campaignId }), { mode: 0o600 });
      renameSync(`${request}.tmp`, request);
      await expect.poll(() => existsSync(done), { ...wait, intervals: [100] }).toBe(true);
      expect(JSON.parse(readFileSync(done, 'utf8')).campaignId === campaignId).toBe(true);
    });
    if (!inSendWindow(Date.now())) {
      console.log('e2e-zalo: s7 outside the send window, send not asserted');
      return;
    }
    await step('s7-send', async () => {
      await owner.goto(at(`/campaign/${campaignId}?tab=nguoi-nhan`));
      const login = await api(h.host, 'POST', '/auth/login', { identifier: h.owner.login, password: h.owner.password });
      if (login.status !== 200 || typeof login.body?.accessToken !== 'string') throw new Error('login');
      const token = login.body.accessToken;
      let recipientsStatus;
      await expect.poll(async () => {
        const recipients = await api(h.host, 'GET', `/campaigns/${campaignId}/recipients`, undefined, token);
        recipientsStatus = recipients.status;
        // Stop polling on HTTP errors so the status assertion fails immediately.
        return recipients.status !== 200 || recipients.body.items.some((item) => item.status === 'sent' && item.conversationId);
      }, { timeout: 2 * STEP_MS, intervals: [1_000] }).toBe(true);
      expect(recipientsStatus).toBe(200);
      await owner.reload();
      const table = owner.getByRole('table', { name: 'Người nhận campaign', exact: true });
      await expect(table).toBeVisible(wait);
      const row = table.getByRole('row')
        .filter({ has: owner.getByRole('link', { name: 'Mở hội thoại', exact: true }) });
      await expect(row.getByText('Đã gửi', { exact: true })).toBeVisible(wait);
      await row.getByRole('link', { name: 'Mở hội thoại', exact: true }).click();
      await expect(owner).toHaveURL(at(`/hop-chat/${h.conversationId}`), wait);
      const log = owner.getByRole('log', { name: 'Tin nhắn', exact: true });
      const campaignMessage = log.locator('[data-slot="message"]').filter({ hasText: `S7SWEEP-TPL-${suffix}` });
      await expect(campaignMessage.getByText('Campaign', { exact: true })).toBeVisible(wait);
      await expect(campaignMessage.getByText('Đã gửi', { exact: true })).toBeVisible(wait);
    }, 3 * STEP_MS);
    await step('s7-reply', async () => {
      inbound(h, reply, files);
      const sale = await personPage(browser, contexts); await logIn(sale, at, h.saleA);
      await sale.goto(at('/hop-chat'));
      await sale.getByRole('tab', { name: /^Của tôi/ }).click();
      const thread = sale.getByRole('list', { name: 'Danh sách hội thoại', exact: true }).getByRole('link').filter({ hasText: reply });
      await expect(thread).toHaveCount(1, wait); await thread.click();
      await expect(sale).toHaveURL(new RegExp(`/hop-chat/${h.conversationId}(?:\\?|$)`), wait);
      await expect(sale.getByRole('log', { name: 'Tin nhắn', exact: true }).getByText(reply, { exact: true })).toBeVisible(wait);
    });
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) await cleanup(h);
    for (const file of files) try { rmSync(file, { force: true }); } catch { console.log('e2e-zalo: S7 cleanup failed (control file)'); }
  }
});

async function api(host, method, path, body, token) {
  const caddy = await lookup('caddy', { family: 4 });
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { host, accept: 'application/json', origin: `http://${host}`, 'sec-fetch-site': 'same-origin' };
  if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = String(Buffer.byteLength(payload)); }
  if (token) headers.authorization = `Bearer ${token}`;
  return new Promise((done, fail) => {
    const req = httpRequest({ host: caddy.address, port: 80, path: `/api${path}`, method, headers, timeout: 15_000 }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => { let body; try { body = text ? JSON.parse(text) : null; } catch { body = null; } done({ status: res.statusCode ?? 0, body }); });
    });
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT'))); req.on('error', fail); req.end(payload);
  });
}
async function cleanup(h) {
  try {
    const login = await api(h.host, 'POST', '/auth/login', { identifier: h.owner.login, password: h.owner.password });
    if (login.status !== 200 || typeof login.body?.accessToken !== 'string') throw new Error('login');
    const removed = await api(h.host, 'DELETE', `/channel-accounts/${h.accountId}`, undefined, login.body.accessToken);
    if (removed.status < 200 || removed.status >= 300) throw new Error('remove');
  } catch { console.log('e2e-zalo: S7 cleanup failed (remove account)'); }
  try { rmSync(join(CONTROL_DIR, 'allow', h.tenantId), { force: true }); }
  catch { console.log('e2e-zalo: S7 cleanup failed (allowlist)'); }
}
