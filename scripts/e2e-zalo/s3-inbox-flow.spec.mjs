// DEV/TEST ONLY (S3-20h): the S3 inbox e2e of `make e2e-zalo` (scripts/smoke-zalo.sh --e2e). Runs in
// the Compose `e2e-zalo` service against THIS project's running stack through Caddy, with the
// zalo-gateway on the file-driven fake SDK (never real Zalo, invariant 10) and the test-only e2e
// worker (apps/api/test/smoke/e2e-push-worker.ts, plan D8) whose PushTransport appends one line per
// delivery to E2E_PUSH_RECORD instead of calling a push service. The tools driver
// (apps/api/test/smoke/zalo-smoke.ts, SMOKE_MODE=e2e-setup-s3) made a fresh tenant, connected its
// fake account, created Sale A, Sale B and a manager, registered Sale A's one synthetic device and
// left a one-time handoff (E2E_S3_HANDOFF). Three browser contexts then drive the UI:
//   s3-login       the three log in, inbox tab "Chưa gán"
//   s3-queue       a stranger writes; both sales see the row; exactly one `queue` push, to Sale A's
//                  device (Sale A has not opened the conversation: an open one suppresses push)
//   s3-reply       Sale A replies from the queue; "Đã gửi"
//   s3-autoassign  Sale A is the assignee; the row leaves Sale B's list live; Sale B's URL is 404
//   s3-transfer    the manager hands the customer over to Sale B; Sale B sees the conversation
//   s3-mention     Sale B writes an internal note mentioning the manager; the manager sees it
//   s3-profile     Sale B opens the customer profile; the clinical tab is refused, never fetched
//   s3-push        still exactly one push line for the conversation
// Each step prints exactly one line `e2e-zalo: ok <step>` or `e2e-zalo: FAILED at <step>`
// (smoke-zalo.sh maps it to 21-28). Never printed: passwords, emails, message or note text,
// endpoints or raw Playwright errors (call logs may hold filled values).
import { randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const CONTROL_DIR = '/zalodata/scripted-zca';
const HANDOFF_DIR = `${CONTROL_DIR}/e2e/`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stepSeconds = (process.env.E2E_STEP_TIMEOUT_S || '60').trim();
if (!/^\d{1,3}$/.test(stepSeconds) || +stepSeconds < 1 || +stepSeconds > 600)
  throw new Error('E2E_STEP_TIMEOUT_S must be a whole number 1-600');
const STEP_MS = Number(stepSeconds) * 1000;
const ROOT_DOMAIN = process.env.TENANT_ROOT_DOMAIN?.trim() || 'spa.localhost';
const CLINICAL_REQUEST = /\/api\/customers\/[^/?#]+\/clinical(?:[/?#]|$)/;

// Tenant hosts resolve to Caddy on the Compose network (as the S2 spec and scripts/ui-shots do).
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
test.use({ trace: 'off', video: 'off', screenshot: 'off' });
test.describe.configure({ mode: 'serial' });

const isPerson = (p) =>
  typeof p?.login === 'string' &&
  typeof p.password === 'string' &&
  typeof p.userId === 'string' &&
  UUID.test(p.userId) &&
  typeof p.name === 'string' &&
  p.name.length > 0;

/** Reads the driver's S3 handoff once and removes it at once (it holds passwords). */
function takeHandoff() {
  const file = process.env.E2E_S3_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error(`E2E_S3_HANDOFF must be a file under ${HANDOFF_DIR}`);
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const ok =
      typeof data?.tenantId === 'string' &&
      UUID.test(data.tenantId) &&
      typeof data.host === 'string' &&
      /^[a-z0-9.-]+$/.test(data.host) &&
      typeof data.accountId === 'string' &&
      UUID.test(data.accountId) &&
      typeof data.owner?.login === 'string' &&
      typeof data.owner.password === 'string' &&
      isPerson(data.saleA) &&
      isPerson(data.saleB) &&
      isPerson(data.manager) &&
      typeof data.endpointHash === 'string' &&
      /^[0-9a-f]{16}$/.test(data.endpointHash);
    if (!ok) throw new Error('bad');
    return data;
  } catch {
    throw new Error('e2e-zalo: the S3 handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
  }
}

/** The e2e worker's push record (smoke-zalo.sh always passes it). */
function recordFile() {
  const file = process.env.E2E_PUSH_RECORD?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR) || !file.endsWith('.jsonl'))
    throw new Error(`E2E_PUSH_RECORD must be a .jsonl file under ${HANDOFF_DIR}`);
  return file;
}

