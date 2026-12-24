// DEV/TEST ONLY: real UI/HTTP/outbox worker. No inventory mocks or seeded stock/completions.
// Handoff credentials stay private; no screenshots, traces, video or raw error reporting.
/* global window: readonly, location: readonly */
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

const isPerson = (p) => typeof p?.login === 'string' && p.login.trim().length > 0 &&
  typeof p.password === 'string' && p.password.length > 0 && UUID.test(p.userId) &&
  typeof p.name === 'string' && p.name.length > 0;
function takeHandoff() {
  const file = process.env.E2E_S8_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error('E2E_S8_HANDOFF must be under the e2e handoff directory');
  try {
    const h = JSON.parse(readFileSync(file, 'utf8'));
    const people = ['owner', 'ktv', 'otherKtv', 'sale'].map((key) => h?.[key]);
    if (!(['tenantId', 'branchId', 'serviceId', 'customerId', 'appointmentId'].every((key) => UUID.test(h?.[key])) &&
      typeof h.host === 'string' && /^[a-z0-9.-]+$/.test(h.host) && h.host.endsWith(`.${ROOT_DOMAIN}`) &&
      people.every(isPerson) && new Set(people.map((p) => p.userId.toLowerCase())).size === 4 &&
      new Set(people.map((p) => p.login.toLowerCase())).size === 4 &&
      typeof h.serviceName === 'string' && h.serviceName.length > 0 &&
      typeof h.customerName === 'string' && h.customerName.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(h.date)))
      throw new Error('invalid');
    return h;
  } catch {
    throw new Error('e2e-zalo: the S8 handoff file is missing or invalid');
  } finally {
    rmSync(file, { force: true });
  }
}
const step = async (name, fn) => {
  try {
    await test.step(name, fn, { timeout: STEP_MS });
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
const responseFor = (page, path, method = 'POST') => page.waitForResponse((res) =>
  new URL(res.url()).pathname === `/api${path}` && res.request().method() === method, wait);
async function logIn(page, at, person) {
  await page.goto(at('/dang-nhap'));
  await page.getByLabel('Số điện thoại hoặc email', { exact: true }).fill(person.login);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(person.password);
  const loaded = responseFor(page, '/auth/login');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  const response = await loaded;
  expect(response.status()).toBe(200);
  const { accessToken } = await response.json();
  expect(typeof accessToken).toBe('string');
  await expect(page).not.toHaveURL(/dang-nhap/, wait);
  return accessToken;
}
async function write(page, path, method, status, action) {
  const loaded = responseFor(page, path, method);
  await action();
  const response = await loaded;
  expect(response.status()).toBe(status);
  return response.json();
}

// Runs in the page. The returned handle keeps bodies private and outlives only one submission.
function observeInventorySubmission(path) {
  const target = new URL(`/api${path}`, location.href);
  if (!/^\/api\/inventory\/(?:purchase-orders\/[^/]+\/receipts|appointments\/[^/]+\/consumption)$/.test(target.pathname))
    throw new Error('S8 request capture path is invalid');
  const nativeFetch = window.fetch;
  let captures = [], active = true;
  const observed = async function (...args) {
    const [input, init] = args;
    const isRequest = input instanceof Request;
    const url = new URL(isRequest ? input.url : input, location.href);
    const method = init?.method ?? (isRequest ? input.method : 'GET');
    if (active && url.origin === target.origin && url.pathname === target.pathname &&
      url.search === '' && method.toUpperCase() === 'POST') {
      const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined));
      const key = headers.get('Idempotency-Key');
      if (key) {
        try {
          // Construct from a CLONE: new Request(input) would transfer the original stream.
          const copy = isRequest ? new Request(input.clone(), init) : new Request(url, init);
          const body = await copy.json();
          if (active) captures.push({ key, body });
        } catch { /* Missing capture fails safely after the unmodified native request. */ }
      }
    }
    return Reflect.apply(nativeFetch, this, args);
  };
  window.fetch = observed;
  return {
    take(key) {
      const matches = captures.filter((entry) => entry.key === key);
      captures = [];
      if (!active || matches.length !== 1 || matches[0].body === null ||
        typeof matches[0].body !== 'object' || Array.isArray(matches[0].body))
        throw new Error('S8 request capture is missing or invalid');
      return matches[0].body;
    },
    dispose() {
      active = false;
      captures = [];
      if (window.fetch === observed) window.fetch = nativeFetch;
    },
  };
}

