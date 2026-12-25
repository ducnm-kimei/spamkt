// DEV/TEST ONLY (S2-22a): the browser e2e of `make e2e-zalo` (scripts/smoke-zalo.sh --e2e). Runs in
// the Compose `e2e-zalo` service against THIS project's running stack through Caddy, with the
// zalo-gateway on the file-driven fake SDK (apps/zalo-gateway/src/testing/smoke-zca.ts): never real
// Zalo (invariant 10). The tools driver (apps/api/test/smoke/zalo-smoke.ts, SMOKE_MODE=e2e-setup)
// made a fresh tenant, allowlisted it and left a one-time handoff file; everything after goes
// through the UI: login, connect, qr, connected, inbound, reply, sent. Each step prints exactly one
// line `e2e-zalo: ok <step>` or `e2e-zalo: FAILED at <step>` (smoke-zalo.sh maps it to 11-17).
// Never printed: the password, the activation token, the email, cookies, message text or raw
// Playwright errors (call logs may hold filled values).
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const CONTROL_DIR = '/zalodata/scripted-zca';
const HANDOFF_DIR = `${CONTROL_DIR}/e2e/`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION = /\/hop-chat\/([0-9a-f-]{36})(\?.*)?$/;
const stepSeconds = (process.env.E2E_STEP_TIMEOUT_S || '60').trim();
if (!/^\d{1,3}$/.test(stepSeconds) || +stepSeconds < 1 || +stepSeconds > 600)
  throw new Error('E2E_STEP_TIMEOUT_S must be a whole number 1-600');
const STEP_MS = Number(stepSeconds) * 1000;
const ROOT_DOMAIN = process.env.TENANT_ROOT_DOMAIN?.trim() || 'spa.localhost';

