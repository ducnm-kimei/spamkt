// DEV/TEST ONLY (S6-15g): real UI and HTTP API, file-driven fake Zalo SDK only.
// One serial flow on SMOKE_MODE=e2e-setup-s6; manager creates, owner approves, Sale A receives.
// Never print credentials, names, message content or raw Playwright errors (including causes).
// Handwritten expectations:
// | Step | Expected | Failure exit |
// | s6-login | Manager and owner leave /dang-nhap | 61 |
// | s6-segment | Segment saved; preview = 1 | 62 |
// | s6-campaign | Chờ duyệt; manager has no Duyệt button | 63 |
// | s6-approve | Owner approves; Đã lên lịch or Đang gửi | 64 |
// | s6-send inside window | Đã gửi; message labelled Campaign | 65 |
// | s6-send outside window (including margins) | Đã lên lịch; loaded empty recipients; zero campaign messages | 65 |
// | s6-reply | Reply appears in Sale A's inbox | 66 |
// | s6-stop | Internal opt-out line appears | 67 |
// | s6-label | Không nhận campaign; no new campaign message after stop | 68 |
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  const file = process.env.E2E_S6_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error('E2E_S6_HANDOFF must be under the e2e handoff directory');
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    if (!(['tenantId', 'accountId', 'conversationId', 'customerId'].every((key) => UUID.test(h?.[key])) &&
      typeof h.host === 'string' && /^[a-z0-9.-]+$/.test(h.host) && h.host.endsWith(`.${ROOT_DOMAIN}`) &&
      typeof h.customerUid === 'string' && /^\d{1,30}$/.test(h.customerUid) &&
      typeof h.owner?.login === 'string' && h.owner.login.length > 0 &&
      typeof h.owner.password === 'string' && h.owner.password.length > 0 &&
      isPerson(h.manager) && isPerson(h.saleA) &&
      h.manager.userId.toLowerCase() !== h.saleA.userId.toLowerCase() &&
      new Set([h.owner.login.toLowerCase(), h.manager.login.toLowerCase(), h.saleA.login.toLowerCase()]).size === 3))
      throw new Error('invalid');
    return h;
  } catch {
    throw new Error('e2e-zalo: the S6 handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
  }
}
const step = async (name, fn, timeout = STEP_MS) => {
  try {
    await test.step(name, fn, { timeout });
  } catch {
    console.log(`e2e-zalo: FAILED at ${name}`);
    throw new Error(`e2e-zalo: step ${name} failed`);
  }
  console.log(`e2e-zalo: ok ${name}`);
};
async function personPage(browser, contexts) {
  const context = await browser.newContext({
    locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1280, height: 900 },
  });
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
const vnClock = (now) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(now));
const inSendWindow = (now) => {
  const hm = vnClock(now);
  return hm >= '08:05' && hm < '19:40';
};
/** The real UI offers half-hour slots, not a send-now button. Choose its first future slot. */
function earliestStart(options, now, minimumLeadMs = 30_000) {
  const local = new Date(now + 7 * 60 * 60 * 1000);
  const date = local.toISOString().slice(0, 10);
  const threshold = now + minimumLeadMs;
  for (const time of options) {
    const ms = Date.parse(`${date}T${time}:00+07:00`);
    if (ms >= threshold) return { date, time, ms };
  }
  const tomorrow = new Date(local.getTime() + 86_400_000).toISOString().slice(0, 10);
  const time = options[0];
  if (!time) throw new Error('no send time available');
  return { date: tomorrow, time, ms: Date.parse(`${tomorrow}T${time}:00+07:00`) };
}
/** The UI offers half-hour slots. Only timing changes; the server still validates startsAt. */
async function rewriteStartsAt(page, startsAt) {
  let rewritten = 0;
  await page.route(/\/api\/campaigns(?:\/[0-9a-f-]+)?(?:\?.*)?$/i, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const write = (request.method() === 'POST' && path === '/api/campaigns') ||
      (request.method() === 'PATCH' && /^\/api\/campaigns\/[0-9a-f-]+$/i.test(path));
    if (!write) return route.continue();
    const body = request.postDataJSON();
    if (typeof body?.startsAt !== 'string') return route.continue();
    await route.continue({ postData: JSON.stringify({ ...body, startsAt }) });
    rewritten += 1;
  });
  return () => rewritten;
}
/** The wizard ignores rapid forward clicks; retry the action until the next heading appears. */
async function nextStep(page, heading) {
  const target = page.getByRole('heading', { name: heading, exact: true, level: 2 });
  await expect.poll(async () => {
    if (await target.isVisible()) return true;
    await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
    return target.isVisible();
  }, { ...wait, intervals: [550] }).toBe(true);
}
const messageLog = (page) => page.getByRole('log', { name: 'Tin nhắn', exact: true });
const campaignMessages = (page) => messageLog(page).locator('[data-slot="message"]')
  .filter({ has: page.getByText('Campaign', { exact: true }) });
