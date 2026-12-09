// DEV/TEST ONLY (S10-26b): the staff service worker (/sw.js, scope /) and the customer one
// (/khach/sw.js, scope /khach/) live side by side on one tenant host, installed in either order. Runs in
// the Compose `e2e-zalo` image against THIS project's stack through Caddy (scripts/e2e-khach.sh); reads
// tenant A from the driver's handoff (the runner removes it). Each test uses a fresh context; no login
// (the staff page is /dang-nhap). Prints `e2e-khach: ok <step>` or `e2e-khach: FAILED at <step>` only.
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const HANDOFF_DIR = '/zalodata/e2e-khach/';
const STEP_MS = 120_000; // the first `next dev` compile of a route is slow
const ROOT_DOMAIN = process.env.TENANT_ROOT_DOMAIN?.trim() || 'spa.localhost';
const STAFF_SW = '/sw.js';
const CUSTOMER_SW = '/khach/sw.js';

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

/** Tenant A's host from the shared handoff (never removed here). */
function hostOfA() {
  const file = process.env.PORTAL_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error(`PORTAL_HANDOFF must be a file under ${HANDOFF_DIR}`);
  let host;
  try {
    host = JSON.parse(readFileSync(file, 'utf8'))?.a?.host;
  } catch {
    host = undefined;
  }
  if (typeof host !== 'string' || !host.endsWith(`.${ROOT_DOMAIN}`))
    throw new Error('e2e-khach: unreadable or invalid handoff');
  return host;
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

const pathOf = (url) => (url ? new URL(url).pathname : null);

/** Path of the script controlling the page (null when uncontrolled). */
const controllerOf = async (page) =>
  pathOf(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null));

/** "Install": open the page, wait for the worker of its scope to be active, reload, then the page
 * must be controlled by `script` (the workers do not claim the first load in every case). */
async function install(page, url, script) {
  const resp = await page.goto(url);
  expect(resp.status()).toBeLessThan(400);
  expect(await page.evaluate(() => globalThis.isSecureContext)).toBe(true);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  // `ready` resolves for any matching registration (the staff one matches /khach/ too): wait for the
  // registration that owns this URL (longest scope) to have `script` active.
  await expect
    .poll(
      async () =>
        pathOf(
          await page.evaluate(async () => {
            const r = await navigator.serviceWorker.getRegistration(globalThis.location.href);
            return r?.active?.scriptURL ?? null;
          }),
        ),
      { timeout: STEP_MS },
    )
    .toBe(script);
  await page.reload();
  await expect.poll(() => controllerOf(page), { timeout: STEP_MS }).toBe(script);
  return resp;
}

/** Every cache with the URL paths it holds. */
const cacheMap = (page) =>
  page.evaluate(async () => {
    const out = [];
    for (const name of await globalThis.caches.keys()) {
      const keys = await (await globalThis.caches.open(name)).keys();
      out.push({ name, paths: keys.map((r) => new URL(r.url).pathname) });
    }
    return out;
  });

/** Exactly the two scopes, and caches kept apart: staff caches never hold /khach*, the customer
 * caches are filled, and no cache holds an API reply. */
async function checkSideBySide(page, host) {
  const scopes = await page.evaluate(async () =>
    (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope).sort(),
  );
  expect(scopes).toEqual([`http://${host}/`, `http://${host}/khach/`]);
  const all = await cacheMap(page);
  const staff = all.filter((c) => !c.name.startsWith('khach-'));
  const customer = all.filter((c) => c.name.startsWith('khach-'));
  expect(staff.length).toBeGreaterThan(0);
  for (const c of staff) for (const p of c.paths) expect(p.startsWith('/khach')).toBe(false);
  expect(customer.reduce((n, c) => n + c.paths.length, 0)).toBeGreaterThan(0);
  for (const c of all) for (const p of c.paths) expect(p.includes('/api/')).toBe(false);
  return customer;
}

test('staff worker first, then the customer worker', async ({ browser }) => {
  test.setTimeout(8 * STEP_MS);
  const host = hostOfA();
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await step('sw-staff-first', async () => {
      await install(page, `http://${host}/dang-nhap`, STAFF_SW);
      // The staff worker (scope /) must leave /khach/ to the network on the first visit.
      const first = await install(page, `http://${host}/khach/`, CUSTOMER_SW);
      expect(first.fromServiceWorker()).toBe(false);
      await page.goto(`http://${host}/dang-nhap`);
      await expect.poll(() => controllerOf(page), { timeout: STEP_MS }).toBe(STAFF_SW);
      await checkSideBySide(page, host);
    });
  } finally {
    await context.close();
  }
});

test('customer worker first, then the staff worker', async ({ browser }) => {
  test.setTimeout(8 * STEP_MS);
  const host = hostOfA();
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await step('sw-customer-first', async () => {
      await install(page, `http://${host}/khach/`, CUSTOMER_SW);
      const before = (await cacheMap(page)).filter((c) => c.name.startsWith('khach-'));
      expect(before.length).toBeGreaterThan(0);
      await install(page, `http://${host}/dang-nhap`, STAFF_SW);
      await page.goto(`http://${host}/khach/`);
      await expect.poll(() => controllerOf(page), { timeout: STEP_MS }).toBe(CUSTOMER_SW);
      const after = await checkSideBySide(page, host);
      // Installing the staff worker removed no customer cache nor any of its entries.
      for (const c of before) {
        const kept = after.find((x) => x.name === c.name);
        expect(kept).toBeTruthy();
        for (const p of c.paths) expect(kept.paths).toContain(p);
      }
    });
  } finally {
    await context.close();
  }
});
