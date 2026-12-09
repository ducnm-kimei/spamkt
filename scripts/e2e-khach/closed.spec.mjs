// DEV/TEST ONLY (S10-26b): a closed customer app answers alike whatever closed it. The driver
// (apps/api/test/smoke/portal-e2e.ts) opened three tenants (`home` 200) then closed them: `off` (the
// owner switched the app off), `noplan` (plan without the customer app), `suspended` (tenant
// suspended). Every public route answers 404 PORTAL_UNAVAILABLE with the same body, the page shows
// "App của spa chưa mở." and never the spa, the service, a suspension or a plan; tenant A stays open.
// Runs in the Compose `e2e-zalo` image through Caddy; reads the shared handoff (the runner removes it).
// Prints `e2e-khach: ok <step>` or `e2e-khach: FAILED at <step>` only.
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const HANDOFF_DIR = '/zalodata/e2e-khach/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_MS = 120_000; // the first `next dev` compile of a route is slow
const ROOT_DOMAIN = process.env.TENANT_ROOT_DOMAIN?.trim() || 'spa.localhost';
const UNAVAILABLE = 'App của spa chưa mở';
// Nothing may tell a visitor why the app is closed.
const REASON = /tạm ngưng|ngừng|ngưng|đình chỉ|gói|suspend|plan/i;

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

/** Reads tenant A and the three closed tenants from the shared handoff (never removed here). */
function readHandoff() {
  const file = process.env.PORTAL_HANDOFF?.trim() ?? '';
  if (!file || resolve(file) !== file || !file.startsWith(HANDOFF_DIR))
    throw new Error(`PORTAL_HANDOFF must be a file under ${HANDOFF_DIR}`);
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const hostOk = (t) => typeof t?.host === 'string' && t.host.endsWith(`.${ROOT_DOMAIN}`);
    if (!hostOk(data?.a)) throw new Error('bad handoff');
    for (const key of ['off', 'noplan', 'suspended']) {
      const t = data?.closed?.[key];
      const ok =
        hostOk(t) &&
        UUID.test(t?.serviceId ?? '') &&
        UUID.test(t?.branchId ?? '') &&
        typeof t?.spaName === 'string' &&
        typeof t?.serviceName === 'string';
      if (!ok) throw new Error('bad handoff');
    }
    return { a: data.a, closed: data.closed };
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

/** Today in Asia/Ho_Chi_Minh (UTC+7, no DST): a date the slots query schema accepts. */
const today = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);

test('a closed customer app answers alike: switched off, no plan, suspended', async ({ browser }) => {
  test.setTimeout(300_000);
  const { a, closed } = readHandoff();
  const context = await browser.newContext(); // fresh, never logged in
  const page = await context.newPage();

  /** A same-origin fetch from the page (the host resolver applies to the browser only). */
  const api = async (host, path) => {
    if (!page.url().startsWith(`http://${host}/`)) await page.goto(`http://${host}/khach/`);
    return page.evaluate(async (p) => {
      const r = await fetch(p, { credentials: 'omit' });
      return { status: r.status, text: await r.text() };
    }, `/api/portal/public/${path}`);
  };
  const homes = {};

  try {
    for (const [key, name] of [
      ['off', 'closed-off'],
      ['noplan', 'closed-plan'],
      ['suspended', 'closed-suspended'],
    ]) {
      const t = closed[key];
      await step(name, async () => {
        // The tenant gate may cache for up to 60 s: poll slowly (the public API is rate limited per IP).
        await expect
          .poll(async () => (await api(t.host, 'home')).status, {
            timeout: 90_000,
            intervals: [5_000],
          })
          .toBe(404);
        const routes = [
          'home',
          'services',
          `services/${t.serviceId}`,
          `branches/${t.branchId}`,
          `slots?branch=${t.branchId}&service=${t.serviceId}&date=${today()}`,
          'manifest',
        ];
        for (const route of routes) {
          const r = await api(t.host, route);
          expect(r.status).toBe(404);
          const body = JSON.parse(r.text);
          expect(body.code).toBe('PORTAL_UNAVAILABLE');
          expect(r.text).not.toContain(t.spaName);
          if (route === 'home') homes[key] = { status: r.status, body };
        }
      });
    }

    await step('closed-same', async () => {
      const strip = ({ status, body }) => ({
        status,
        rest: Object.fromEntries(
          Object.entries(body).filter(([k]) => k !== 'requestId' && k !== 'instance'),
        ),
      });
      expect(strip(homes.noplan)).toEqual(strip(homes.off));
      expect(strip(homes.suspended)).toEqual(strip(homes.off));
    });

    await step('closed-ui', async () => {
      for (const t of Object.values(closed)) {
        for (const path of ['/khach/', `/khach/dich-vu/${t.serviceId}`]) {
          await page.goto(`http://${t.host}${path}`);
          await expect(page.getByText(UNAVAILABLE).first()).toBeVisible();
          const text = await page.locator('body').innerText();
          expect(text).not.toContain(t.spaName);
          expect(text).not.toContain(t.serviceName);
          expect(text).not.toMatch(REASON);
        }
      }
    });

    await step('closed-edge', async () => {
      // Closing three tenants did not spread: tenant A still serves its public home.
      expect((await api(a.host, 'home')).status).toBe(200);
    });
  } finally {
    await context.close();
  }
});
