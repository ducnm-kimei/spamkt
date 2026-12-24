// Local fake dev data only. No traces, storage state, console messages or raw errors are persisted.
// Image fonts differ from the user's machine; these are visual comparisons, not pixel assertions.
import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { parseArgs, planShots, routes } from '../../apps/web/tooling/ui-shots-plan.mjs';

import { bookingFixture, inboxFixture } from '../../apps/web/tooling/ui-shots-fixtures.mjs';
import {
  APPOINTMENTS_FIXTURE_PATTERNS,
  appointmentsFixture,
} from '../../apps/web/tooling/ui-shots-appointments-fixtures.mjs';
import {
  SCHEDULE_FIXTURE_PATTERNS,
  scheduleFixture,
} from '../../apps/web/tooling/ui-shots-schedule-fixtures.mjs';
import {
  SETTINGS_FIXTURE_PATTERNS,
  settingsFixture,
} from '../../apps/web/tooling/ui-shots-settings-fixtures.mjs';

import {
  OVERVIEW_FIXTURE_PATTERNS,
  overviewFixture,
} from '../../apps/web/tooling/ui-shots-overview-fixtures.mjs';
import {
  SHIFTS_FIXTURE_PATTERNS,
  shiftsFixture,
} from '../../apps/web/tooling/ui-shots-shifts-fixtures.mjs';
import {
  CAMPAIGN_FIXTURE_PATTERNS,
  campaignFixture,
} from '../../apps/web/tooling/ui-shots-campaign-fixtures.mjs';
import {
  PORTAL_SETTINGS_FIXTURE_PATTERNS,
  portalSettingsFixture,
} from '../../apps/web/tooling/ui-shots-portal-settings-fixtures.mjs';
import {
  STAFF_FIXTURE_PATTERNS,
  staffFixture,
} from '../../apps/web/tooling/ui-shots-staff-fixtures.mjs';
import {
  PLATFORM_FIXTURE_PATTERNS,
  platformFixture,
} from '../../apps/web/tooling/ui-shots-platform-fixtures.mjs';

import {
  CONSUMPTION_FIXTURE_PATTERNS,
  appointmentConsumptionFixture,
  MY_DAY_CONSUMPTION_FIXTURE_PATTERNS,
  myDayConsumptionFixture,
} from '../../apps/web/tooling/ui-shots-appointment-consumption-fixtures.mjs';
import {
  CUSTOMER_FIXTURE_PATTERNS,
  customersFixture,
} from '../../apps/web/tooling/ui-shots-customers-fixtures.mjs';
import {
  WALK_IN_FIXTURE_PATTERNS,
  walkInFixture,
} from '../../apps/web/tooling/ui-shots-walk-in-fixtures.mjs';
import {
  RETAIL_FIXTURE_PATTERNS,
  retailFixture,
} from '../../apps/web/tooling/ui-shots-retail-fixtures.mjs';
import {
  PORTAL_PUBLIC_FIXTURE_PATTERNS,
  portalPublicFixture,
} from '../../apps/web/tooling/ui-shots-portal-public-fixtures.mjs';
import {
  PORTAL_ME_FIXTURE_PATTERNS,
  portalMeFixture,
} from '../../apps/web/tooling/ui-shots-portal-me-fixtures.mjs';

const env = process.env;
const SETTLE_MS = 300;
const productOrigin = 'http://demo.spa.localhost';
const platformOrigin = 'http://admin.spa.localhost';
const demoOrigin = 'http://127.0.0.1:4173';
const seedTenant = '0199f000-0000-7000-8000-00000000d001';
const instruction =
  'Run make up, make migrate, then SEED_ALLOW=dev make seed (see README first-time activation).';
