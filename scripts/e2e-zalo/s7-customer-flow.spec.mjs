// DEV/TEST ONLY: real customer import/export UI. s7-import 77; s7-export 78.
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const HANDOFF_DIR = '/zalodata/scripted-zca/e2e/';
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
}
const step = async (name, fn, timeout = STEP_MS) => {
  try { await test.step(name, fn, { timeout }); }
  catch {
    console.log(`e2e-zalo: FAILED at ${name}`);
    throw new Error(`e2e-zalo: step ${name} failed`);
  }
  console.log(`e2e-zalo: ok ${name}`);
};

test('S7 customer import preview, completion, masked list and export download', async ({ browser }) => {
  test.setTimeout(4 * STEP_MS + 30_000);
  let context, page, h;
  try {
    await step('s7-import', async () => {
      h = takeHandoff();
      context = await browser.newContext({ locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1280, height: 900 } });
      await context.addInitScript("try { localStorage.setItem('spamkt.push.onboarding', 'later'); } catch (e) { void e; }");
      page = await context.newPage(); page.setDefaultTimeout(STEP_MS); page.setDefaultNavigationTimeout(STEP_MS);
      await page.goto(`http://${h.host}/dang-nhap`);
      await page.getByRole('textbox', { name: 'Số điện thoại hoặc email', exact: true }).fill(h.owner.login);
      await page.getByLabel('Mật khẩu', { exact: true }).fill(h.owner.password);
      await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
      await expect(page).not.toHaveURL(/dang-nhap/, wait);
      await page.getByRole('link', { name: 'Khách hàng', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Khách hàng', exact: true })).toBeVisible(wait);
      await page.getByRole('button', { name: 'Nhập', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Nhập khách hàng từ Excel', exact: true });
      await dialog.getByLabel('Chọn file .xlsx', { exact: true }).setInputFiles(h.importPath);
      const valid = dialog.getByRole('term').filter({ hasText: /^Hợp lệ$/ });
      await expect(valid).toBeVisible(wait);
      await expect(valid.locator('..').getByRole('definition')).toHaveText('2', wait);
      await dialog.getByRole('button', { name: 'Nhập 2 khách', exact: true }).click();
      await expect(dialog.getByRole('status')).toHaveText('Đã tạo 2 khách, bỏ qua 0 trùng, 0 lỗi.', wait);
      await dialog.locator('footer').getByRole('button', { name: 'Đóng', exact: true }).click();
      // A fresh list read after completion cannot pass on stale pre-import cache data.
      await page.reload();
      await page.getByRole('combobox', { name: 'Nguồn', exact: true }).selectOption('import');
      const table = page.getByRole('table', { name: 'Danh sách khách hàng', exact: true });
      for (const name of h.importedNames) await expect(table.getByRole('row').filter({ hasText: name })).toHaveCount(1, wait);
    }, 2 * STEP_MS);
    await step('s7-export', async () => {
      const table = page.getByRole('table', { name: 'Danh sách khách hàng', exact: true });
      for (const name of h.importedNames) {
        const row = table.getByRole('row').filter({ hasText: name });
        await expect(row.getByRole('cell').filter({ hasText: /^09xx xxx \d{3}$/ })).toHaveCount(1, wait);
        expect(/\d{9,}/.test(await row.innerText())).toBe(false);
      }
      await page.getByRole('button', { name: 'Xuất', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Xuất danh sách khách', exact: true });
      await expect(dialog.getByRole('heading', { name: 'Xuất danh sách khách theo bộ lọc hiện tại', exact: true })).toBeVisible(wait);
      await dialog.getByRole('button', { name: 'Xuất file', exact: true }).click();
      await expect(dialog.getByRole('status')).toHaveText('File đã sẵn sàng (2 khách).', wait);
      const downloaded = page.waitForEvent('download', wait);
      await dialog.getByRole('button', { name: 'Tải file', exact: true }).click();
      const download = await downloaded;
      if (await download.failure()) throw new Error('export download failed');
      await download.saveAs(h.exportPath);
      await dialog.locator('footer').getByRole('button', { name: 'Đóng', exact: true }).click();
    });
  } finally { await context?.close().catch(() => undefined); }
});
