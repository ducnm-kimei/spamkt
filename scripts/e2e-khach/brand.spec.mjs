// DEV/TEST ONLY (S23-03c): the brand icons of `make e2e-khach` (scripts/e2e-khach.sh). BRAND_PHASE=before
// records, for two spas, the favicon and the manifest icon of the staff web and of /khach/; after the
// driver changed spa A's logo, BRAND_PHASE=after proves A's icons changed and B's did not. Prints only
// `e2e-khach: ok/FAILED at <step>` (no hrefs, hashes or cookies).
import { lookup } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test as base, expect } from '@playwright/test';

const HANDOFF_DIR = '/zalodata/e2e-khach/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_MS = 120_000; // the first `next dev` compile of a route is slow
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

const PHASE = process.env.BRAND_PHASE;
const BRAND_FILE = () => `${process.env.PORTAL_HANDOFF}.brand`;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Same-origin fetch inside the page: Playwright's request context cannot resolve *.spa.localhost. */
const pageFetch = (page, href) =>
  page.evaluate(async (h) => {
    const res = await fetch(h, { cache: 'no-store' });
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }
    return {
      status: res.status,
      cacheControl: res.headers.get('cache-control') ?? '',
      b64: btoa(bin),
    };
  }, href);
const pageJson = async (page, href) => {
  const res = await pageFetch(page, href);
  if (res.status !== 200) throw new Error('not served');
  return JSON.parse(Buffer.from(res.b64, 'base64').toString('utf8'));
};

/** What each surface of one spa shows right now (fresh context, never logged in). */
async function snap(browser, t) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const bytes = async (href) => {
      const res = await pageFetch(page, href);
      if (res.status !== 200) throw new Error('icon not served');
      return sha(Buffer.from(res.b64, 'base64'));
    };
    const attr = (sel, name) => page.locator(sel).first().getAttribute(name);
    await page.goto(`http://${t.host}/`);
    const staffFaviconHref = await attr('link[rel=icon][sizes="32x32"]', 'href');
    const staffManifestHref = await attr('link[rel=manifest]', 'href');
    const staffTitle = await page.title();
    const staffManifestJson = await pageJson(page, staffManifestHref);
    const staffManifest = await bytes(staffManifestJson.icons[0].src);
    const staffFavicon = await bytes(staffFaviconHref);
    await page.goto(`http://${t.host}/khach/`);
    await expect(page).toHaveTitle(t.spaName);
    const khachTitle = await page.title();
    const khachFaviconHref = await attr('link[rel=icon]', 'href');
    await attr('link[rel=apple-touch-icon]', 'href');
    const khachManifestJson = await pageJson(page, '/api/portal/public/manifest');
    return {
      staffFavicon,
      staffManifest,
      khachFavicon: await bytes(khachFaviconHref),
      khachManifest: await bytes(khachManifestJson.icons[0].src),
      staffFaviconHref,
      staffTitle,
      khachTitle,
    };
  } finally {
    await context.close();
  }
}

const HASHES = ['staffFavicon', 'staffManifest', 'khachFavicon', 'khachManifest'];

test('brand icons of two spas', async ({ browser }) => {
  test.setTimeout(8 * STEP_MS);
  const { a, b } = takeHandoff();
  if (PHASE === 'before') {
    await step('brand-before', async () => {
      const [sa, sb] = [await snap(browser, a), await snap(browser, b)];
      expect(sa.staffTitle).toBe(a.spaName);
      expect(sb.staffTitle).toBe(b.spaName);
      expect(sa.khachTitle).toBe(a.spaName);
      expect(sb.khachTitle).toBe(b.spaName);
      for (const k of HASHES) expect(sa[k]).not.toBe(sb[k]);
      expect(sa.staffManifest).toBe(sa.khachManifest);
      expect(sb.staffManifest).toBe(sb.khachManifest);
      writeFileSync(BRAND_FILE(), JSON.stringify({ a: sa, b: sb }), { mode: 0o600 });
    });
  } else if (PHASE === 'after') {
    await step('brand-after', async () => {
      const before = JSON.parse(readFileSync(BRAND_FILE(), 'utf8'));
      // The web caches brand info for ~15 s: poll, never sleep.
      await expect
        .poll(async () => (await snap(browser, a)).staffFavicon, {
          timeout: 60_000,
          intervals: [1000, 2000, 3000],
        })
        .not.toBe(before.a.staffFavicon);
      const [na, nb] = [await snap(browser, a), await snap(browser, b)];
      for (const k of HASHES) {
        expect(na[k]).not.toBe(before.a[k]);
        expect(nb[k]).toBe(before.b[k]);
      }
      expect(na.staffTitle).toBe(before.a.staffTitle);
      expect(na.khachTitle).toBe(before.a.khachTitle);
      expect(nb.staffTitle).toBe(before.b.staffTitle);
      expect(nb.khachTitle).toBe(before.b.khachTitle);
      // Fetch inside a page on each host: the browser resolver maps spa hosts to Caddy.
      const context = await browser.newContext();
      try {
        const pageOf = async (t) => {
          const page = await context.newPage();
          await page.goto(`http://${t.host}/`);
          return page;
        };
        const pa = await pageOf(a);
        const old = await pageFetch(pa, before.a.staffFaviconHref);
        expect(old.status).toBe(200);
        expect(old.cacheControl).not.toContain('immutable');
        const iconOf = async (page) => {
          const res = await pageFetch(page, '/api/brand/icon/icon-192');
          expect(res.status).toBe(200);
          return sha(Buffer.from(res.b64, 'base64'));
        };
        const pb = await pageOf(b);
        expect(await iconOf(pa)).not.toBe(await iconOf(pb));
      } finally {
        await context.close();
      }
    });
  } else {
    throw new Error('BRAND_PHASE must be before or after');
  }
});