/** Every recorded push line (no file yet: none). A malformed line fails the read. */
function pushLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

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

/** A browser context of its own per person (`browser.newContext` takes no `test.use` options). */
async function personPage(browser) {
  const context = await browser.newContext({ locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
  // The "Bật thông báo" onboarding dialog (S3-19e) is modal; "Để sau" is remembered per device.
  await context.addInitScript(
    "try { localStorage.setItem('spamkt.push.onboarding', 'later'); } catch (e) { void e; }",
  );
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_MS);
  page.setDefaultNavigationTimeout(STEP_MS);
  return { context, page };
}

async function logIn(page, at, person, wait) {
  await page.goto(at('/dang-nhap'));
  await page.getByLabel('Số điện thoại hoặc email', { exact: true }).fill(person.login);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(person.password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page).not.toHaveURL(/dang-nhap/, wait);
}

/** The inbox on the "Chưa gán" tab (its label may carry the unread count). */
async function openQueue(page, at, wait) {
  await page.goto(at('/hop-chat?tab=unassigned'));
  await expect(page.getByRole('tab', { name: /^Chưa gán/ })).toHaveAttribute(
    'aria-selected',
    'true',
    wait,
  );
}

test('S3 inbox: queue, push, auto-assign, transfer, mention, clinical gate', async ({
  browser,
}) => {
  test.setTimeout(10 * STEP_MS + 60_000);
  const wait = { timeout: STEP_MS };
  const contexts = [];
  let h = null;
  let record = '';
  let passed = false;
  try {
    if (process.env.E2E_S3_CLEANUP_ONLY === '1') {
      h = takeHandoff();
      return; // S4 setup failed before any browser flow; the same finally removes S3's devices/account.
    }
    const people = {};
    await step('s3-login', async () => {
      h = takeHandoff();
      record = recordFile();
      const at = (path) => `http://${h.host}${path}`;
      for (const key of ['saleA', 'saleB', 'manager']) {
        const { context, page } = await personPage(browser);
        contexts.push(context);
        people[key] = page;
        await logIn(page, at, h[key], wait);
        await openQueue(page, at, wait);
      }
    });
    const at = (path) => `http://${h.host}${path}`;
    const { saleA, saleB, manager } = people;

    // s3-queue: one stranger's message through the fake SDK; both sales see it in the queue.
    const text = `e2e s3 inbound ${randomUUID()}`;
    let conversationId = '';
    const forThis = () => pushLines(record).filter((l) => l.conversationId === conversationId);
    await step('s3-queue', async () => {
      const dir = join(CONTROL_DIR, h.accountId);
      expect(existsSync(dir)).toBe(true);
      const uid = `9${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
      const msgId = `8${Date.now()}${randomBytes(2).readUInt16BE()}`.slice(0, 19);
      const next = join(dir, `inbound-${msgId}.json.tmp`);
      writeFileSync(next, JSON.stringify({ msgId, uid, text }));
      // Renamed into place: the fake SDK never reads a half-written file.
      renameSync(next, join(dir, `inbound-${msgId}.json`));
      const rowA = saleA.getByRole('link').filter({ hasText: text });
      await expect(rowA).toBeVisible(wait);
      await expect(saleB.getByRole('link').filter({ hasText: text })).toBeVisible(wait);
      // The id from the row's link: Sale A must not open the conversation before the push
      // (an open conversation suppresses it).
      const href = (await rowA.getAttribute('href')) ?? '';
      conversationId =
        /\/hop-chat\/([0-9a-f-]{36})(?:[/?#]|$)/i.exec(href)?.[1]?.toLowerCase() ?? '';
      expect(UUID.test(conversationId)).toBe(true);
      await expect.poll(() => forThis().length, wait).toBe(1);
      const [line] = forThis();
      expect(line.kind).toBe('queue');
      expect(line.endpoint).toBe(h.endpointHash);
    });

    const logA = saleA.getByRole('log', { name: 'Tin nhắn' });
    const reply = `e2e s3 reply ${randomUUID()}`;
    await step('s3-reply', async () => {
      // From the queue tab (the row keeps ?tab=unassigned): the composer's queue mode.
      await saleA.getByRole('link').filter({ hasText: text }).click();
      await expect(logA.getByText(text, { exact: true })).toBeVisible(wait);
      const box = saleA.getByLabel('Nhập tin nhắn', { exact: true });
      await box.fill(reply);
      await box.press('Enter');
      await expect(logA.getByText(reply, { exact: true })).toHaveCount(1, wait);
      await expect(logA.getByText('Đã gửi', { exact: true })).toBeVisible(wait);
      await expect(logA.getByText('Lỗi', { exact: true })).toHaveCount(0, wait);
    });

    const assigneesOf = (page) =>
      page
        .getByRole('complementary', { name: 'Thông tin khách hàng' })
        .getByRole('region', { name: 'Người phụ trách' });
    await step('s3-autoassign', async () => {
      const mine = assigneesOf(saleA);
      await expect(mine.getByText(h.saleA.name)).toBeVisible(wait);
      await expect(mine.getByText(h.saleB.name)).toHaveCount(0, wait);
      // Live, without a reload: the conversation leaves Sale B's queue.
      await expect(saleB.getByRole('link').filter({ hasText: text })).toHaveCount(0, wait);
      await saleB.goto(at(`/hop-chat/${conversationId}`));
      await expect(
        saleB.getByRole('heading', { name: 'Không tìm thấy hội thoại', exact: true }),
      ).toBeVisible(wait);
    });

    const logB = saleB.getByRole('log', { name: 'Tin nhắn' });
    await step('s3-transfer', async () => {
      await manager.goto(at(`/hop-chat/${conversationId}?tab=all`));
      const panel = assigneesOf(manager);
      await expect(panel.getByText(h.saleA.name)).toBeVisible(wait);
      await panel.getByRole('button', { name: `Đổi ${h.saleA.name}`, exact: true }).click();
      const dialog = manager.getByRole('dialog', { name: 'Đổi người phụ trách' });
      await dialog.getByLabel('Tìm nhân viên').fill(h.saleB.name);
      // The search is debounced and re-renders the list: wait for the filtered row, then pick it.
      const radio = dialog.getByRole('radio', { name: h.saleB.name, exact: true });
      await expect(radio).toBeVisible(wait);
      await radio.check();
      await expect(radio).toBeChecked(wait);
      await dialog.getByRole('button', { name: 'Xác nhận', exact: true }).click();
      await expect(dialog).toBeHidden(wait);
      // The closed dialog stays in the DOM inside this region: assert on the assignee rows only.
      const rows = panel.getByRole('listitem');
      await expect(rows.filter({ hasText: h.saleB.name })).toHaveCount(1, wait);
      await expect(rows.filter({ hasText: h.saleB.name })).toBeVisible(wait);
      await expect(rows.filter({ hasText: h.saleA.name })).toHaveCount(0, wait);
      await saleB.goto(at(`/hop-chat/${conversationId}`));
      await expect(logB.getByText(text, { exact: true })).toBeVisible(wait);
    });

    const token = randomUUID();
    await step('s3-mention', async () => {
      await saleB
        .getByRole('group', { name: 'Chế độ ô soạn' })
        .getByRole('button', { name: 'Nội bộ' })
        .click();
      const box = saleB.getByLabel('Nhập tin nhắn', { exact: true });
      await box.fill(`e2e note ${token} @${h.manager.name.split(' ')[0]}`);
      const suggestions = saleB.getByRole('listbox', { name: 'Gợi ý đồng nghiệp' });
      await suggestions.getByRole('option', { name: h.manager.name, exact: true }).click();
      await expect(box).toHaveValue(new RegExp(`@${h.manager.name} $`), wait);
      await saleB.getByRole('button', { name: 'Lưu ghi chú', exact: true }).click();
      await expect(box).toHaveValue('', wait);
      const logM = manager.getByRole('log', { name: 'Tin nhắn' });
      await expect(logM.getByText(token)).toBeVisible(wait);
      await expect(logM.getByText(`@${h.manager.name}`, { exact: true })).toBeVisible(wait);
    });

    await step('s3-profile', async () => {
      const clinicalCalls = [];
      const watch = (req) => {
        if (CLINICAL_REQUEST.test(new URL(req.url()).pathname)) clinicalCalls.push(1);
      };
      saleB.on('request', watch);
      try {
        await saleB
          .getByRole('complementary', { name: 'Thông tin khách hàng' })
          .getByRole('link', { name: 'Xem hồ sơ khách hàng', exact: true })
          .click();
        await expect(saleB).toHaveURL(/\/khach-hang\/[0-9a-f-]{36}/i, wait);
        const tab = saleB.getByRole('tab', { name: 'Hồ sơ da & sức khỏe', exact: true });
        await tab.click();
        await expect(tab).toHaveAttribute('aria-selected', 'true', wait);
        await expect(
          saleB.getByText('Bạn không có quyền xem dữ liệu da & sức khỏe.', { exact: true }),
        ).toBeVisible(wait);
        expect(clinicalCalls.length).toBe(0);
      } finally {
        saleB.off('request', watch);
      }
    });

    await step('s3-push', async () => {
      const lines = forThis();
      expect(lines.length).toBe(1);
      expect(lines[0].kind).toBe('queue');
      expect(lines[0].endpoint).toBe(h.endpointHash);
    });
    passed = true;
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) await cleanup(h);
    if (passed) console.log('e2e-zalo: PASSED');
  }
});

/** One JSON request to Caddy for the tenant host (the browser's host mapping does not apply). */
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
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let parsed;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          done({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', fail);
    req.end(payload);
  });
}

/** Best effort, never a step: the owner removes the account, then the allowlist entry goes. */
async function cleanup({ tenantId, host, accountId, owner, saleA }) {
  // Sale A's synthetic device carries a real-looking push endpoint: it must not outlive the run.
  try {
    const login = await api(host, 'POST', '/auth/login', {
      identifier: saleA.login,
      password: saleA.password,
    });
    const token = login.body?.accessToken;
    if (login.status !== 200 || typeof token !== 'string') throw new Error('login');
    const list = await api(host, 'GET', '/push/subscriptions', undefined, token);
    for (const device of list.body?.items ?? []) {
      const gone = await api(host, 'DELETE', `/push/subscriptions/${device.id}`, undefined, token);
      if (gone.status < 200 || gone.status >= 300) throw new Error('remove');
    }
  } catch {
    console.log(`e2e-zalo: cleanup failed (remove device) tenant ${tenantId}`);
  }
  try {
    const login = await api(host, 'POST', '/auth/login', {
      identifier: owner.login,
      password: owner.password,
    });
    const token = login.body?.accessToken;
    if (login.status !== 200 || typeof token !== 'string') throw new Error('login');
    const removed = await api(host, 'DELETE', `/channel-accounts/${accountId}`, undefined, token);
    if (removed.status < 200 || removed.status >= 300) throw new Error('remove');
  } catch {
    console.log(`e2e-zalo: cleanup failed (remove account) tenant ${tenantId}`);
  }
  try {
    rmSync(join(CONTROL_DIR, 'allow', tenantId), { force: true });
  } catch {
    console.log(`e2e-zalo: cleanup failed (allowlist) tenant ${tenantId}`);
  }
}
