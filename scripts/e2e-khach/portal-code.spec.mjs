// DEV/TEST ONLY (S24-04d): browser flow of `make e2e-khach` for staff-issued portal codes. Runs in the
// Compose `e2e-zalo` image through Caddy, after the S24 API scenarios: the lookup quota of sender A1 is
// spent (no `start` yields a code), p3's conversation is assigned to Sale, p4's is not. Reads the S24
// handoff (never removes it: the runner's trap does). Prints only `e2e-khach: ok|FAILED at <step>`;
// codes, phones, uids and passwords stay in local variables.
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const HANDOFF_DIR = '/zalodata/scripted-zca/e2e/';
const SCRIPTED_DIR = '/zalodata/scripted-zca';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_MS = 120_000;
const ROOT_DOMAIN = process.env.TENANT_ROOT_DOMAIN?.trim() || 'spa.localhost';

const test = base.extend({
  launchOptions: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const caddy = await lookup('caddy', { family: 4 });
      await use({
        args: [`--host-resolver-rules=MAP *.${ROOT_DOMAIN} ${caddy.address}`, '--no-proxy-server'],
      });
    },
    { scope: 'worker' },
  ],
});
test.use({
  trace: 'off',
  video: 'off',
  screenshot: 'off',
  locale: 'vi-VN',
  actionTimeout: STEP_MS,
  navigationTimeout: STEP_MS,
});
test.describe.configure({ mode: 'serial' });

/** Reads the S24 handoff; the file is left in place for the runner's trap. */
function readHandoff() {
  const file = process.env.E2E_S24_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error(`E2E_S24_HANDOFF must be a file under ${HANDOFF_DIR}`);
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    const person = (p) => typeof p?.login === 'string' && typeof p?.password === 'string' && UUID.test(p?.userId ?? '');
    const customer = (c) =>
      typeof c?.phone === 'string' && typeof c?.uid === 'string' && UUID.test(c?.conversationId ?? '') && UUID.test(c?.customerId ?? '');
    const ok =
      typeof h?.host === 'string' &&
      h.host.endsWith(`.${ROOT_DOMAIN}`) &&
      UUID.test(h.accountA1 ?? '') &&
      typeof h.owner?.login === 'string' &&
      h.owner.login !== '' &&
      typeof h.owner?.password === 'string' &&
      h.owner.password !== '' &&
      [h.manager, h.sale].every(person) &&
      customer(h.p3) &&
      customer(h.p4);
    if (!ok) throw new Error('bad handoff');
    return h;
  } catch {
    throw new Error('e2e-khach: unreadable or invalid S24 handoff');
  }
}

const step = (name, fn) =>
  test.step(name, async () => {
    try {
      await fn();
    } catch {
      console.log(`e2e-khach: FAILED at ${name}`);
      throw new Error(`e2e-khach: step ${name} failed`);
    }
    console.log(`e2e-khach: ok ${name}`);
  });

/** HTTP through Caddy (APIRequestContext does not share Chromium's tenant host resolver). */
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
    const req = httpRequest(
      { host: caddy.address, port: 80, path: `/api${path}`, method, headers, timeout: 15_000 },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let parsed;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          done({ status: res.statusCode ?? 0, body: parsed, text });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', fail);
    req.end(payload);
  });
}

async function tokenOf(host, person) {
  const res = await api(host, 'POST', '/auth/login', { identifier: person.login, password: person.password });
  if (res.status !== 200 || typeof res.body?.accessToken !== 'string') throw new Error('login');
  return res.body.accessToken;
}

/** Same-origin fetch inside a customer page. */
const inPage = (page, method, path) =>
  page.evaluate(
    async (a) => {
      const res = await fetch(a.path, { method: a.method, credentials: 'same-origin', headers: { accept: 'application/json' } });
      return { status: res.status };
    },
    { method, path },
  );