const portalSettingsEntry = (variant) => ({
  patterns: PORTAL_SETTINGS_FIXTURE_PATTERNS,
  handler: (url, method) => portalSettingsFixture(variant, url.pathname + url.search, method),
});
const fixtures = {
  portalSettingsA: portalSettingsEntry('brandA'),
  portalSettingsB: portalSettingsEntry('brandB'),
  portalSettingsEmpty: portalSettingsEntry('empty'),
  portalSettingsError: portalSettingsEntry('error'),
  inbox: {
    patterns: [
      '**/api/conversations**',
      '**/api/messages/**',
      '**/api/channel-accounts/status**',
      '**/api/customers/*/appointments**',
      '**/api/customers/*/portal**',
    ],
    handler: (url, method) => inboxFixture(url.pathname + url.search, method, Date.now()),
  },
  booking: {
    patterns: ['**/api/public/booking/**'],
    handler: (url, method) => bookingFixture(url.pathname + url.search, method),
  },
  appointments: {
    patterns: APPOINTMENTS_FIXTURE_PATTERNS,
    handler: (url, method) => appointmentsFixture(url.pathname + url.search, method),
  },
  appointmentConsumption: {
    patterns: CONSUMPTION_FIXTURE_PATTERNS,
    handler: (url, method) => appointmentConsumptionFixture(url.pathname + url.search, method),
  },
  myDayConsumption: {
    patterns: MY_DAY_CONSUMPTION_FIXTURE_PATTERNS,
    handler: (url, method) => myDayConsumptionFixture(url.pathname + url.search, method),
  },
  schedule: {
    patterns: SCHEDULE_FIXTURE_PATTERNS,
    handler: (url, method) => scheduleFixture(url.pathname + url.search, method),
  },
  settings: {
    patterns: SETTINGS_FIXTURE_PATTERNS,
    handler: (url, method) => settingsFixture(url.pathname + url.search, method),
  },
  overview: {
    patterns: OVERVIEW_FIXTURE_PATTERNS,
    handler: (url, method) => overviewFixture(url.pathname + url.search, method),
  },
  shifts: {
    patterns: SHIFTS_FIXTURE_PATTERNS,
    handler: (url, method) => shiftsFixture(url.pathname + url.search, method),
  },
  campaign: {
    patterns: CAMPAIGN_FIXTURE_PATTERNS,
    handler: (url, method, body) => campaignFixture(url.pathname + url.search, method, body),
  },
  customers: {
    patterns: CUSTOMER_FIXTURE_PATTERNS,
    handler: (url, method) => customersFixture(url.pathname + url.search, method),
  },
  walkIn: {
    patterns: WALK_IN_FIXTURE_PATTERNS,
    handler: (url, method) => walkInFixture(url.pathname + url.search, method),
  },
  retail: {
    patterns: RETAIL_FIXTURE_PATTERNS,
    handler: (url, method, body) => retailFixture(url.pathname + url.search, method, body),
  },
  staffDetail: {
    patterns: STAFF_FIXTURE_PATTERNS,
    handler: (url, method) => staffFixture(url.pathname + url.search, method),
  },
  platform: {
    patterns: PLATFORM_FIXTURE_PATTERNS,
    handler: (url, method) => platformFixture(url.pathname + url.search, method),
  },
  portalMeGuest: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('guest', url.pathname + url.search, method, body),
  },
  portalMeBook: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('book', url.pathname + url.search, method, body),
  },
  portalMeTaken: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('taken', url.pathname + url.search, method, body),
  },
  portalMeEmpty: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('empty', url.pathname + url.search, method, body),
  },
  portalMeAccount: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('account', url.pathname + url.search, method, body),
  },
  portalMeHome: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('home', url.pathname + url.search, method, body),
  },
  portalMeHomePhase2: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('homePhase2', url.pathname + url.search, method, body),
  },
  portalMeAccountPhase2: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('accountPhase2', url.pathname + url.search, method, body),
  },
  portalMeTreatments: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('treatments', url.pathname + url.search, method, body),
  },
  portalMeConsent: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('consent', url.pathname + url.search, method, body),
  },
  portalMeClinicalLocked: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('clinicalLocked', url.pathname + url.search, method, body),
  },
  portalMeClinical: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('clinical', url.pathname + url.search, method, body),
  },
  portalMeTreatmentsEmpty: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('treatmentsEmpty', url.pathname + url.search, method, body),
  },
  portalMeTreatmentsError: {
    patterns: PORTAL_ME_FIXTURE_PATTERNS,
    handler: (url, method, body) =>
      portalMeFixture('treatmentsError', url.pathname + url.search, method, body),
  },
  portalBrandA: {
    patterns: PORTAL_PUBLIC_FIXTURE_PATTERNS,
    handler: (url, method) => portalPublicFixture('brandA', url.pathname + url.search, method),
  },
  portalBrandB: {
    patterns: PORTAL_PUBLIC_FIXTURE_PATTERNS,
    handler: (url, method) => portalPublicFixture('brandB', url.pathname + url.search, method),
  },
  portalEmpty: {
    patterns: PORTAL_PUBLIC_FIXTURE_PATTERNS,
    handler: (url, method) => portalPublicFixture('empty', url.pathname + url.search, method),
  },
  portalError: {
    patterns: PORTAL_PUBLIC_FIXTURE_PATTERNS,
    handler: (url, method) => portalPublicFixture('error', url.pathname + url.search, method),
  },
  portalOff: {
    patterns: PORTAL_PUBLIC_FIXTURE_PATTERNS,
    handler: (url, method) => portalPublicFixture('off', url.pathname + url.search, method),
  },
};