// Tenant hosts resolve to Caddy on the Compose network (as scripts/ui-shots/run.mjs does).
const test = base.extend({
  launchOptions: [
    // Playwright reads fixture dependencies from the destructuring: none here, so `{}`.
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
  timezoneId: 'Asia/Ho_Chi_Minh',
  actionTimeout: STEP_MS,
  navigationTimeout: STEP_MS,
});
test.describe.configure({ mode: 'serial' });

/** Reads the driver's handoff once and removes it at once (it holds the activation token). */
function takeHandoff() {
  const file = process.env.E2E_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error(`E2E_HANDOFF must be a file under ${HANDOFF_DIR}`);
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const ok =
      typeof data?.tenantId === 'string' &&
      UUID.test(data.tenantId) &&
      typeof data.host === 'string' &&
      /^[a-z0-9.-]+$/.test(data.host) &&
      typeof data.email === 'string' &&
      typeof data.activationToken === 'string';
    if (!ok) throw new Error('bad');
    return data;
  } catch {
    throw new Error('e2e-zalo: the handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
  }
}

/** A synthetic numeric Zalo uid (prefix 9) or message id (prefix 8). */
const digits = (prefix) =>
  `${prefix}${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
const localPhone = () => `091${String(randomInt(10_000_000)).padStart(7, '0')}`;
/** Fixed labels only: never a phone, uid, text or id. */
const detail = (label) => console.log(`e2e-zalo: detail s34 ${label}`);

/** One named step: exactly one ok/FAILED line, and a fixed error (never Playwright's own text). */
const step = (name, fn) =>
  test.step(name, async () => {
    try {
      await fn();
    } catch {
      console.log(`e2e-zalo: FAILED at ${name}`);
      throw new Error(`e2e-zalo: step ${name} failed`);
    }
    console.log(`e2e-zalo: ok ${name}`);
  });

test('owner connects Zalo and replies to a customer', async ({ page }) => {
  test.setTimeout(18 * STEP_MS + 60_000);
  const { tenantId, host, email, activationToken } = takeHandoff();
  const at = (path) => `http://${host}${path}`;
  const wait = { timeout: STEP_MS };
  const password = `Smoke-${randomBytes(12).toString('base64url')}!`;
  let loggedIn = false;
  let accountId = null;
  let branch = '';
  let dir = '';
  let passed = false;
  try {
    // The "Bật thông báo" onboarding dialog (S3-19e) is modal; "Để sau" is remembered per device.
    await page.addInitScript(
      "try { localStorage.setItem('spamkt.push.onboarding', 'later'); } catch (e) { void e; }",
    );
    await step('login', async () => {
      await page.goto(at(`/kich-hoat#${activationToken}`));
      await page.getByLabel('Mật khẩu mới', { exact: true }).fill(password);
      await page.getByLabel('Nhập lại mật khẩu', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Đặt mật khẩu', exact: true }).click();
      await expect(page.getByRole('link', { name: 'Đến trang đăng nhập' })).toBeVisible(wait);
      await page.goto(at('/dang-nhap'));
      await page.getByLabel('Số điện thoại hoặc email', { exact: true }).fill(email);
      await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
      await expect(page).not.toHaveURL(/dang-nhap/, wait);
      const nav = page.getByRole('navigation', { name: 'Menu chính' });
      await expect(nav.getByRole('link', { name: 'Cài đặt', exact: true })).toBeVisible(wait);
      loggedIn = true;
    });

    let dialog;
    await step('connect', async () => {
      await page.goto(at('/cai-dat/kenh-zalo'));
      const connect = page.getByRole('button', { name: /^Kết nối bằng QR cho / });
      await expect(connect).toHaveCount(1, wait);
      branch = ((await connect.getAttribute('aria-label')) ?? '').replace(
        /^Kết nối bằng QR cho /,
        '',
      );
      expect(branch).not.toBe('');
      await connect.click();
      dialog = page.getByRole('dialog', { name: `Kết nối Zalo cho cơ sở ${branch}` });
      const created = page.waitForResponse(
        (r) =>
          r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/channel-accounts',
        wait,
      );
      await dialog.getByRole('button', { name: 'Hiện mã QR', exact: true }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      const id = (await response.json())?.id;
      expect(typeof id === 'string' && UUID.test(id)).toBe(true);
      accountId = id;
      dir = join(CONTROL_DIR, id);
    });

    await step('qr', async () => {
      await expect(
        dialog.getByRole('img', { name: 'Mã QR đăng nhập Zalo', exact: true }),
      ).toBeVisible(wait);
      await expect.poll(() => existsSync(dir), wait).toBe(true);
    });

    await step('connected', async () => {
      writeFileSync(join(dir, 'scan'), '');
      // The status line the core wrote (gateway status stream), not just the QR going away.
      await expect(dialog.getByText(/Đã kết nối$/)).toBeVisible(wait);
      await dialog.getByRole('button', { name: 'Xong', exact: true }).click();
      await expect(dialog).toBeHidden(wait);
      const card = page
        .getByRole('list', { name: 'Kết nối Zalo theo cơ sở' })
        .getByRole('listitem')
        .filter({ has: page.getByRole('heading', { name: branch, exact: true }) });
      await expect(card.getByText('Đã kết nối', { exact: true })).toBeVisible(wait);
    });

    const text = `e2e inbound ${randomUUID()}`;
    const log = page.getByRole('log', { name: 'Tin nhắn' });
    await step('inbound', async () => {
      const uid = `9${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
      const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
      const next = join(dir, `inbound-${msgId}.json.tmp`);
      writeFileSync(next, JSON.stringify({ msgId, uid, text }));
      // Renamed into place: the fake SDK never reads a half-written file.
      renameSync(next, join(dir, `inbound-${msgId}.json`));
      await page.goto(at('/hop-chat'));
      const row = page.getByRole('link').filter({ hasText: text });
      await expect(row).toBeVisible(wait);
      await row.click();
      await expect(log.getByText(text, { exact: true })).toBeVisible(wait);
    });

    const reply = `e2e reply ${randomUUID()}`;
    await step('reply', async () => {
      const box = page.getByLabel('Nhập tin nhắn', { exact: true });
      await box.fill(reply);
      await box.press('Enter');
      await expect(log.getByText(reply, { exact: true }).first()).toBeVisible(wait);
    });

    await step('sent', async () => {
      // The conversation has one outbound message, so "Đã gửi" in the log is that message's state.
      await expect(log.getByText('Đã gửi', { exact: true })).toBeVisible(wait);
      await expect(log.getByText(reply, { exact: true })).toHaveCount(1, wait);
      await expect(log.getByText('Lỗi', { exact: true })).toHaveCount(0, wait);
      await expect(log.getByText('Không rõ kết quả', { exact: true })).toHaveCount(0, wait);
    });

    const nameA = 'E2E Khach Ho So';
    const phoneA = localPhone();
    let phoneB = localPhone();
    while (phoneB === phoneA) phoneB = localPhone();
    const uidA = digits('9');
    let uidB = digits('9');
    while (uidB === uidA) uidB = digits('9');
    const outA = `e2e s34 out a ${randomUUID()}`;
    const inA = `e2e s34 in a ${randomUUID()}`;
    const outB = `e2e s34 out b ${randomUUID()}`;
    const inB = `e2e s34 in b ${randomUUID()}`;
    let convA = '';
    let convB = '';
    /** Renamed into place: the fake SDK never reads a half-written file. */
    const drop = (name, data) => {
      const next = join(dir, `${name}.tmp`);
      writeFileSync(next, JSON.stringify(data));
      renameSync(next, join(dir, name));
    };
    const inbound = (uid, text) => {
      const msgId = digits('8');
      drop(`inbound-${msgId}.json`, { msgId, uid, text });
    };
    const send = async (text) => {
      const box = page.getByLabel('Nhập tin nhắn', { exact: true });
      await box.fill(text);
      await box.press('Enter');
      await expect(log.getByText(text, { exact: true })).toHaveCount(1, wait);
      await expect(log.getByText('Đã gửi', { exact: true })).toBeVisible(wait);
      await expect(log.getByText('Lỗi', { exact: true })).toHaveCount(0, wait);
    };
    const conversationId = () => new URL(page.url()).pathname.split('/').pop();

    await step('s34-profile', async () => {
      drop('lookups.json', {
        [`84${phoneA.slice(1)}`]: { uid: uidA, globalId: `e2e-gid-${randomUUID()}` },
        [`84${phoneB.slice(1)}`]: { uid: uidB, globalId: `e2e-gid-${randomUUID()}` },
      });

      detail('add-customer');
      await page.goto(at('/khach-hang'));
      await page.getByRole('button', { name: 'Thêm khách hàng', exact: true }).click();
      const d = page.getByRole('dialog', { name: 'Thêm khách hàng' });
      await d.getByLabel('Họ tên', { exact: true }).fill(nameA);
      await d.getByLabel('Số điện thoại (không bắt buộc)', { exact: true }).fill(phoneA);
      await d.getByRole('button', { name: 'Lưu khách hàng', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: nameA })).toBeVisible(wait);

      detail('lookup');
      await page.getByRole('button', { name: 'Nhắn Zalo', exact: true }).click();
      const z = page.getByRole('dialog', { name: 'Nhắn Zalo' });
      await expect(z.getByRole('radio')).toHaveCount(1, wait);
      await expect(z.getByRole('radio')).toBeChecked(wait);
      await expect(z.getByText('Chưa liên hệ, cần tìm theo SĐT', { exact: true })).toBeVisible(
        wait,
      );
      await z.getByRole('button', { name: 'Tìm trên Zalo', exact: true }).click();
      await expect(z.getByText('Có đúng người này không?', { exact: true })).toBeVisible(wait);

      detail('confirm');
      await z.getByRole('button', { name: 'Xác nhận và nhắn', exact: true }).click();
      await expect(page).toHaveURL(CONVERSATION, wait);
      convA = conversationId();

      detail('send');
      await send(outA);
      detail('reply');
      inbound(uidA, inA);
      await expect(log.getByText(inA, { exact: true })).toBeVisible(wait);
    });

    await step('s34-find', async () => {
      detail('search');
      await page.goto(at('/khach-hang'));
      await page
        .getByRole('search', { name: 'Tìm và lọc khách hàng' })
        .getByRole('searchbox')
        .fill(phoneB);
      // Offered only when the CRM does not hold this number.
      await page.getByRole('button', { name: 'Tìm trên Zalo', exact: true }).click();

      detail('lookup');
      const f = page.getByRole('dialog', { name: 'Tìm trên Zalo' });
      await expect(f.getByRole('radio')).toBeChecked(wait);
      await f.getByRole('button', { name: 'Tìm trên Zalo', exact: true }).click();
      await expect(f.getByText('Có đúng người này không?', { exact: true })).toBeVisible(wait);

      detail('create');
      // The Zalo name may be empty: always fill it.
      await f.getByLabel('Họ tên khách', { exact: true }).fill('E2E Khach So Moi');
      await f.getByRole('button', { name: 'Tạo khách và nhắn', exact: true }).click();
      await expect(page).toHaveURL(CONVERSATION, wait);
      convB = conversationId();
      expect(convB).not.toBe(convA);

      detail('send');
      await send(outB);
      await expect(log.getByText(outA, { exact: true })).toHaveCount(0, wait);
    });

    await step('s34-reply', async () => {
      inbound(uidB, inB);
      await expect(log.getByText(inB, { exact: true })).toBeVisible(wait);
      expect(page.url()).toContain(convB);

      await page.goto(at('/hop-chat'));
      const row = page.getByRole('link').filter({ hasText: inB });
      await expect(row).toHaveCount(1, wait);
      await expect(row).toHaveAttribute(
        'href',
        new RegExp(`^/hop-chat/${convB}(\\?|$)`),
        wait,
      );

      await page.goto(at(`/hop-chat/${convA}`));
      // Wait for A's own history first, so the absences below mean something.
      await expect(log.getByText(inA, { exact: true })).toBeVisible(wait);
      await expect(log.getByText(inB, { exact: true })).toHaveCount(0, wait);
      await expect(log.getByText(outB, { exact: true })).toHaveCount(0, wait);
    });
    passed = true;
  } finally {
    await cleanup(page, { tenantId, accountId, branch, loggedIn, at });
    if (passed) console.log('e2e-zalo: PASSED');
  }
});

/** Best effort, never a step: remove the account through the UI, then the allowlist entry. */
async function cleanup(page, { tenantId, accountId, branch, loggedIn, at }) {
  const quick = { timeout: 15_000 };
  if (accountId && loggedIn && branch) {
    try {
      await page.goto(at('/cai-dat/kenh-zalo'), quick);
      await page.getByRole('button', { name: `Gỡ Zalo khỏi ${branch}`, exact: true }).click(quick);
      const dialog = page.getByRole('dialog', { name: `Gỡ Zalo khỏi cơ sở ${branch}?` });
      await dialog.getByLabel('Gõ tên cơ sở để xác nhận', { exact: true }).fill(branch, quick);
      await dialog.getByRole('button', { name: 'Gỡ tài khoản', exact: true }).click(quick);
      await expect(page.getByText(`Đã gỡ Zalo khỏi cơ sở ${branch}.`)).toBeVisible(quick);
    } catch {
      console.log(`e2e-zalo: cleanup failed (remove account) tenant ${tenantId}`);
    }
  }
  try {
    rmSync(join(CONTROL_DIR, 'allow', tenantId), { force: true });
  } catch {
    console.log(`e2e-zalo: cleanup failed (allowlist) tenant ${tenantId}`);
  }
}