/** Six-digit codes the fake Zalo sent to `uid` from sender A1 (oldest first). */
function codesOf(dir, uid) {
  const file = join(dir, 'portal-codes.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((m) => m.threadId === uid)
    .map((m) => [...String(m.text ?? '').normalize('NFC').matchAll(/\b(\d{6})\b/g)].at(-1)?.[1])
    .filter(Boolean);
}

async function staffPage(browser) {
  const context = await browser.newContext({ locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
  await context.addInitScript(
    "try { localStorage.setItem('spamkt.push.onboarding', 'later'); } catch (e) { void e; }",
  );
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_MS);
  page.setDefaultNavigationTimeout(STEP_MS);
  return { context, page };
}

async function logIn(page, at, person) {
  await page.goto(at('/dang-nhap'));
  await page.getByLabel('Số điện thoại hoặc email', { exact: true }).fill(person.login);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page).not.toHaveURL(/dang-nhap/, { timeout: STEP_MS });
}

const items = (res) => (Array.isArray(res.body) ? res.body : (res.body?.items ?? []));

test('staff-issued portal codes: help text, Sale sends blind, Manager reveals, audit', async ({ browser }) => {
  test.setTimeout(10 * STEP_MS);
  const h = readHandoff();
  const at = (path) => `http://${h.host}${path}`;
  const dir = `${SCRIPTED_DIR}/${h.accountA1}`;
  const contexts = [];
  let code3 = '';
  let code4 = '';
  let customerPage;

  try {
    await step('s24-help', async () => {
      const context = await browser.newContext();
      contexts.push(context);
      customerPage = await context.newPage();
      await customerPage.goto(at('/khach/dang-nhap'));
      await customerPage.getByRole('button', { name: 'Đăng ký', exact: true }).click();
      await customerPage.getByLabel('Số điện thoại', { exact: true }).fill(h.p3.phone);
      await customerPage.getByRole('button', { name: 'Nhận mã Zalo', exact: true }).click();
      const help = customerPage.getByRole('region', { name: 'Chưa nhận được mã?' });
      await expect(help).toBeVisible({ timeout: 90_000 });
      await expect(help.getByText('Nhắn tin cho spa trên Zalo để được cấp mã.')).toBeVisible();
      expect(await help.innerText()).not.toMatch(/hạn mức|lượt tra|quá tải|giới hạn/i);
      expect(codesOf(dir, h.p3.uid)).toHaveLength(0);
    });

    await step('s24-sale', async () => {
      const { context, page } = await staffPage(browser);
      contexts.push(context);
      const seen = [];
      page.on('response', async (res) => {
        if (!new URL(res.url()).pathname.startsWith('/api/')) return;
        seen.push(await res.text().catch(() => ''));
      });
      await logIn(page, at, h.sale);
      await page.goto(at(`/hop-chat/${h.p3.conversationId}`));
      const panel = page.getByRole('complementary', { name: 'Thông tin khách hàng' });
      const dialog = page.getByRole('dialog', { name: 'Gửi mã app khách?' });
      await panel.getByRole('button', { name: 'Gửi mã app khách', exact: true }).click();
      await expect(dialog).toBeVisible();
      const shown = await dialog.innerText();
      expect(shown).toMatch(/09xx xxx \d{3}/);
      expect(shown).not.toContain(h.p3.phone);
      await dialog.getByRole('button', { name: 'Hủy', exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(codesOf(dir, h.p3.uid)).toHaveLength(0);

      await panel.getByRole('button', { name: 'Gửi mã app khách', exact: true }).click();
      await expect(dialog).toBeVisible();
      const issued = page.waitForResponse(
        (r) => new URL(r.url()).pathname.endsWith('/portal-code') && r.request().method() === 'POST',
        { timeout: STEP_MS },
      );
      await dialog.getByRole('button', { name: 'Gửi mã', exact: true }).click();
      const created = await issued;
      expect(created.status()).toBe(201);
      const codeId = (await created.json()).codeId;
      expect(typeof codeId).toBe('string');
      await expect(panel.getByText('Đã gửi mã')).toBeVisible();
      await expect(panel.getByText('XXXXXX')).toBeVisible();
      await expect(panel.getByText(/Hạn 5 phút/)).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Xem mã', exact: true })).toHaveCount(0);
      await expect.poll(() => codesOf(dir, h.p3.uid).length, { timeout: STEP_MS }).toBe(1);
      code3 = codesOf(dir, h.p3.uid)[0];

      const token = await tokenOf(h.host, h.sale);
      const messages = await api(h.host, 'GET', `/conversations/${h.p3.conversationId}/messages`, undefined, token);
      expect(messages.text).not.toContain(code3);
      expect(await page.content()).not.toContain(code3);
      expect(seen.join()).not.toContain(code3);
      const reveal = await api(h.host, 'POST', `/customers/${h.p3.customerId}/portal/code/${codeId}/reveal`, {}, token);
      expect(reveal.status).toBe(403);
      const other = await api(
        h.host,
        'POST',
        `/conversations/${h.p4.conversationId}/portal-code`,
        { purpose: 'register', confirmedCustomerId: h.p4.customerId },
        token,
      );
      expect(other.status).toBe(404);
    });

    await step('s24-register', async () => {
      await customerPage.getByLabel('Mã 6 số', { exact: false }).fill(code3);
      await customerPage.getByRole('button', { name: 'Xác minh', exact: true }).click();
      await customerPage.getByLabel('Họ và tên', { exact: true }).fill('Khách E2E');
      await customerPage.getByLabel('Mật khẩu', { exact: true }).fill(`E2e-${randomBytes(6).toString('hex')}Aa1`);
      await customerPage.getByRole('checkbox', { name: 'Tôi đồng ý với điều khoản', exact: false }).check();
      await customerPage.getByRole('button', { name: 'Đăng ký', exact: true }).click();
      await expect(customerPage).not.toHaveURL(/dang-nhap/, { timeout: STEP_MS });
      expect((await inPage(customerPage, 'GET', '/api/portal/me')).status).toBe(200);
    });

    await step('s24-manager', async () => {
      const { context, page } = await staffPage(browser);
      contexts.push(context);
      await logIn(page, at, h.manager);
      await page.goto(at(`/hop-chat/${h.p4.conversationId}`));
      const panel = page.getByRole('complementary', { name: 'Thông tin khách hàng' });
      await panel.getByRole('button', { name: 'Gửi mã app khách', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Gửi mã app khách?' });
      await dialog.getByRole('button', { name: 'Gửi mã', exact: true }).click();
      await expect(panel.getByText('Đã gửi mã')).toBeVisible();
      await expect.poll(() => codesOf(dir, h.p4.uid).length, { timeout: STEP_MS }).toBe(1);
      code4 = codesOf(dir, h.p4.uid)[0];
      await panel.getByRole('button', { name: 'Xem mã', exact: true }).click();
      await expect(panel.getByText(code4, { exact: true })).toBeVisible();
      await panel.getByRole('button', { name: 'Ẩn mã', exact: true }).click();
      await expect(panel.getByText(code4, { exact: true })).toHaveCount(0);
    });

    await step('s24-audit', async () => {
      const owner = await tokenOf(h.host, h.owner);
      const revealed = await api(h.host, 'GET', '/audit-logs?action=portal.code_revealed&limit=50', undefined, owner);
      expect(revealed.status).toBe(200);
      const revealedItems = items(revealed);
      expect(revealedItems).toHaveLength(1);
      expect(revealedItems[0].actor.id).toBe(h.manager.userId);
      expect(revealedItems[0].actor.kind).toBe('user');
      const issued = await api(h.host, 'GET', '/audit-logs?action=portal.code_issued&limit=50', undefined, owner);
      expect(issued.status).toBe(200);
      const actors = items(issued).map((i) => i.actor?.id);
      expect(items(issued).length).toBeGreaterThanOrEqual(2);
      expect(actors).toContain(h.manager.userId);
      expect(actors).toContain(h.sale.userId);
      const all = JSON.stringify([revealed.body, issued.body]);
      expect(all).not.toContain(code3);
      expect(all).not.toContain(code4);
      const sale = await tokenOf(h.host, h.sale);
      expect((await api(h.host, 'GET', '/audit-logs', undefined, sale)).status).toBe(403);
    });
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
  }
});
