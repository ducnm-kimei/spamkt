// S0-11e: the service worker build (tooling/build-sw.mjs), how it is served (next.config.mjs), how
// it reaches the standalone image, and its registration (lib/pwa-registration.tsx). Builds run on
// fixture directories in a temporary folder; nothing is fetched.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactElement } from 'react';
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from 'next/constants.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../next.config.mjs';
import { SW_FILE, SW_PUBLIC_PATH, SW_URL, buildServiceWorker } from '../tooling/build-sw.mjs';
import {
  PwaRegistration,
  UPDATE_CHECK_INTERVAL_MS,
  startServiceWorker,
  type RegistrationEnv,
} from '../lib/pwa-registration';
import RootLayout from '../app/layout';

const buildSw = vi.hoisted(() => ({ fromConfig: vi.fn() }));
vi.mock('../tooling/build-sw.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tooling/build-sw.mjs')>();
  return {
    ...actual,
    buildServiceWorker: (options?: Parameters<typeof actual.buildServiceWorker>[0]) =>
      options?.outFile ? actual.buildServiceWorker(options) : buildSw.fromConfig(options), // next.config's build: recorded, never writes into the repo
  };
});

const appFile = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const repoFile = (path: string) => readFileSync(appFile(`../../${path}`), 'utf8');
const SHELL = [
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'offline.html',
];
const temp = mkdtempSync(join(tmpdir(), 'spamkt-sw-'));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

/** A copy of the real public shell, plus files that must stay out of the precache. */
function fixture(name: string) {
  const root = join(temp, name);
  const publicDir = join(root, 'public');
  for (const file of SHELL) {
    mkdirSync(dirname(join(publicDir, file)), { recursive: true });
    copyFileSync(appFile(`public/${file}`), join(publicDir, file));
  }
  for (const [file, body] of Object.entries({
    'dist/sw.js': 'old worker',
    'notes.txt': 'not shell',
    'icons/drafts/x.png': 'nested',
    '_next/static/chunks/a.js': 'app chunk',
  })) {
    mkdirSync(dirname(join(publicDir, file)), { recursive: true });
    writeFileSync(join(publicDir, file), body);
  }
  return { publicDir, outFile: join(root, 'out/sw.js') };
}

const sha = (path: string) =>
  createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 32);

