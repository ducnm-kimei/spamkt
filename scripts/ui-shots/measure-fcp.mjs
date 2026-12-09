// First-contentful-paint probe for the customer app (S10-05g) under an emulated slow 4G phone.
// Runs in the ui-shots container against the worktree stack (Caddy), fake dev tenant only:
//   node /repo/scripts/ui-shots/measure-fcp.mjs --path /khach/ --runs 5 --max-fcp-ms 2000
// Prints exactly one JSON line. Writes no file, no trace, never prints cookies or headers.
// Exit: 0 median FCP under budget, 1 over budget or a run without FCP, 2 page status not 200,
// 3 bad arguments, 4 browser/stack failure.
import { lookup } from 'node:dns/promises';
import { pathToFileURL } from 'node:url';

export const TOOL = 'playwright-chromium 1.56.1';
export const PROFILE = Object.freeze({
  rttMs: 150,
  downKbps: 1600,
  upKbps: 750,
  cpuSlowdown: 4,
  viewport: '390x844',
});
/** Marked by components/public-home.tsx once published content first renders. */
export const CONTENT_MARK = 'khach:home-content';
const CONTENT_TIMEOUT_MS = 10_000;
const DEFAULTS = { path: '/khach/', runs: 5, maxFcpMs: 2000, host: 'demo.spa.localhost' };

function positiveInt(flag, raw, min, max) {
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${flag} needs an integer`);
  const value = Number(raw);
  if (value < min || value > max) throw new Error(`${flag} must be ${min}-${max}`);
  return value;
}

export function parseArgs(argv) {
  const options = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, raw] = [argv[i], argv[i + 1]];
    switch (flag) {
      case '--path':
        if (raw === undefined || !/^\/[\w\-./]*$/.test(raw)) throw new Error('--path must start with /');
        options.path = raw;
        break;
      case '--runs':
        options.runs = positiveInt(flag, raw, 1, 20);
        break;
      case '--max-fcp-ms':
        options.maxFcpMs = positiveInt(flag, raw, 1, 60_000);
        break;
      case '--host':
        if (raw === undefined || !/^[a-z0-9.-]+$/.test(raw)) throw new Error('--host is invalid');
        options.host = raw;
        break;
      default:
        throw new Error('unknown argument');
    }
  }
  return options;
}

export function median(numbers) {
  if (numbers.length === 0) return undefined;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Passes only when every run produced an FCP and the median is strictly under the budget. */
export function verdict({ fcps, max }) {
  if (fcps.length === 0 || !fcps.every((value) => Number.isFinite(value))) {
    return { ok: false, medianFcpMs: undefined };
  }
  const medianFcpMs = median(fcps);
  return { ok: medianFcpMs < max, medianFcpMs };
}

const round = (value) => (value === undefined ? null : Math.round(value));
const finite = (values) => values.filter((value) => Number.isFinite(value));

function recordLcp() {
  globalThis.__khachLcp = null;
  new globalThis.PerformanceObserver((list) => {
    const entries = list.getEntries();
    globalThis.__khachLcp = entries[entries.length - 1].startTime;
  }).observe({ type: 'largest-contentful-paint', buffered: true });
}

async function measureOnce(browser, url) {
  const [width, height] = PROFILE.viewport.split('x').map(Number);
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3,
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: PROFILE.rttMs,
      downloadThroughput: (PROFILE.downKbps * 1024) / 8,
      uploadThroughput: (PROFILE.upKbps * 1024) / 8,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: PROFILE.cpuSlowdown });
    await page.addInitScript(recordLcp);
    const response = await page.goto(url, { waitUntil: 'load' });
    if (response?.status() !== 200) return { status: response?.status() ?? 0 };
    await page
      .waitForFunction((mark) => globalThis.performance.getEntriesByName(mark, 'mark').length > 0, CONTENT_MARK, {
        timeout: CONTENT_TIMEOUT_MS,
      })
      .catch(() => undefined); // A missing mark is reported as null; FCP still decides the verdict.
    const timings = await page.evaluate((mark) => {
      const [fcp] = globalThis.performance.getEntriesByName('first-contentful-paint');
      const [content] = globalThis.performance.getEntriesByName(mark, 'mark');
      return {
        fcp: fcp?.startTime ?? null,
        lcp: globalThis.__khachLcp ?? null,
        content: content?.startTime ?? null,
      };
    }, CONTENT_MARK);
    return { status: 200, ...timings };
  } finally {
    await context.close();
  }
}

export async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`measure-fcp: ${error.message}\n`);
    return 3;
  }
  let browser;
  try {
    const { chromium } = await import('/opt/ui-shots/node_modules/playwright/index.mjs');
    const caddy = await lookup('caddy', { family: 4 });
    browser = await chromium.launch({
      args: [`--host-resolver-rules=MAP ${options.host} ${caddy.address}`, '--no-proxy-server'],
    });
    const url = `http://${options.host}${options.path}`;
    const results = [];
    for (let run = 0; run < options.runs; run += 1) {
      const result = await measureOnce(browser, url);
      if (result.status !== 200) {
        process.stderr.write(`measure-fcp: ${options.path} answered ${result.status}\n`);
        return 2;
      }
      results.push(result);
    }
    const fcps = results.map((result) => result.fcp);
    const { ok, medianFcpMs } = verdict({ fcps, max: options.maxFcpMs });
    process.stdout.write(
      `${JSON.stringify({
        tool: TOOL,
        profile: PROFILE,
        runs: options.runs,
        fcpMs: fcps.map((value) => (value === null ? null : Math.round(value))),
        medianFcpMs: round(medianFcpMs),
        medianLcpMs: round(median(finite(results.map((result) => result.lcp)))),
        medianContentMs: round(median(finite(results.map((result) => result.content)))),
      })}\n`,
    );
    return ok ? 0 : 1;
  } catch {
    // Browser or DNS errors may carry request details: report a fixed reason only.
    process.stderr.write('measure-fcp: browser or stack unavailable\n');
    return 4;
  } finally {
    await browser?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
