// DEV/TEST ONLY (S10-26a): the browser e2e of `make e2e-khach` (scripts/e2e-khach.sh). Runs in the
// Compose `e2e-zalo` image against THIS project's stack through Caddy; no login anywhere. The tools
// driver (apps/api/test/smoke/portal-e2e.ts) made tenants A and B and left a handoff file (ids, host,
// display names; no secret) shared with sw.spec.mjs and closed.spec.mjs: only the runner removes it. Each group prints `e2e-khach: ok <step>` or
// `e2e-khach: FAILED at <step>` (never raw Playwright errors, page text or cookies).
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const HANDOFF_DIR = '/zalodata/e2e-khach/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_MS = 120_000; // the first `next dev` compile of a route is slow
const ROOT_DOMAIN = process.env.TENANT_ROOT_DOMAIN?.trim() || 'spa.localhost';
const HIDDEN_PREFIX = 'Dich vu an';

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

/** Reads the driver's handoff (the runner's EXIT trap removes it after every spec ran). */
function takeHandoff() {
  const file = process.env.PORTAL_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error(`PORTAL_HANDOFF must be a file under ${HANDOFF_DIR}`);
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    for (const t of [data?.a, data?.b]) {
      const ok =
        UUID.test(t?.tenantId ?? '') &&
        UUID.test(t?.branchId ?? '') &&
        UUID.test(t?.serviceId ?? '') &&
        typeof t?.host === 'string' &&
        t.host.endsWith(`.${ROOT_DOMAIN}`) &&
        typeof t?.spaName === 'string' &&
        typeof t?.serviceName === 'string';
      if (!ok) throw new Error('bad handoff');
    }
    if (!UUID.test(data.a.hiddenServiceId ?? '')) throw new Error('bad handoff');
    return data;
  } catch {
    throw new Error('e2e-khach: unreadable or invalid handoff');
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

test('the public customer app: deep links, tenant isolation, spoofed tenant hints', async ({ browser }) => {
  test.setTimeout(8 * STEP_MS);
  const { a, b } = takeHandoff();
  const at = (t, path) => `http://${t.host}${path}`;
  const context = await browser.newContext(); // fresh, never logged in
  const page = await context.newPage();

  /** A same-origin fetch from the page (the host resolver applies to the browser only). */
  const api = async (t, path, headers = {}) => {
    if (!page.url().startsWith(`http://${t.host}/`)) await page.goto(at(t, '/khach/'));
    return page.evaluate(
      async ([p, h]) => {
        const r = await fetch(p, { headers: h, credentials: 'omit' });
        const text = await r.text();
        return { status: r.status, text };
      },
      [`/api/portal/public/${path}`, headers],
    );
  };
  const json = (r) => JSON.parse(r.text);

  try {
    await step('public', async () => {
      const resp = await page.goto(at(a, '/khach/'));
      expect(resp.status()).toBeLessThan(400);
      await expect(page.getByText(a.spaName).first()).toBeVisible();
      await expect(page.getByText(a.serviceName).first()).toBeVisible();
      await expect(page.getByText(HIDDEN_PREFIX)).toHaveCount(0);
      expect(new URL(page.url()).pathname).not.toMatch(/dang-nhap|login/);
      const names = (await context.cookies()).map((c) => c.name);
      expect(names).not.toContain('spa_portal');
      expect(names).not.toContain('spa_refresh');
    });

    await step('deeplink', async () => {
      const branch = json(await api(a, `branches/${a.branchId}`));
      for (const [path, name] of [
        [`/khach/dich-vu/${a.serviceId}`, a.serviceName],
        [`/khach/co-so/${a.branchId}`, branch.name],
      ]) {
        const resp = await page.goto(at(a, path));
        expect(resp.status()).toBeLessThan(400);
        await expect(page.getByText(name).first()).toBeVisible();
        const again = await page.reload();
        expect(again.status()).toBeLessThan(400);
        await expect(page.getByText(name).first()).toBeVisible();
      }
      expect((await api(a, `services/${a.hiddenServiceId}`)).status).toBe(404);
    });

    await step('isolation', async () => {
      expect((await api(b, `services/${a.serviceId}`)).status).toBe(404);
      expect((await api(b, `branches/${a.branchId}`)).status).toBe(404);
      // The page is a client component: wait for its own API call (404 for tenant B) and the not-found
      // state before reading, or the check would run on the loading skeleton and always pass.
      const lookup = page.waitForResponse(
        (r) => r.url().includes(`/api/portal/public/services/${a.serviceId}`),
      );
      await page.goto(at(b, `/khach/dich-vu/${a.serviceId}`));
      expect((await lookup).status()).toBe(404);
      await expect(page.locator('section.khach-card[role="status"]')).toBeVisible();
      const text = await page.locator('body').innerText();
      expect(text).not.toContain(a.serviceName);
      expect(text).not.toContain(a.spaName);
      const list = await api(b, 'services');
      expect(list.status).toBe(200);
      expect(list.text).toContain(b.serviceName);
      expect(list.text).not.toContain(a.serviceId);
      expect(list.text).not.toContain(a.serviceName);
    });

    await step('spoof', async () => {
      const home = await api(
        a,
        `home?spaId=${b.tenantId}&tenantId=${b.tenantId}`,
        { 'x-tenant-id': b.tenantId },
      );
      expect(home.status).toBe(200);
      expect(json(home).spa.displayName).toBe(a.spaName);
      expect(home.text).not.toContain(b.spaName);
      expect((await api(a, `services/${b.serviceId}?spaId=${b.tenantId}`)).status).toBe(404);
      await page.goto(at(a, `/khach/?spaId=${b.tenantId}`));
      await expect(page.getByText(a.spaName).first()).toBeVisible();
      await expect(page.getByText(b.spaName)).toHaveCount(0);
    });

    await step('no-leak', async () => {
      for (const path of ['home', 'services', 'branches']) {
        const r = await api(a, path);
        expect(r.status).toBe(200);
        expect(r.text).not.toContain(a.tenantId);
        for (const key of ['tenantId', 'staff', 'resources'])
          expect(r.text).not.toContain(`"${key}"`);
      }
    });
  } finally {
    await context.close();
  }
});