test('S8 inventory: partial PO receipt, extra consumption, normal completion and low-stock notice', async ({ browser }) => {
  test.setTimeout(10 * STEP_MS + 60_000);
  const contexts = [];
  let h, owner, ktv, ownerToken, ktvToken, product, warehouse, supplier, order;
  const at = (path) => `http://${h.host}${path}`;
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const dialog = (page, name) => page.getByRole('dialog', { name, exact: true });
  const catalogueHeader = (page) => page.locator('header').filter({
    has: page.getByRole('heading', { name: 'Sản phẩm & kho', exact: true }),
  });
  const read = async (path, token = ownerToken) => {
    const result = await api(h.host, 'GET', path, undefined, token);
    expect(result.status).toBe(200);
    return result.body;
  };
  const balances = () => read(`/inventory/balances?warehouseId=${warehouse.id}&productId=${product.id}`);
  const balance = async () => (await balances()).items.reduce((sum, row) => sum + Number(row.quantity), 0);
  // First submission is always UI. Replaying its exact key exercises the real idempotency contract.
  const doubleSubmit = async (page, path, name, expectedStatus, token) => {
    const posts = [];
    const capture = await page.evaluateHandle(observeInventorySubmission, path);
    const watch = (req) => { if (req.method() === 'POST' && new URL(req.url()).pathname === `/api${path}`) posts.push(req); };
    page.on('request', watch);
    try {
      const submit = button(page, name);
      await expect(submit).toBeEnabled(wait);
      const loaded = responseFor(page, path);
      await submit.evaluate((element) => { element.click(); element.click(); });
      const response = await loaded;
      expect(response.status()).toBe(expectedStatus);
      const result = await response.json();
      expect(UUID.test(result.document?.id ?? result.id)).toBe(true);
      expect(posts.length).toBe(1);
      const request = response.request();
      const key = request.headers()['idempotency-key'];
      expect(Boolean(key)).toBe(true);
      const body = await capture.evaluate((observer, key) => observer.take(key), key);
      const replay = await api(h.host, 'POST', path, body, token, key);
      expect(replay.status).toBe(200);
      expect(replay.body.document?.id ?? replay.body.id).toBe(result.document?.id ?? result.id);
      return result;
    } finally {
      page.off('request', watch);
      await capture.evaluate((observer) => observer.dispose()).catch(() => undefined);
      await capture.dispose();
    }
  };
  try {
    await step('s8-login', async () => {
      h = takeHandoff();
      owner = await personPage(browser, contexts);
      ownerToken = await logIn(owner, at, h.owner);
      await expect(owner.getByRole('link', { name: 'Sản phẩm & kho', exact: true })).toBeVisible(wait);
      await owner.getByRole('link', { name: 'Sản phẩm & kho', exact: true }).click();
      await expect(owner.getByRole('heading', { name: 'Sản phẩm & kho', exact: true })).toBeVisible(wait);
    });
    await step('s8-product', async () => {
      await owner.goto(at('/kho/san-pham'));
      await button(catalogueHeader(owner), 'Thêm sản phẩm').click();
      const form = dialog(owner, 'Thêm sản phẩm');
      await form.getByLabel('Mã sản phẩm', { exact: true }).fill('S8-MATERIAL');
      await form.getByLabel('Tên sản phẩm', { exact: true }).fill('S8 consumable');
      await form.getByLabel('Loại', { exact: true }).selectOption('consumable');
      await form.getByLabel('Đơn vị gốc', { exact: true }).fill('ml');
      product = await write(owner, '/inventory/products', 'POST', 201, () => button(form, 'Lưu').click());
      await expect(form).toBeHidden(wait);
      await expect(owner.getByRole('row').filter({ hasText: 'S8-MATERIAL' })).toContainText('S8 consumable', wait);
      await owner.goto(at('/kho/cai-dat'));
      const warehouseHeading = owner.getByRole('heading', { name: 'Kho của các cơ sở', exact: true });
      await button(warehouseHeading.locator('../..'), 'Tạo kho').click();
      const warehouseForm = dialog(owner, 'Tạo kho');
      await warehouseForm.getByLabel('Tên kho', { exact: true }).fill('S8 warehouse');
      await warehouseForm.getByLabel('Cơ sở', { exact: true }).selectOption(h.branchId);
      warehouse = await write(owner, '/inventory/warehouses', 'POST', 201, () => button(warehouseForm, 'Lưu').click());
      await expect(warehouseForm).toBeHidden(wait);
      await write(owner, `/inventory/warehouses/${warehouse.id}/default`, 'POST', 200,
        () => button(owner, 'Đặt mặc định S8 warehouse').click());
      expect((await read('/inventory/warehouses')).items.find((w) => w.id === warehouse.id)?.isDefault).toBe(true);
      expect((await balances()).items).toHaveLength(0);
      expect((await read('/inventory/documents')).items).toHaveLength(0);
      await owner.goto(at('/kho/nha-cung-cap'));
      await button(catalogueHeader(owner), 'Thêm nhà cung cấp').click();
      const supplierForm = dialog(owner, 'Thêm nhà cung cấp');
      await supplierForm.getByLabel('Tên nhà cung cấp', { exact: true }).fill('S8 supplier');
      supplier = await write(owner, '/inventory/suppliers', 'POST', 201, () => button(supplierForm, 'Lưu').click());
      await expect(supplierForm).toBeHidden(wait);
    });
    await step('s8-norm', async () => {
      await owner.goto(at('/kho/dinh-muc'));
      await button(owner, h.serviceName).click();
      await button(owner, 'Sửa định mức').click();
      const form = dialog(owner, 'Sửa định mức dịch vụ');
      await button(form, 'Thêm vật tư').click();
      await form.getByRole('option').filter({ hasText: product.name }).click();
      await form.getByLabel('Số lượng vật tư 1', { exact: true }).fill('2');
      const norms = await write(owner, `/inventory/services/${h.serviceId}/norms`, 'PUT', 200,
        () => button(form, 'Lưu định mức').click());
      expect(norms.lines).toHaveLength(1);
      expect(Number(norms.lines[0].quantity)).toBe(2);
      await expect(form).toBeHidden(wait);
      await owner.goto(at('/kho/cai-dat'));
      await owner.getByLabel('Tự động trừ vật tư khi lịch hẹn hoàn thành', { exact: true }).check();
      await owner.getByLabel('Yêu cầu người duyệt thứ hai cho đơn đặt hàng', { exact: true }).uncheck();
      const settings = await write(owner, '/inventory/settings', 'PUT', 200, () => button(owner, 'Lưu cài đặt').click());
      expect(settings.autoDeductEnabled).toBe(true);
      await button(owner, 'Cấu hình mức tối thiểu').click();
      const minimum = dialog(owner, 'Cấu hình mức tối thiểu');
      const minimumLoaded = owner.waitForResponse((response) => {
        const url = new URL(response.url());
        return response.request().method() === 'GET' && url.pathname === '/api/inventory/min-levels' &&
          url.searchParams.get('warehouseId') === warehouse.id;
      }, wait);
      await minimum.getByLabel('Kho', { exact: true }).selectOption(warehouse.id);
      expect((await minimumLoaded).status()).toBe(200);
      await minimum.getByLabel('Sản phẩm', { exact: true }).selectOption(product.id);
      await minimum.getByLabel('Mức tối thiểu', { exact: true }).fill('4');
      await write(owner, '/inventory/min-levels', 'PUT', 200, () => button(minimum, 'Lưu mức tối thiểu').click());
      await expect(minimum).toBeHidden(wait);
      const levels = await read(`/inventory/min-levels?warehouseId=${warehouse.id}`);
      expect(Number(levels.items.find((level) => level.productId === product.id)?.minQuantity)).toBe(4);
    });
    await step('s8-order', async () => {
      await owner.goto(at('/kho/don-dat-hang'));
      await button(owner, 'Tạo nháp').click();
      const form = dialog(owner, 'Tạo nháp đơn đặt hàng');
      await form.getByLabel('Nhà cung cấp', { exact: true }).selectOption(supplier.id);
      await form.getByLabel('Kho nhận', { exact: true }).selectOption(warehouse.id);
      await form.getByLabel('Sản phẩm', { exact: true }).selectOption(product.id);
      await form.getByLabel('Số lượng đặt', { exact: true }).fill('8');
      order = await write(owner, '/inventory/purchase-orders', 'POST', 201, () => button(form, 'Tạo nháp').click());
      await expect(form).toBeHidden(wait);
      await owner.goto(at(`/kho/don-dat-hang?id=${order.id}`));
      await write(owner, `/inventory/purchase-orders/${order.id}/approve`, 'POST', 200,
        () => button(owner, 'Duyệt đơn').click());
      await expect(owner.getByRole('region', { name: 'Chi tiết đơn đặt hàng', exact: true })
        .getByText('Đã duyệt', { exact: true })).toBeVisible(wait);
    });
    await step('s8-receive', async () => {
      await button(owner, 'Nhận hàng').click();
      const form = dialog(owner, 'Nhận hàng');
      await form.getByLabel('Số lượng nhận', { exact: true }).fill('5');
      const received = await doubleSubmit(owner, `/inventory/purchase-orders/${order.id}/receipts`,
        'Xác nhận nhận hàng', 201, ownerToken);
      await expect(form).toBeHidden(wait);
      expect(received.order.status).toBe('partially_received');
      const saved = await read(`/inventory/purchase-orders/${order.id}`);
      expect(saved.status).toBe('partially_received');
      expect(saved.lines).toHaveLength(1);
      expect(Number(saved.lines[0].orderedQuantity)).toBe(8);
      expect(Number(saved.lines[0].receivedQuantity)).toBe(5);
      expect(await balance()).toBe(5);
      await expect(owner.getByRole('region', { name: 'Chi tiết đơn đặt hàng', exact: true })
        .getByText('Nhận một phần', { exact: true })).toBeVisible(wait);
      await button(owner, 'Nhận hàng').click();
      await expect(form.getByRole('list', { name: 'Số lượng còn lại của đơn', exact: true })).toContainText('3.000 ml', wait);
      await button(form, 'Quay lại').click();
      await expect(form).toBeHidden(wait);
      const documents = (await read('/inventory/documents')).items;
      expect(documents).toHaveLength(1);
      expect(documents[0].source).toBe('purchase_receipt');
    });
    await step('s8-extra', async () => {
      ktv = await personPage(browser, contexts);
      ktvToken = await logIn(ktv, at, h.ktv);
      await ktv.goto(at(`/lich-hen?date=${h.date}&id=${h.appointmentId}`));
      const sheet = dialog(ktv, h.serviceName);
      await expect(sheet).toBeVisible(wait);
      const loaded = responseFor(ktv, `/inventory/appointments/${h.appointmentId}/consumption-options`, 'GET');
      await button(sheet, 'Ghi vật tư đã dùng').click();
      const options = await loaded;
      expect(options.status()).toBe(200);
      const data = await options.json();
      expect(data.restrictedToNorm).toBe(true);
      expect(data.norm.map((line) => line.productId)).toEqual([product.id]);
      expect(JSON.stringify(data)).not.toMatch(/"(?:stock|balance|availableQuantity|stockQuantity)"/i);
      for (const lot of data.lots)
        expect(Object.keys(lot).sort()).toEqual(['expiryDate', 'lotCode', 'productId', 'warehouseId']);
      const stockLot = data.lots.find(
        (lot) => lot.warehouseId === warehouse.id && lot.productId === product.id,
      );
      expect(stockLot).toBeDefined();
      const form = dialog(ktv, 'Vật tư dùng cho lịch hẹn');
      await expect(form.getByText(/Định mức: 2/)).toBeVisible(wait);
      await expect(form.getByText(/Tồn kho|Số tồn/)).toHaveCount(0);
      await expect(button(form, 'Thêm vật tư')).toHaveCount(0);
      await form.getByLabel('Kho xuất', { exact: true }).selectOption(warehouse.id);
      await form.getByLabel('Số lượng (ml)', { exact: true }).fill('1');
      await form.getByLabel('Lô', { exact: true }).selectOption(stockLot.lotCode);
      const before = await read(`/appointments/${h.appointmentId}`);
      await doubleSubmit(ktv, `/inventory/appointments/${h.appointmentId}/consumption`, 'Ghi xuất vật tư', 201, ktvToken);
      await expect(form).toBeHidden(wait);
      expect(await balance()).toBe(4);
      expect((await read(`/appointments/${h.appointmentId}`)).version).toBe(before.version);
      expect((await read(`/inventory/appointments/${h.appointmentId}/deduction`, ktvToken)).status).toBe('none');
    });
    await step('s8-complete', async () => {
      const sheet = dialog(ktv, h.serviceName);
      await write(ktv, `/appointments/${h.appointmentId}/complete`, 'POST', 200,
        () => button(sheet, 'Hoàn thành').click());
      await expect(button(sheet, 'Hoàn thành')).toHaveCount(0, wait);
      await expect(sheet.getByText('Hoàn thành', { exact: true }).first()).toBeVisible(wait);
      await expect.poll(async () => (await read(`/inventory/appointments/${h.appointmentId}/deduction`)).status,
        { ...wait, intervals: [250, 500, 1000] }).toBe('deducted');
      await expect.poll(balance, { ...wait, intervals: [250, 500, 1000] }).toBe(2);
      await ktv.reload();
      await expect(dialog(ktv, h.serviceName).getByRole('region', { name: 'Trừ kho', exact: true }))
        .toContainText('Đã trừ kho', wait);
      const documents = (await read('/inventory/documents')).items;
      expect(documents).toHaveLength(3);
      const automatic = documents.filter((d) => d.source === 'auto_deduct' && d.appointmentId === h.appointmentId);
      expect(automatic).toHaveLength(1);
      const extra = documents.filter((d) => d.source === 'manual' && d.appointmentId === h.appointmentId);
      expect(extra).toHaveLength(1);
      const deduction = await read(`/inventory/documents/${automatic[0].id}`);
      expect(deduction.lines).toHaveLength(1);
      expect(deduction.lines[0].productId).toBe(product.id);
      expect(Number(deduction.lines[0].quantity)).toBe(-2);
      const manual = await read(`/inventory/documents/${extra[0].id}`);
      expect(manual.lines).toHaveLength(1);
      expect(Number(manual.lines[0].quantity)).toBe(-1);
      await owner.goto(at(`/kho/ton?warehouseId=${warehouse.id}&productId=${product.id}`));
      const row = owner.getByRole('row').filter({ hasText: product.name });
      await expect(row).toHaveCount(1, wait);
      await expect(row.getByRole('cell', { name: '2 ml', exact: true })).toBeVisible(wait);
      await expect(row.getByRole('cell').filter({ hasText: /^4 ml/ })).toBeVisible(wait);
      await expect(row).toContainText('Dưới mức tối thiểu', wait);
    });
    await step('s8-dashboard', async () => {
      await expect.poll(async () => (await read('/dashboard')).cards.inventory?.lowStock,
        { ...wait, intervals: [250, 500, 1000] }).toBe(1);
      await owner.goto(at('/'));
      await expect(owner.getByText('1 sản phẩm dưới mức tồn tối thiểu', { exact: true })).toBeVisible(wait);
    });
    await step('s8-navigation', async () => {
      const other = await personPage(browser, contexts);
      const otherToken = await logIn(other, at, h.otherKtv);
      for (const suffix of ['consumption-options', 'deduction']) {
        const result = await api(h.host, 'GET', `/inventory/appointments/${h.appointmentId}/${suffix}`, undefined, otherToken);
        expect(result.status).toBe(404);
      }
      await other.goto(at(`/lich-hen?date=${h.date}`));
      await expect(other.getByRole('tabpanel')).toBeVisible(wait);
      await expect(other.getByText('Đang tải lịch hẹn', { exact: true })).toBeHidden(wait);
      await expect(other.getByRole('link').and(other.locator(`[href*="${h.appointmentId}"]`))).toHaveCount(0, wait);
      const sale = await personPage(browser, contexts);
      const saleToken = await logIn(sale, at, h.sale);
      for (const page of [sale, ktv, other]) {
        await page.goto(at('/'));
        await expect(page.getByRole('heading', { name: 'Tổng quan', exact: true })).toBeVisible(wait);
        await expect(page.getByRole('link', { name: 'Sản phẩm & kho', exact: true })).toHaveCount(0);
        await page.goto(at('/kho/san-pham'));
        await expect(page.getByRole('heading', { name: 'Bạn chưa có quyền truy cập', exact: true })).toBeVisible(wait);
        for (const name of ['Sản phẩm', 'Tồn kho', 'Phiếu kho'])
          await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
      }
      for (const token of [saleToken, ktvToken]) {
        const dashboard = await read('/dashboard', token);
        expect(dashboard.cards).not.toHaveProperty('inventory');
        for (const path of ['products', 'balances', 'documents'])
          expect((await api(h.host, 'GET', `/inventory/${path}`, undefined, token)).status).toBe(403);
      }
    });
    await step('s8-walkin', async () => {
      const sold = await api(h.host, 'POST', `/customers/${h.customerId}/packages`,
        { title: 'S8 package', items: [{ serviceId: h.serviceId, sessionsIncluded: 2 }] }, ownerToken);
      expect(sold.status).toBe(201);
      const { id: packageId, items: [{ id: itemId }] } = sold.body;
      // Left by s8-complete; the service norm is 2 ml.
      expect(await balance()).toBe(2);
      await owner.goto(at(`/khach-hang/${h.customerId}`));
      await button(owner, 'Khách đến, dùng dịch vụ').click();
      const form = dialog(owner, 'Khách đến, dùng dịch vụ');
      await form.getByRole('radio', { name: /S8 package/ }).check();
      await form.getByLabel('Người thực hiện', { exact: true }).selectOption(h.otherKtv.userId);
      const walkIn = await write(owner, `/customers/${h.customerId}/walk-in`, 'POST', 200,
        () => button(form, 'Hoàn thành luôn').click());
      await expect(form).toBeHidden(wait);
      await expect.poll(async () => (await read(`/inventory/appointments/${walkIn.id}/deduction`)).status,
        { ...wait, intervals: [250, 500, 1000] }).toBe('deducted');
      await expect.poll(balance, { ...wait, intervals: [250, 500, 1000] }).toBe(0);
      const deducted = (await read('/inventory/documents')).items
        .filter((d) => d.source === 'auto_deduct' && d.appointmentId === walkIn.id);
      expect(deducted).toHaveLength(1);
      const item = (await read(`/customers/${h.customerId}/packages`)).items
        .find((p) => p.id === packageId)?.items.find((i) => i.id === itemId);
      expect(item?.used).toBe(1);
      expect(item?.remaining).toBe(1);
      // The walk-in starts now, which may be a later Vietnam day (UTC+7) than the setup's h.date.
      const walkInDate = new Date(Date.parse(walkIn.startsAt) + 7 * 3_600_000).toISOString().slice(0, 10);
      await owner.goto(at(`/lich-hen?date=${walkInDate}`));
      await expect(owner.locator(`[href*="${walkIn.id}"]`).first()).toContainText('Tại quầy', wait);
      // ktv is not assigned to this walk-in (own scope).
      expect((await api(h.host, 'GET', `/appointments/${walkIn.id}`, undefined, ktvToken)).status).toBe(404);
    });
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    if (h) {
      try { rmSync(join(CONTROL_DIR, 'allow', h.tenantId), { force: true }); }
      catch { console.log('e2e-zalo: S8 cleanup failed (allowlist)'); }
    }
  }
  console.log('e2e-zalo: PASSED');
});

/** Real HTTP through Caddy: Chromium's hostname resolver does not apply to Node requests. */
async function api(host, method, path, body, token, key) {
  const caddy = await lookup('caddy', { family: 4 });
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { host, accept: 'application/json', authorization: `Bearer ${token}` };
  if (method !== 'GET') Object.assign(headers, {
    origin: `http://${host}`, 'sec-fetch-site': 'same-origin',
    'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload ?? '')),
    ...(key ? { 'idempotency-key': key } : {}),
  });
  return new Promise((done, fail) => {
    const req = httpRequest({ host: caddy.address, port: 80, path: `/api${path}`, method, headers, timeout: 15_000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        done({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', () => fail(new Error('HTTP_ERROR')));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