/** Two separate hydrated reads: a slow fetch cannot make the negative assertion pass early. */
async function checkNoNewCampaign(page, anchor, expected) {
  const counts = [];
  await expect.poll(async () => {
    await page.reload();
    await expect(messageLog(page).getByText(anchor, { exact: true })).toBeVisible(wait);
    counts.push(await campaignMessages(page).count());
    return counts.length;
  }, { ...wait, intervals: [1_000] }).toBe(2);
  expect(counts).toEqual([expected, expected]);
}
function inbound(h, text, files) {
  const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
  const file = join(CONTROL_DIR, h.accountId, `inbound-${msgId}.json`);
  files.push(`${file}.tmp`, file);
  writeFileSync(`${file}.tmp`, JSON.stringify({ msgId, uid: h.customerUid, text }));
  renameSync(`${file}.tmp`, file);
}

test('S6 campaign flow: segment, submit, approve, send, assigned reply and opt-out', async ({ browser }) => {
  test.setTimeout(8 * STEP_MS + 120_000);
  const contexts = [], files = [];
  const suffix = randomBytes(3).toString('hex');
  const segmentName = `E2E S6 ${suffix}`;
  const campaignName = `E2E S6 campaign ${suffix}`;
  const reply = `Cảm ơn spa ${suffix}`;
  let h, manager, owner, saleA, branchId, campaignId, startsAtMs, inside, sentCount;
  const at = (path) => `http://${h.host}${path}`;
  try {
    await step('s6-login', async () => {
      h = takeHandoff();
      manager = await personPage(browser, contexts);
      owner = await personPage(browser, contexts);
      await logIn(manager, at, h.manager);
      await logIn(owner, at, h.owner);
    });

    await step('s6-segment', async () => {
      await manager.goto(at('/campaign/segment'));
      await manager.getByRole('link', { name: '+ Segment mới', exact: true }).click();
      await manager.getByLabel('Tên segment', { exact: true }).fill(segmentName);
      branchId = await manager.getByLabel('Phạm vi', { exact: true }).inputValue();
      expect(UUID.test(branchId)).toBe(true);
      // Include/exclude lists are exercised for the preview only; both are cleared before saving,
      // so the saved segment keeps the empty filter (all CRM customers in this manager's scope).
      const preview = manager.getByRole('region', { name: 'Số khách xem trước', exact: true });
      await preview.getByLabel('Tài khoản Zalo gửi', { exact: true }).selectOption(h.accountId);
      await preview.getByRole('button', { name: 'Xem số khách', exact: true }).click();
      await expect(preview.getByText('1 khách phù hợp sau loại trừ an toàn', { exact: true })).toBeVisible(wait);
      // Customer search treats any digit as a phone query, so the whole pick name is digits-free.
      const pickSuffix = suffix.replace(/[0-9]/g, (d) => String.fromCharCode(103 + Number(d)));
      const pickName = 'E-two-E S-six pick ' + pickSuffix;
      const login = await api(h.host, 'POST', '/auth/login', {
        identifier: h.owner.login, password: h.owner.password,
      });
      expect(login.status).toBe(200);
      expect(typeof login.body?.accessToken).toBe('string');
      const token = login.body.accessToken;
      const current = await api(h.host, 'GET', `/customers/${h.customerId}`, undefined, token);
      expect(current.status).toBe(200);
      const renamed = await api(h.host, 'PATCH', `/customers/${h.customerId}`, {
        version: current.body?.version, fullName: pickName,
      }, token);
      expect(renamed.status).toBe(200);
      const inc = manager.getByRole('group', { name: 'Khách chỉ định', exact: true });
      const exc = manager.getByRole('group', { name: 'Loại trừ', exact: true });
      const pick = async (box, title) => {
        await box.getByRole('searchbox', { name: `Tìm khách cho ${title} (tên hoặc SĐT)`, exact: true }).fill(pickName);
        await box.getByRole('button', { name: new RegExp('^' + pickName) }).click();
      };
      const runPreview = async () => {
        const response = manager.waitForResponse((res) =>
          new URL(res.url()).pathname.endsWith('/segments/preview') && res.request().method() === 'POST', wait);
        await preview.getByRole('button', { name: 'Xem số khách', exact: true }).click();
        expect((await response).status()).toBe(200);
      };
      const after = (count) => preview.getByText(`${count} khách phù hợp sau loại trừ an toàn`, { exact: true });
      const remove = (box) => box.getByRole('button', { name: `Bỏ ${pickName}`, exact: true });

      await pick(exc, 'Loại trừ');
      await runPreview();
      await expect(after(0)).toBeVisible(wait);
      await expect(preview.getByText('−1 khách loại trừ', { exact: true })).toBeVisible(wait);

      await remove(exc).click();
      await runPreview();
      await expect(after(1)).toBeVisible(wait);
      await expect(preview.getByText('−1 khách loại trừ', { exact: true })).toHaveCount(0, wait);

      await pick(inc, 'Khách chỉ định');
      await runPreview();
      await expect(after(1)).toBeVisible(wait);
      await expect(preview.getByText('+1 khách chỉ định thêm', { exact: true })).toBeVisible(wait);

      await pick(exc, 'Loại trừ');
      await runPreview();
      await expect(after(0)).toBeVisible(wait);
      await expect(exc.getByText(`Đã chuyển ${pickName} sang Loại trừ.`, { exact: true })).toBeVisible(wait);
      await expect(remove(inc)).toHaveCount(0, wait);

      await remove(exc).click();
      await pick(inc, 'Khách chỉ định');
      await runPreview();
      await expect(after(1)).toBeVisible(wait);
      await expect(remove(exc)).toHaveCount(0, wait);

      await remove(inc).click();
      await expect(remove(inc)).toHaveCount(0, wait);

      await manager.getByRole('button', { name: 'Lưu', exact: true }).click();
      await expect(manager).toHaveURL(at('/campaign/segment'), wait);
      await expect(manager.getByRole('heading', { name: segmentName, exact: true })).toBeVisible(wait);
    });

    await step('s6-campaign', async () => {
      const now = Date.now();
      inside = inSendWindow(now); // Decide once for this campaign, including the conservative margins.
      sentCount = inside ? 1 : 0;
      const leadMs = inside
        ? Math.min(2 * STEP_MS + 30_000, 15 * 60_000)
        : Math.max(20 * 60_000, 8 * STEP_MS + 5 * 60_000);
      const fixedStartsAt = inside ? new Date(now + leadMs).toISOString() : null;
      const rewrites = inside ? await rewriteStartsAt(manager, fixedStartsAt) : null;
      await manager.goto(at('/campaign/moi'));
      // S17: the page opens on the template picker; the full wizard is behind "Tự tạo từ đầu".
      await manager.getByRole('button', { name: 'Tự tạo từ đầu', exact: true }).click();
      await manager.getByLabel('Tên campaign', { exact: true }).fill(campaignName);
      await manager.getByRole('radio', { name: 'Gửi một lần', exact: true }).check();
      await manager.getByLabel('Cơ sở', { exact: true }).selectOption(branchId);
      await manager.getByLabel('Tài khoản Zalo gửi', { exact: true }).selectOption(h.accountId);
      await nextStep(manager, 'Đối tượng');
      await manager.getByLabel('Nhóm khách', { exact: true }).selectOption({ label: segmentName });
      await expect(manager.getByText('1 khách phù hợp sau loại trừ an toàn', { exact: true })).toBeVisible(wait);
      await nextStep(manager, 'Nội dung');
      await manager.getByLabel('Nội dung tin nhắn', { exact: true })
        .fill(`Chào {ten_khach}, ưu đãi tháng này ${suffix}`);
      await nextStep(manager, 'Lịch gửi');
      const times = manager.getByLabel('Giờ bắt đầu (giờ Việt Nam)', { exact: true });
      const options = await times.getByRole('option').evaluateAll((items) =>
        items.map((item) => item.value).filter((value) => /^\d{2}:\d{2}$/.test(value)));
      const start = earliestStart(options, Date.now(), leadMs);
      startsAtMs = inside ? Date.parse(fixedStartsAt) : start.ms;
      await manager.getByLabel('Ngày bắt đầu', { exact: true }).fill(start.date);
      await times.selectOption(start.time);
      await nextStep(manager, 'Xác nhận');
      await expect.poll(async () => {
        if (!new URL(manager.url()).pathname.endsWith('/moi')) return true;
        const submit = manager.getByRole('button', { name: 'Gửi duyệt', exact: true });
        if (await submit.isEnabled()) await submit.click();
        return !new URL(manager.url()).pathname.endsWith('/moi');
      }, { ...wait, intervals: [550] }).toBe(true);
      campaignId = new URL(manager.url()).pathname.split('/').pop();
      expect(UUID.test(campaignId)).toBe(true);
      if (inside) expect(rewrites()).toBeGreaterThan(0);
      await expect(manager.getByRole('heading', { name: campaignName, exact: true })).toBeVisible(wait);
      await expect(manager.getByText('Chờ duyệt', { exact: true }).first()).toBeVisible(wait);
      await expect(manager.getByRole('button', { name: 'Duyệt', exact: true })).toHaveCount(0, wait);
    });

    await step('s6-approve', async () => {
      await owner.goto(at(`/campaign/${campaignId}`));
      await owner.getByRole('button', { name: 'Duyệt', exact: true }).click();
      const dialog = owner.getByRole('dialog', { name: 'Duyệt campaign?', exact: true });
      await dialog.getByRole('button', { name: 'Duyệt', exact: true }).click();
      await expect(dialog).toBeHidden(wait);
      await expect(owner.getByText(/^(Đã lên lịch|Đang gửi)$/).first()).toBeVisible(wait);
    });

    // The inside start uses the campaign's bounded lead; outside never waits for its slot.
    const sendBudget = inside ? Math.max(0, startsAtMs - Date.now()) + STEP_MS : STEP_MS;
    test.setTimeout(8 * STEP_MS + sendBudget + 120_000);
    await step('s6-send', async () => {
      await owner.getByRole('tab', { name: 'Người nhận', exact: true }).click();
      await expect(owner.getByRole('tab', { name: 'Người nhận', exact: true }))
        .toHaveAttribute('aria-selected', 'true', wait);
      const table = owner.getByRole('table', { name: 'Người nhận campaign', exact: true });
      const empty = owner.getByRole('tabpanel').getByText('Không có người nhận phù hợp.', { exact: true });
      if (inside) {
        const row = table.getByRole('row')
          .filter({ has: owner.getByRole('link', { name: 'Mở hội thoại', exact: true }) });
        await expect.poll(async () => {
          await owner.reload();
          await expect(table.or(empty)).toBeVisible(wait);
          return row.getByText('Đã gửi', { exact: true }).isVisible();
        }, { timeout: sendBudget, intervals: [1_000] }).toBe(true);
        await expect(row.getByText('Đã gửi', { exact: true })).toBeVisible(wait);
        await expect(row).toHaveCount(1, wait);
        await row.getByRole('link', { name: 'Mở hội thoại', exact: true }).click();
      } else {
        await expect(owner.getByText('Đã lên lịch', { exact: true }).first()).toBeVisible(wait);
        // This state renders only after a successful, complete recipients fetch (not a skeleton).
        await expect(empty).toBeVisible(wait);
        await expect(table.getByRole('row')).toHaveCount(0, wait);
        await owner.goto(at(`/hop-chat/${h.conversationId}`));
      }
      await expect(owner).toHaveURL(at(`/hop-chat/${h.conversationId}`), wait);
      await expect(messageLog(owner).getByText(/^e2e S6 inbound /)).toBeVisible(wait);
      if (inside) {
        await expect(campaignMessages(owner).getByText('Campaign', { exact: true })).toBeVisible(wait);
        await expect(campaignMessages(owner)).toHaveCount(1, wait);
      } else {
        await expect(campaignMessages(owner)).toHaveCount(0, wait);
        await checkNoNewCampaign(owner, /^e2e S6 inbound /, 0);
        console.log('e2e-zalo: s6 outside the send window, send not asserted');
      }
    }, sendBudget + STEP_MS);

    await step('s6-reply', async () => {
      inbound(h, reply, files);
      saleA = await personPage(browser, contexts);
      await logIn(saleA, at, h.saleA);
      await saleA.goto(at('/hop-chat'));
      await saleA.getByRole('tab', { name: /^Của tôi/ }).click();
      const thread = saleA.getByRole('list', { name: 'Danh sách hội thoại', exact: true })
        .getByRole('link').filter({ hasText: reply });
      await expect(thread).toHaveCount(1, wait);
      await thread.click();
      await expect(saleA).toHaveURL(new RegExp(`/hop-chat/${h.conversationId}(?:\\?|$)`), wait);
      await expect(messageLog(saleA).getByText(reply, { exact: true })).toBeVisible(wait);
    });

    await step('s6-stop', async () => {
      await expect(campaignMessages(saleA)).toHaveCount(sentCount, wait);
      inbound(h, 'dừng', files);
      await expect(messageLog(saleA).getByText('dừng', { exact: true })).toBeVisible(wait);
      await expect(saleA.getByText('Khách đã yêu cầu dừng nhận tin campaign', { exact: true })).toBeVisible(wait);
    });

    await step('s6-label', async () => {
      const panel = saleA.getByRole('complementary', { name: 'Thông tin khách hàng', exact: true });
      await expect(panel.getByText('Không nhận campaign', { exact: true })).toBeVisible(wait);
      // An outside-window recipient need not be skipped until the feed runs; the customer label
      // and unchanged campaign-message count are required in both branches.
      await checkNoNewCampaign(saleA, 'dừng', sentCount);
      await expect(panel.getByText('Không nhận campaign', { exact: true })).toBeVisible(wait);
      await owner.goto(at(`/campaign/${campaignId}?tab=nguoi-nhan`));
      await expect(owner.getByRole('tab', { name: 'Người nhận', exact: true }))
        .toHaveAttribute('aria-selected', 'true', wait);
    });
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) await cleanup(h);
    for (const file of files) {
      try { rmSync(file, { force: true }); }
      catch { console.log('e2e-zalo: S6 cleanup failed (inbound file)'); }
    }
  }
});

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
async function cleanup(h) {
  try {
    const login = await api(h.host, 'POST', '/auth/login', { identifier: h.owner.login, password: h.owner.password });
    if (login.status !== 200 || typeof login.body?.accessToken !== 'string') throw new Error('login');
    const res = await api(h.host, 'DELETE', `/channel-accounts/${h.accountId}`, undefined, login.body.accessToken);
    if (res.status < 200 || res.status >= 300) throw new Error('remove');
  } catch { console.log('e2e-zalo: S6 cleanup failed (remove account)'); }
  try {
    rmSync(join(CONTROL_DIR, 'allow', h.tenantId), { force: true });
  } catch { console.log('e2e-zalo: S6 cleanup failed (allowlist)'); }
}