// Allow tenant lookup/cache warmup before declaring the fake dev tenant unavailable.
async function checkStack() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const valid = await new Promise((accept) => {
      const request = get(
        'http://caddy/readyz',
        { headers: { Host: 'demo.spa.localhost' } },
        (response) => {
          response.resume();
          accept(
            response.statusCode === 200 && response.headers['x-debug-tenant-id'] === seedTenant,
          );
        },
      );
      request.setTimeout(10000, () => request.destroy());
      request.on('error', () => accept(false));
    });
    if (valid) return;
    if (attempt < 4) await delay(500);
  }
  throw new Error(instruction);
}

async function serveDemo(temp) {
  const demo = join(temp, 'demo');
  await cp('/repo/docs/design/demo', demo, {
    recursive: true,
    filter: (source) => !['node_modules', 'dist', '.git'].includes(source.split(sep).at(-1)),
  });
  // Installation is the only network operation beyond the local dev stack; never copy host binaries.
  for (const args of [
    ['ci', '--no-audit', '--no-fund'],
    ['run', 'build'],
  ]) {
    execFileSync('npm', args, { cwd: demo, stdio: 'pipe', timeout: 300000 });
  }
  const dist = join(demo, 'dist');
  const types = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
  };
  const server = createServer(async (request, response) => {
    try {
      const path = resolve(
        dist,
        '.' + decodeURIComponent(new URL(request.url, demoOrigin).pathname),
      );
      if (path !== dist && !path.startsWith(dist + sep)) {
        response.writeHead(403).end();
        return;
      }
      const file = path === dist ? join(dist, 'index.html') : path;
      response.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
      response.end(await readFile(file));
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(4173, '127.0.0.1', accept);
  });
  return server;
}

