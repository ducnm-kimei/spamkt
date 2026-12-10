import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from 'next/constants.js';
import { afterAll, expect, it, vi } from 'vitest';
import config from '../next.config.mjs';
import {
  SW_FILE,
  SW_PUBLIC_PATH,
  SW_URL,
  buildServiceWorker,
  shellManifest,
} from '../tooling/build-sw.mjs';

const buildSw = vi.hoisted(() => ({ fromConfig: vi.fn() }));
vi.mock('../tooling/build-sw.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tooling/build-sw.mjs')>();
  return {
    ...actual,
    buildServiceWorker: (options?: Parameters<typeof actual.buildServiceWorker>[0]) =>
      options?.outFile ? actual.buildServiceWorker(options) : buildSw.fromConfig(options),
  };
});
const temp = mkdtempSync(join(tmpdir(), 'khach-sw-'));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
function fixture(name: string) {
  const publicDir = join(temp, name, 'public');
  mkdirSync(join(publicDir, 'icons'), { recursive: true });
  mkdirSync(join(publicDir, 'dist'), { recursive: true });
  for (const file of ['offline.html', 'icons/icon-192.png', 'icons/icon-512.png'])
    copyFileSync(new URL(`../public/${file}`, import.meta.url), join(publicDir, file));
  writeFileSync(join(publicDir, 'dist/sw.js'), 'old');
  writeFileSync(join(publicDir, 'data.json'), 'private');
  return { publicDir, outFile: join(temp, name, 'output/sw.js') };
}
it.each(['development', 'production'] as const)(
  'builds an isolated %s shell and replaces injected globals',
  async (mode) => {
    const dirs = fixture(mode);
    const { shell, build, code } = await buildServiceWorker({ ...dirs, mode });
    expect(shell).toEqual(shellManifest(dirs.publicDir));
    expect(shell.map(({ url }) => url)).toEqual([
      '/khach/icons/icon-192.png',
      '/khach/icons/icon-512.png',
      '/khach/offline.html',
    ]);
    for (const entry of shell) {
      const file = join(dirs.publicDir, entry.url.slice('/khach/'.length));
      expect(entry.revision).toBe(
        createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 32),
      );
    }
    expect(build).toBe(
      createHash('sha256').update(JSON.stringify(shell)).digest('hex').slice(0, 12),
    );
    // skipWaiting is allowed only behind the SKIP_WAITING message (S10-05g); service-worker.test.ts
    // checks install never calls it.
    expect(code).not.toMatch(/(?<!define:)self\.__KHACH_(?:SHELL|BUILD)__|workbox|importScripts/);
    expect(code.match(/skipWaiting\(/g)).toHaveLength(1);
    expect(code).toContain('/khach/offline.html');
    expect(readFileSync(dirs.outFile, 'utf8')).toBe(code);
    const again = await buildServiceWorker({ ...dirs, mode });
    expect(again.code).toBe(code);
    writeFileSync(join(dirs.publicDir, 'offline.html'), '<title>changed</title>');
    expect((await buildServiceWorker({ ...dirs, mode })).build).not.toBe(build);
  },
);
it('serves the stable worker URL with revalidation, letting Next apply basePath', async () => {
  const result = await config('phase-test');
  expect(SW_URL).toBe('/sw.js');
  expect(SW_PUBLIC_PATH).toBe('/dist/sw.js');
  expect(SW_FILE).toBe('public/dist/sw.js');
  expect(await result.rewrites?.()).toEqual({
    beforeFiles: [{ source: SW_URL, destination: SW_PUBLIC_PATH }],
  });
  expect(await result.headers?.()).toContainEqual({
    source: SW_URL,
    headers: [
      { key: 'Cache-Control', value: 'no-cache, max-age=0, must-revalidate' },
      { key: 'Content-Type', value: 'text/javascript; charset=utf-8' },
      { key: 'Content-Security-Policy', value: "default-src 'self'" },
    ],
  });
});
it.each([
  [PHASE_DEVELOPMENT_SERVER, 'development'],
  [PHASE_PRODUCTION_BUILD, 'production'],
])('builds before %s', async (phase, mode) => {
  buildSw.fromConfig.mockClear();
  await config(phase);
  expect(buildSw.fromConfig.mock.calls).toEqual([[{ mode }]]);
});
it('ships a generic offline page without scripts or customer data', () => {
  const html = readFileSync(new URL('../public/offline.html', import.meta.url), 'utf8');
  expect(html).toContain('<html lang="vi">');
  expect(html).toContain('Mất kết nối · App khách hàng');
  expect(html).toContain(
    'Lịch hẹn, liệu trình và đặt lịch cần có mạng. Kiểm tra kết nối rồi thử lại.',
  );
  expect(html).toContain('<a href="">Thử lại</a>');
  expect(html).not.toMatch(/<script|token|\d{9,}/i);
});