describe('buildServiceWorker', () => {
  it.each(['production', 'development'] as const)(
    '%s: precaches the revisioned public shell only, never app chunks',
    async (mode) => {
      const dirs = fixture(`shell-${mode}`);
      const { manifest, code } = await buildServiceWorker({ mode, ...dirs });
      expect(manifest).toEqual(
        SHELL.map((file) => ({ url: `/${file}`, revision: sha(join(dirs.publicDir, file)) })),
      );
      for (const { url, revision } of manifest) {
        expect(code).toContain(url);
        expect(code).toContain(revision);
      }
      expect(code).not.toContain('/_next/static/chunks/');
      expect(readFileSync(dirs.outFile, 'utf8')).toBe(code);
    },
  );

  it('production caches /_next/static on use; development never does', async () => {
    const production = await buildServiceWorker({ mode: 'production', ...fixture('p') });
    expect(production.code).toMatch(/workbox:expiration:\d/);
    expect(production.code).toContain('"next-static"');
    const development = await buildServiceWorker({ mode: 'development', ...fixture('d') });
    expect(development.code).toMatch(/installWorker\([^)]*,\s*false\s*\)/);
  });

  it('bundles Workbox locally: no CDN, no importScripts, no grouping, no forced activation', async () => {
    const { code } = await buildServiceWorker({ mode: 'production', ...fixture('local') });
    expect(code).toMatch(/workbox:precaching:\d/);
    expect(code).toMatch(/workbox:routing:\d/);
    expect(code).toMatch(/workbox:navigation-preload:\d/);
    expect(code).not.toMatch(/importScripts|__WB_MANIFEST/);
    // The one absolute URL is the documentation link inside a Workbox warning text.
    expect(code.match(/https?:\/\/[^\s"'`]+/g)).toEqual(['https://bit.ly/wb-precache']);
    expect(code).not.toContain('getNotifications');
    expect(code).not.toContain('skipWaiting');
  });

  it('is reproducible: the same inputs give the same bytes', async () => {
    const first = await buildServiceWorker({ mode: 'production', ...fixture('a') });
    const second = await buildServiceWorker({ mode: 'production', ...fixture('b') });
    expect(second.code).toBe(first.code);
  });

  it('a changed shell file changes its revision, hence the worker', async () => {
    const dirs = fixture('changed');
    const before = await buildServiceWorker({ mode: 'production', ...dirs });
    writeFileSync(join(dirs.publicDir, 'offline.html'), '<!doctype html><title>v2</title>');
    const after = await buildServiceWorker({ mode: 'production', ...dirs });
    const revision = (m: typeof before.manifest) =>
      m.find((e) => e.url === '/offline.html')?.revision;
    expect(revision(after.manifest)).not.toBe(revision(before.manifest));
    expect(after.code).not.toBe(before.code);
  });
});

describe('serving and shipping', () => {
  it('next.config serves the worker at /sw.js, revalidated, from public/dist', async () => {
    const nextConfig = await config('phase-export');
    expect(SW_URL).toBe('/sw.js');
    expect(SW_FILE).toBe(`public${SW_PUBLIC_PATH}`);
    const rewrites = await nextConfig.rewrites?.();
    expect(rewrites).toEqual({ beforeFiles: [{ source: '/sw.js', destination: '/dist/sw.js' }] });
    const headers = await nextConfig.headers?.();
    const sw = headers?.find((rule) => rule.source === '/sw.js')?.headers ?? [];
    expect(sw).toContainEqual({
      key: 'Cache-Control',
      value: 'no-cache, max-age=0, must-revalidate',
    });
    expect(sw).toContainEqual({ key: 'Content-Type', value: 'text/javascript; charset=utf-8' });
    expect(nextConfig.env).toEqual({ SW_URL }); // the registration's only source for the URL
    expect(buildSw.fromConfig).not.toHaveBeenCalled();
  });

  it.each([
    [PHASE_DEVELOPMENT_SERVER, 'development'],
    [PHASE_PRODUCTION_BUILD, 'production'],
  ])('%s writes a fresh %s worker first, however next is invoked', async (phase, mode) => {
    buildSw.fromConfig.mockClear();
    await config(phase);
    expect(buildSw.fromConfig.mock.calls).toEqual([[{ mode }]]);
  });

  it('the image build runs next build, and the runtime image copies public/ with the worker', () => {
    const scripts = (
      JSON.parse(readFileSync(appFile('package.json'), 'utf8')) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    expect(scripts.build).toBe('next build');
    const dockerfile = repoFile('deploy/docker/web.Dockerfile');
    expect(dockerfile).toContain('npm run build --workspace @spamkt/web');
    expect(dockerfile).toContain('COPY --from=build /app/apps/web/public ./apps/web/public');
  });

  it('a worker built on the host is ignored by git and never enters the image build context', () => {
    expect(SW_FILE.split('/')).toContain('dist');
    expect(repoFile('.gitignore').split('\n')).toContain('dist/');
    expect(repoFile('.dockerignore').split('\n')).toContain('**/dist');
  });
});

describe('registration', () => {
  class Target {
    readonly listeners = new Map<string, () => void>();
    addEventListener(type: string, listener: () => void) {
      this.listeners.set(type, listener);
    }
    removeEventListener(type: string, listener: () => void) {
      if (this.listeners.get(type) === listener) this.listeners.delete(type);
    }
    fire(type: string) {
      this.listeners.get(type)?.();
    }
  }

  function env(readyState: DocumentReadyState = 'complete') {
    const update = vi.fn().mockResolvedValue(undefined);
    const register = vi.fn().mockResolvedValue({ update });
    const document = Object.assign(new Target(), { readyState, visibilityState: 'visible' });
    const window = new Target();
    const clock = { now: 1_000 };
    const environment = {
      navigator: { serviceWorker: { register } },
      document,
      window,
      now: () => clock.now,
    } as unknown as RegistrationEnv;
    return { environment, register, update, document, window, clock };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => vi.stubEnv('SW_URL', SW_URL)); // what next.config `env` inlines
  afterEach(() => vi.unstubAllEnvs());

  it('registers /sw.js once for the whole origin, bypassing the HTTP cache', async () => {
    const { environment, register } = env();
    startServiceWorker(environment);
    await settle();
    expect(register.mock.calls).toEqual([['/sw.js', { scope: '/', updateViaCache: 'none' }]]);
  });

  it('registers nothing when the build did not provide the worker URL', async () => {
    vi.stubEnv('SW_URL', undefined);
    const { environment, register, document } = env();
    startServiceWorker(environment);
    await settle();
    expect(register).not.toHaveBeenCalled();
    expect(document.listeners.size).toBe(0);
  });

  it('waits for the load event before registering', () => {
    const { environment, register, window } = env('loading');
    startServiceWorker(environment);
    expect(register).not.toHaveBeenCalled();
    window.fire('load');
    expect(register).toHaveBeenCalledOnce();
  });

  it('checks for an update on return to the foreground, at most once per interval', async () => {
    const { environment, update, document, clock } = env();
    startServiceWorker(environment);
    await settle();
    document.fire('visibilitychange');
    expect(update).not.toHaveBeenCalled();
    clock.now += UPDATE_CHECK_INTERVAL_MS;
    document.visibilityState = 'hidden';
    document.fire('visibilitychange');
    expect(update).not.toHaveBeenCalled();
    document.visibilityState = 'visible';
    document.fire('visibilitychange');
    document.fire('visibilitychange');
    expect(update).toHaveBeenCalledOnce();
  });

  it('cleanup removes every listener and stops update checks', async () => {
    const { environment, update, document, window, clock } = env('loading');
    const stop = startServiceWorker(environment);
    stop();
    expect(document.listeners.size).toBe(0);
    expect(window.listeners.size).toBe(0);
    clock.now += UPDATE_CHECK_INTERVAL_MS;
    document.fire('visibilitychange');
    expect(update).not.toHaveBeenCalled();
  });

  it('does nothing without service worker support, and survives a refused registration', async () => {
    const { environment, document } = env();
    const stop = startServiceWorker({ ...environment, navigator: {} });
    expect(document.listeners.size).toBe(0);
    stop();
    const failing = env();
    failing.register.mockRejectedValue(new Error('SecurityError'));
    startServiceWorker(failing.environment);
    await settle();
    failing.clock.now += UPDATE_CHECK_INTERVAL_MS;
    failing.document.fire('visibilitychange');
    expect(failing.update).not.toHaveBeenCalled();
  });

  it('is mounted once by the root layout', () => {
    const html = RootLayout({ children: 'page' }) as ReactElement<{ children: ReactElement[] }>;
    // The theme init script adds a head sibling; select body instead of assuming a sole child.
    const body = html.props.children.find((child) => child.type === 'body') as ReactElement<{
      children: unknown[];
    }>;
    const mounted = [body.props.children]
      .flat()
      .filter((child) => (child as ReactElement | undefined)?.type === PwaRegistration);
    expect(mounted).toHaveLength(1);
  });
});