async function capture(browser, shot, out) {
  const route = routes.find(({ id }) => id === shot.id);
  const origin =
    shot.side === 'product'
      ? route.host === 'platform'
        ? platformOrigin
        : productOrigin
      : demoOrigin;
  const context = await browser.newContext({
    viewport: { width: shot.width, height: 900 },
    colorScheme: shot.mode,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  try {
    // Block all origins other than this side's local server, including redirects and third-party assets.
    await context.route('**/*', (request) => {
      if (new URL(request.request().url()).origin === origin) return request.continue();
      return request.abort();
    });
    await context.routeWebSocket('**/*', (socket) => {
      const url = new URL(socket.url());
      if (
        url.protocol === 'ws:' &&
        url.hostname === new URL(origin).hostname &&
        (!url.port || url.port === new URL(origin).port)
      )
        socket.connectToServer();
      else socket.close();
    });
    await context.addInitScript(({ key, mode }) => globalThis.localStorage.setItem(key, mode), {
      key: shot.side === 'product' ? 'spamkt-theme' : 'spamkt-demo-theme',
      mode: shot.mode,
    });
    if (shot.side === 'product') {
      // Keep blocked-notification onboarding out of product screenshots.
      await context.addInitScript(() =>
        globalThis.localStorage.setItem('spamkt.push.onboarding', 'later'),
      );
    }
    const page = await context.newPage();
    if (route.fixture && shot.side === 'product') {
      const fixture = fixtures[route.fixture];
      for (const pattern of fixture.patterns) {
        await page.route(pattern, async (intercept) => {
          const request = intercept.request();
          const url = new URL(request.url());
          // Page handlers take precedence over the context origin guard.
          if (url.origin !== origin) return intercept.abort();
          let body = null;
          if (request.postData()) {
            try {
              body = request.postDataJSON();
            } catch {
              body = null;
            }
          }
          const result = fixture.handler(url, request.method(), body);
          await intercept.fulfill({
            status: result?.status ?? 404,
            contentType: 'application/json',
            body: JSON.stringify(result?.body ?? { code: 'UI_SHOTS_NOT_FOUND' }),
          });
        });
      }
    }
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(60000);
    if (shot.side === 'product' && route.auth === 'tenant') {
      await page.goto(`${origin}/dang-nhap`, { waitUntil: 'networkidle' });
      await page.locator('input[autocomplete="username"]').fill(env.UI_SHOTS_EMAIL);
      await page.locator('input[autocomplete="current-password"]').fill(env.UI_SHOTS_PASSWORD);
      await page.locator('button[type="submit"]').click();
      await page.waitForURL((url) => url.origin === origin && url.pathname !== '/dang-nhap');
    }
    if (shot.side === 'demo' && route.auth === 'tenant') {
      await page.goto(`${origin}/#/login`, { waitUntil: 'networkidle' });
      await page.locator('button[type="submit"]').click();
      await page.waitForURL(`${origin}/#/`);
    }
    const target = origin + (shot.side === 'product' ? route.productPath : '/' + route.demoHash);
    const response = await page.goto(target, { waitUntil: 'networkidle' });
    if (response && !response.ok()) throw new Error('navigation failed');
    if (shot.side === 'product') {
      const expected = new URL(route.productPath, origin);
      const actual = new URL(page.url());
      if (actual.pathname + actual.search !== expected.pathname + expected.search)
        throw new Error('unexpected redirect');
    }
    if (shot.side === 'demo' && new URL(page.url()).hash !== route.demoHash)
      throw new Error('unexpected redirect');
    // Keep the step loop and following marker unchanged for the runner test.
    // prettier-ignore
    for (const step of route.steps ?? []) {
      if (step.side !== 'both' && step.side !== shot.side) continue;
      if (step.maxWidth !== undefined && step.maxWidth < shot.width) continue;
      if (step.fill !== undefined) await page.locator(step.selector).first().fill(step.fill);
      else if (step.selector) await page.locator(step.selector).first().click();
      else await page.getByRole(step.role, { name: new RegExp(step.name) }).first().click();
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(SETTLE_MS);
    }
    // The demo login ships fake filled credentials: remove them from comparison images too.
    if (shot.side === 'demo' && shot.id === 'login') {
      await page.locator('input[autocomplete="current-password"]').fill('');
    }
    if (route.waitFor !== undefined) await page.locator(route.waitFor).first().waitFor();
    await page.addStyleTag({
      content:
        '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}',
    });
    await page.evaluate(() => globalThis.document.fonts.ready);
    await page.waitForLoadState('networkidle');
    await mkdir(dirname(join(out, shot.file)), { recursive: true });
    await page.screenshot({ path: join(out, shot.file), animations: 'disabled', fullPage: true });
  } finally {
    await context.close();
  }
}

function comparison(results) {
  const groups = new Map();
  for (const shot of results) {
    const key = `${shot.id} / ${shot.width} / ${shot.mode}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(shot);
  }
  // Every interpolated value comes from the validated planner or fixed status strings, never a URL/error/env.
  return (
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>UI shots</title>' +
    '<style>body{font:16px system-ui}table{width:100%;table-layout:fixed}td{vertical-align:top}img{width:100%;height:auto}</style>' +
    '<h1>UI shots</h1><p>Image fonts differ from your machine. Compare visually.</p>' +
    [...groups]
      .map(
        ([key, shots]) =>
          `<section><h2>${key}</h2><table><thead><tr><th>Product</th><th>Demo</th></tr></thead><tbody><tr>${[
            'product',
            'demo',
          ]
            .map((side) => {
              const shot = shots.find((item) => item.side === side);
              const route = routes.find(({ id }) => id === shots[0].id);
              const note =
                side === 'demo' && route?.demoHash === null
                  ? 'không có trong demo'
                  : 'not selected';
              return `<td>${shot?.status === 'captured' ? `<a href="${shot.file}"><img alt="${key} ${side}" src="${shot.file}"></a>` : (shot?.skipped ?? shot?.reason ?? note)}</td>`;
            })
            .join('')}</tr></tbody></table></section>`,
      )
      .join('') +
    '</html>'
  );
}

let browser;
let server;
let temp;
let parsing = true;
try {
  const options = parseArgs(process.argv.slice(2), env);
  const shots = planShots(options);
  parsing = false;
  const { chromium } = await import('/opt/ui-shots/node_modules/playwright/index.mjs');
  const out = resolve(
    '/repo',
    options.out ?? `.ui-shots/${new Date().toISOString().replace(/[:.]/g, '-')}`,
  );
  await mkdir(out, { recursive: true });
  if (shots.some((shot) => shot.side === 'product' && !shot.skipped)) await checkStack();
  temp = await mkdtemp(join(tmpdir(), 'ui-shots-'));
  let demoFailed = false;
  if (shots.some((shot) => shot.side === 'demo')) {
    try {
      server = await serveDemo(temp);
    } catch {
      // npm/build errors may contain arbitrary output: persist a fixed reason, keep product shots.
      demoFailed = true;
      process.exitCode = 1;
    }
  }
  const caddy = await lookup('caddy', { family: 4 });
  browser = await chromium.launch({
    args: [
      `--host-resolver-rules=MAP demo.spa.localhost ${caddy.address},MAP admin.spa.localhost ${caddy.address}`,
      '--no-proxy-server',
    ],
  });
  const results = [];
  for (const shot of shots) {
    if (shot.skipped) {
      results.push({ ...shot, status: 'skipped' });
      continue;
    }
    if (shot.side === 'demo' && demoFailed) {
      results.push({
        ...shot,
        status: 'failed',
        reason: 'demo setup failed (install, build or serve)',
      });
      continue;
    }
    try {
      await capture(browser, shot, out);
      results.push({ ...shot, status: 'captured' });
    } catch {
      results.push({
        ...shot,
        status: 'failed',
        reason: 'capture failed (navigation, authentication or local stack)',
      });
      process.exitCode = 1;
    }
  }
  await writeFile(join(out, 'report.json'), JSON.stringify({ routes, results }, null, 2) + '\n');
  await writeFile(join(out, 'index.html'), comparison(results));
  console.log(
    `ui-shots: ${results.filter((shot) => shot.status === 'captured').length} captured, ${results.filter((shot) => shot.status === 'skipped').length} skipped, ${results.filter((shot) => shot.status === 'failed').length} failed`,
  );
} catch (error) {
  if (parsing && error instanceof Error) {
    // Only planner diagnostics are safe to print; redact the env password again as defence in depth.
    const message = env.UI_SHOTS_PASSWORD
      ? error.message.split(env.UI_SHOTS_PASSWORD).join('[redacted]')
      : error.message;
    console.error(`ui-shots: ${message}`);
  } else {
    // Never print Playwright errors: call logs may contain filled values, URLs or cookies.
    console.error(`ui-shots: failed. Check local stack and demo package downloads. ${instruction}`);
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server) await new Promise((accept) => server.close(accept));
  if (temp) await rm(temp, { recursive: true, force: true });
}
