// DEV/TEST ONLY (S5-13d): real UI on the work-schedule day grid, real HTTP API, no Zalo account.
// The driver (SMOKE_MODE=e2e-setup-s5) owns the fixtures; finally removes the tenant's allowlist file.
// Never print credentials, staff or customer names, or raw Playwright errors.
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
const isAppt = (a) => UUID.test(a?.id) && typeof a.customerName === 'string' && a.customerName.length > 0;
function takeHandoff() {
  const file = process.env.E2E_S5_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error('E2E_S5_HANDOFF must be under the e2e handoff directory');
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    const ids = ['ktvA', 'ktvB', 'ktvC', 'viewer'].map((key) => h?.[key]?.userId?.toLowerCase());
    if (!(UUID.test(h?.tenantId) && typeof h.host === 'string' && /^[a-z0-9.-]+$/.test(h.host) &&
      h.host.endsWith(`.${ROOT_DOMAIN}`) && h.owner?.login && h.owner?.password &&
      typeof h.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(h.date) &&
      ['ktvA', 'ktvB', 'ktvC', 'viewer'].every((key) => isPerson(h[key])) &&
      new Set(ids).size === 4 &&
      ['move', 'refuse', 'conflict', 'own'].every((key) => isAppt(h.appts?.[key]))))
      throw new Error('invalid');
    return h;
  } catch {
    throw new Error('e2e-zalo: the S5 handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
  }
}
// Failure diagnosis (codes and counts only, never names): set per step, printed once on failure.
let diagnose = null;
const step = async (name, fn) => {
  try {
    await test.step(name, fn, { timeout: STEP_MS });
  } catch {
    if (diagnose) {
      const line = await Promise.race([
        diagnose().catch(() => 'unavailable'),
        new Promise((done) => setTimeout(() => done('timeout'), 5_000)),
      ]);
      console.log(`e2e-zalo: detail ${name} ${line}`);
    }
    console.log(`e2e-zalo: FAILED at ${name}`);
    throw new Error(`e2e-zalo: step ${name} failed`);
  }
  console.log(`e2e-zalo: ok ${name}`);
};
async function personPage(browser, contexts) {
  // The day grid is hidden under 1024 px.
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

/**
 * HTML5 drag with real intermediate mouse moves: a single jump (locator.dragTo) can start the
 * native drag without a dragover on the cell, so the drop is never accepted.
 */
async function dragCard(page, source, target) {
  await source.scrollIntoViewIfNeeded();
  await target.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error('drag: element not on screen');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 8, from.y + from.height / 2 + 8, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.move(to.x + to.width / 2 + 1, to.y + to.height / 2 + 1, { steps: 2 });
  await page.mouse.up();
}

test('S5 schedule: drag, refuse, conflict and scoped views on the day grid', async ({ browser }) => {
  test.setTimeout(6 * STEP_MS + 60_000);
  const contexts = [];
  let h, token, patches = 0;
  const at = (path) => `http://${h.host}${path}`;
  const grid = (page) => page.locator('table');
  const cell = (page, person, min) => grid(page).locator(`td[data-user-id="${person.userId}"][data-row-min="${min}"]`);
  // By id: without customer.view (the own and view-only roles) the API shows the customer as "Khách".
  const card = (page, appt) => grid(page).locator(`a[data-appointment-id="${appt.id}"]`);
  const header = (page, person) => page.getByRole('columnheader', { name: person.name });
  const status = (page, text) => page.getByRole('status').filter({ hasText: text });
  const listDay = async () => {
    const res = await api(h.host, 'GET',
      `/appointments?from=${h.date}T00:00:00%2B07:00&to=${h.date}T23:59:59%2B07:00`, undefined, token);
    if (res.status !== 200 || !Array.isArray(res.body?.items)) throw new Error('list');
    return (appt) => res.body.items.find((item) => item.id === appt.id);
  };
  const noControls = async (page, appt) => {
    await expect(card(page, appt)).toBeVisible(wait);
    await expect(card(page, appt)).not.toHaveAttribute('draggable', /.*/);
    await expect(page.getByRole('button', { name: /^Dời lịch hẹn/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Dời tới…' })).toHaveCount(0);
  };
  const patchResults = [];
  const watch = (page) => {
    page.on('request', (req) => {
      const { pathname } = new URL(req.url());
      if (req.method() === 'PATCH' && /^\/api\/appointments\/[^/]+$/.test(pathname)) patches += 1;
    });
    page.on('response', async (res) => {
      const req = res.request();
      if (req.method() !== 'PATCH' || !/^\/api\/appointments\/[^/]+$/.test(new URL(req.url()).pathname)) return;
      let code;
      try { code = String((await res.json())?.code ?? ''); } catch { code = ''; }
      patchResults.push(`${res.status()}${/^[A-Z_]{1,40}$/.test(code) ? `:${code}` : ''}`);
    });
  };
  // Which schedule status message is on screen, as a key (the texts carry staff names).
  const STATUS_KEYS = [
    [/^Đã dời lịch hẹn tới/, 'moved'], [/không có ca vào giờ đó$/, 'off_shift'],
    [/nghỉ phép vào giờ đó$/, 'time_off'], [/đã có lịch vào giờ đó$/, 'overlap'],
    [/^Lịch hẹn vẫn ở chỗ cũ$/, 'noop'], [/^Khung giờ đã có lịch$/, 'slotTaken'],
    [/^Lịch đã đổi trạng thái$/, 'invalidState'], [/^Lịch vừa được người khác sửa/, 'conflict'],
    [/^Bạn không có quyền dời/, 'forbidden'], [/^Lịch hẹn không còn/, 'gone'],
    [/^Không dời được lịch hẹn\. Thử lại sau\.$/, 'generic'],
  ];
  const statusKeys = async (page) => {
    const texts = await page.getByRole('status').allInnerTexts();
    return texts.map((text) => text.trim()).filter(Boolean)
      .map((text) => STATUS_KEYS.find(([re]) => re.test(text))?.[1] ?? 'other').join(',') || 'none';
  };
  const dndCounts = async (page) => page.evaluate(() => {
    const c = globalThis.__e2eDnd ?? {};
    return ['dragstart', 'dragover', 'drop', 'dragend'].map((k) => `${k}=${c[k] ?? 0}`).join(' ');
  });
  const countDnd = (page) => page.evaluate(() => {
    globalThis.__e2eDnd = {};
    for (const type of ['dragstart', 'dragover', 'drop', 'dragend'])
      globalThis.document.addEventListener(type, () => {
        globalThis.__e2eDnd[type] = (globalThis.__e2eDnd[type] ?? 0) + 1;
      }, true);
  });
  try {
    let ownerPage;
    await step('s5-login', async () => {
      h = takeHandoff();
      token = await loginToken(h, h.owner);
      ownerPage = await personPage(browser, contexts);
      watch(ownerPage);
      await logIn(ownerPage, at, h.owner);
      await ownerPage.goto(at(`/lich-lam-viec?tab=ngay&date=${h.date}`));
      for (const key of ['ktvA', 'ktvB', 'ktvC']) await expect(header(ownerPage, h[key])).toBeVisible(wait);
      await expect(card(ownerPage, h.appts.move)).toHaveAttribute('draggable', 'true', wait);
    });

    diagnose = async () => `patches=${patchResults.join('|') || 'none'} status=${await statusKeys(ownerPage)} ${await dndCounts(ownerPage)}`;
    await step('s5-move', async () => {
      const before = patches;
      await countDnd(ownerPage);
      await dragCard(ownerPage, card(ownerPage, h.appts.move), cell(ownerPage, h.ktvB, 600));
      await expect(status(ownerPage, `Đã dời lịch hẹn tới 10:00, ${h.ktvB.name}`)).toBeVisible(wait);
      await expect(cell(ownerPage, h.ktvB, 600).locator('a[data-appointment-id]')
        .filter({ hasText: h.appts.move.customerName })).toHaveCount(1, wait);
      expect(patches - before).toBe(1);
      const row = (await listDay())(h.appts.move);
      expect(row?.performerUserId).toBe(h.ktvB.userId);
      expect(new Date(row?.startsAt).toISOString()).toBe(`${h.date}T03:00:00.000Z`);
    });

    await step('s5-refuse', async () => {
      const before = patches;
      await dragCard(ownerPage, card(ownerPage, h.appts.refuse), cell(ownerPage, h.ktvB, 840));
      await expect(status(ownerPage, `Không dời được lịch hẹn: ${h.ktvB.name} không có ca vào giờ đó`)).toBeVisible(wait);
      await expect(cell(ownerPage, h.ktvB, 840)).toContainText('Ngoài ca');
      await expect(ownerPage.locator(`td[data-user-id="${h.ktvA.userId}"]`)
        .locator('a[data-appointment-id]').filter({ hasText: h.appts.refuse.customerName })).toHaveCount(1, wait);
      expect(patches).toBe(before);
      expect((await listDay())(h.appts.refuse)?.performerUserId).toBe(h.ktvA.userId);
    });

    await step('s5-conflict', async () => {
      const read = await listDay();
      const stale = read(h.appts.conflict);
      expect(typeof stale?.version).toBe('number');
      let bumped = false;
      await ownerPage.route(`**/api/appointments/${h.appts.conflict.id}`, async (route) => {
        if (route.request().method() === 'PATCH' && !bumped) {
          bumped = true;
          const res = await api(h.host, 'PATCH', `/appointments/${h.appts.conflict.id}`,
            { version: stale.version, internalNote: 'e2e' }, token);
          if (res.status !== 200) throw new Error('bump');
        }
        await route.continue();
      });
      try {
        // Same row (15:00), other column: a far vertical drag can scroll the source card off screen.
        await dragCard(ownerPage, card(ownerPage, h.appts.conflict), cell(ownerPage, h.ktvC, 900));
        await expect(status(ownerPage, 'Lịch vừa được người khác sửa, đã tải lại')).toBeVisible(wait);
      } finally {
        await ownerPage.unroute(`**/api/appointments/${h.appts.conflict.id}`).catch(() => undefined);
      }
      expect(bumped).toBe(true);
      await expect(ownerPage.locator(`td[data-user-id="${h.ktvA.userId}"]`)
        .locator('a[data-appointment-id]').filter({ hasText: h.appts.conflict.customerName })).toHaveCount(1, wait);
      const row = (await listDay())(h.appts.conflict);
      expect(row?.performerUserId).toBe(h.ktvA.userId);
      expect(row?.version).toBeGreaterThan(stale.version);
    });

    await step('s5-own', async () => {
      const page = await personPage(browser, contexts);
      const own = { count: 0 };
      page.on('request', (req) => {
        if (req.method() === 'PATCH' && new URL(req.url()).pathname.startsWith('/api/appointments/')) own.count += 1;
      });
      await logIn(page, at, h.ktvC);
      await page.goto(at(`/lich-lam-viec?tab=ngay&date=${h.date}`));
      await expect(header(page, h.ktvC)).toBeVisible(wait);
      await expect(header(page, h.ktvA)).toHaveCount(0);
      await expect(header(page, h.ktvB)).toHaveCount(0);
      await noControls(page, h.appts.own);
      expect(own.count).toBe(0);
    });

    await step('s5-noapprove', async () => {
      const page = await personPage(browser, contexts);
      await logIn(page, at, h.viewer);
      await page.goto(at(`/lich-lam-viec?tab=ngay&date=${h.date}`));
      for (const key of ['ktvA', 'ktvB', 'ktvC']) await expect(header(page, h[key])).toBeVisible(wait);
      await noControls(page, h.appts.refuse);
    });
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) await cleanup(h);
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
async function loginToken(h, person) {
  const res = await api(h.host, 'POST', '/auth/login', { identifier: person.login, password: person.password });
  if (res.status !== 200 || typeof res.body?.accessToken !== 'string') throw new Error('login');
  return res.body.accessToken;
}
async function cleanup(h) {
  try {
    rmSync(join(CONTROL_DIR, 'allow', h.tenantId), { force: true });
  } catch { console.log('e2e-zalo: S5 cleanup failed (allowlist)'); }
}
