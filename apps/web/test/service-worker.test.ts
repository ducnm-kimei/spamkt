// S0-11e: the real service worker module (sw/worker.ts) runs against faked service worker globals.
// Workbox is mocked only to record what the worker asks it to cache; no network, no push service.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  APPOINTMENT_PUSH_KINDS,
  CAMPAIGN_PUSH_KINDS,
  INVENTORY_PUSH_KINDS,
  PUSH_SETTING_KINDS,
  SHIFT_PUSH_KINDS,
} from '@spamkt/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationClickLike, PushEventLike, WindowClientLike } from '../sw/worker';

const wb = vi.hoisted(() => ({
  precacheAndRoute: vi.fn(),
  cleanupOutdatedCaches: vi.fn(),
  matchPrecache: vi.fn(),
  registerRoute: vi.fn(),
  clientsClaim: vi.fn(),
  enableNavigationPreload: vi.fn(),
}));
vi.mock('workbox-precaching', () => ({
  precacheAndRoute: wb.precacheAndRoute,
  cleanupOutdatedCaches: wb.cleanupOutdatedCaches,
  matchPrecache: wb.matchPrecache,
}));
vi.mock('workbox-routing', () => ({ registerRoute: wb.registerRoute }));
vi.mock('workbox-core', () => ({ clientsClaim: wb.clientsClaim }));
vi.mock('workbox-navigation-preload', () => ({ enable: wb.enableNavigationPreload }));
// Records the options the worker passes, as the real classes would receive them.
vi.mock('workbox-strategies', () => ({
  CacheFirst: class {
    constructor(readonly options: unknown) {}
  },
}));
vi.mock('workbox-expiration', () => ({
  ExpirationPlugin: class {
    constructor(readonly options: unknown) {}
  },
}));

const ORIGIN = 'https://demo.spa.localhost';
const ID = '0199f1c2-7a4b-7c3d-8e9f-a0b1c2d3e4f5';
const NOTE = '0199f1c2-7a4b-7c3d-8e9f-111111111111';
const BUSINESS = ['message', 'queue', 'mention', 'assigned', 'sla'] as const;
const MANIFEST = [{ url: '/offline.html', revision: 'r1' }];
const ICON = '/api/brand/icon/icon-192';
const listeners = new Map<string, (event: never) => void>();
const scope = {
  location: { origin: ORIGIN },
  registration: { showNotification: vi.fn(), getNotifications: vi.fn() },
  clients: { matchAll: vi.fn(), openWindow: vi.fn() },
  addEventListener: (type: string, listener: (event: never) => void) => {
    listeners.set(type, listener);
  },
  skipWaiting: vi.fn(),
  __WB_MANIFEST: MANIFEST,
};
vi.stubGlobal('self', scope);
const worker = await import('../sw/worker');

/** The API payload builder the worker mirrors (apps/api/src/modules/push/push-payload.ts). */
interface ApiPushPayload {
  PUSH_PAYLOAD_VERSION: number;
  PUSH_KINDS: readonly string[];
  PUSH_TITLE_MAX: number;
  PUSH_BODY_MAX: number;
  GENERIC_PUSH_TITLE: string;
  GENERIC_PUSH_BODY: string;
  DIAGNOSTIC_PREVIEW: { sender: string; text: string };
  safeText(value: unknown, max: number, fallback: string): string;
  diagnosticPayload(privacy: boolean, id?: string): string;
}
// Loaded by path, not by a static import: the web image builds (and type-checks) apps/web alone.
const api = (await import(
  /* @vite-ignore */ fileURLToPath(
    new URL('../../api/src/modules/push/push-payload.ts', import.meta.url),
  )
)) as ApiPushPayload;
// At import NODE_ENV is 'test', so the module ran as the development worker (no static caching).
const workboxAtImport = {
  precache: [...wb.precacheAndRoute.mock.calls],
  routes: [...wb.registerRoute.mock.calls],
  cleanups: wb.cleanupOutdatedCaches.mock.calls.length,
  claims: wb.clientsClaim.mock.calls.length,
  preloads: wb.enableNavigationPreload.mock.calls.length,
};

type Options = NotificationOptions & { renotify?: boolean };
const shown = () => scope.registration.showNotification.mock.calls as [string, Options][];

function push(data: PushEventLike['data']) {
  const waits: Promise<unknown>[] = [];
  const event: PushEventLike = { data, waitUntil: (promise) => void waits.push(promise) };
  (listeners.get('push') as (event: PushEventLike) => void)(event);
  return waits;
}
const json = (value: unknown) => ({ json: () => value });
const text = (body: string) => ({ json: () => JSON.parse(body) as unknown });
/** The last notification the worker showed. */
function lastShown() {
  const call = shown().at(-1);
  if (!call) throw new Error('no notification shown');
  return { title: call[0], options: call[1] };
}

async function click(data: unknown) {
  const close = vi.fn();
  const waits: Promise<unknown>[] = [];
  const event: NotificationClickLike = {
    notification: { data, close },
    waitUntil: (promise) => void waits.push(promise),
  };
  (listeners.get('notificationclick') as (event: NotificationClickLike) => void)(event);
  expect(waits).toHaveLength(1);
  await Promise.all(waits);
  return close;
}

type FakeWindow = WindowClientLike & {
  id: string;
  focus: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
};
/** A window of this origin (matchAll never returns others); `id` names it in the tests. */
function windowClient(
  id: string,
  state: Partial<Pick<WindowClientLike, 'focused' | 'visibilityState'>> & { url?: string } = {},
) {
  const client: FakeWindow = {
    id,
    url: `${ORIGIN}/`,
    focused: false,
    visibilityState: 'hidden',
    ...state,
    focus: vi.fn(async () => client),
    navigate: vi.fn(async () => ({ ...client })),
  };
  return client;
}

beforeEach(() => {
  scope.registration.showNotification.mockReset().mockResolvedValue(undefined);
  scope.registration.getNotifications.mockReset();
  scope.clients.matchAll.mockReset().mockResolvedValue([]);
  scope.clients.openWindow.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  expect(scope.registration.getNotifications).not.toHaveBeenCalled();
  expect(scope.skipWaiting).not.toHaveBeenCalled();
});

describe('caching and lifecycle', () => {
  it('precaches only the build manifest, with exact URLs, and cleans obsolete precaches', () => {
    expect(workboxAtImport.precache).toEqual([[MANIFEST, { cleanURLs: false }]]);
    expect(workboxAtImport.cleanups).toBe(1);
    expect(workboxAtImport.claims).toBe(1);
  });

  it('enables navigation preload, so a navigation never waits for the worker to boot', () => {
    expect(workboxAtImport.preloads).toBe(1);
  });

  it('never calls skipWaiting: an update waits until no window uses the old worker', () => {
    const source = readFileSync(new URL('../sw/worker.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/skipWaiting\(/);
    expect(listeners.has('install')).toBe(false);
  });

  it('development: one runtime route, for GET navigations only (it answers with their preload)', () => {
    expect(workboxAtImport.routes).toHaveLength(1);
    const [match] = workboxAtImport.routes[0] as [
      (options: { request: Partial<Request>; url: URL }) => boolean,
    ];
    const at = (mode: RequestMode, path: string, method = 'GET') =>
      match({ request: { mode, method }, url: new URL(path, ORIGIN) });
    for (const path of ['/', '/chat/1', '/push-check?id=x', '/api/export.csv', '/healthz']) {
      expect(at('navigate', path)).toBe(true);
    }
    expect(at('navigate', '/chat/1', 'POST')).toBe(false); // a form submission is never replayed
    for (const path of ['/khach', '/khach/', '/khach/lich-hen']) {
      expect(at('navigate', path)).toBe(false);
    }
    for (const path of [
      '/khach-hang',
      '/khach-hang/0190a0b0-0000-7000-8000-000000000001',
      '/khachxyz',
    ]) {
      expect(at('navigate', path)).toBe(true);
    }
    for (const [mode, path] of [
      ['cors', '/api/customers'],
      ['same-origin', '/api/dev/push/subscribe'],
      ['cors', '/chat/1?_rsc=abc'],
      ['no-cors', '/_next/static/chunks/a.js'],
      ['cors', '/_next/webpack-hmr'],
    ] as const) {
      expect(at(mode, path)).toBe(false);
    }
  });

  it('production: also caches same-origin /_next/static on use, CacheFirst, bounded', () => {
    wb.registerRoute.mockClear();
    const quiet = { ...scope, addEventListener: () => undefined };
    worker.installWorker(quiet, MANIFEST, true);
    const routes = wb.registerRoute.mock.calls;
    expect(routes).toHaveLength(2);
    const [match, strategy] = routes[1] as [
      (options: { url: URL; sameOrigin: boolean }) => boolean,
      { options: { cacheName: string; plugins: { options: unknown }[] } },
    ];
    const at = (path: string, sameOrigin = true) => ({ url: new URL(path, ORIGIN), sameOrigin });
    expect(match(at('/_next/static/chunks/0a1b.js'))).toBe(true);
    expect(match(at('/_next/static/media/f.woff2'))).toBe(true);
    expect(match(at('/khach/_next/static/a.js'))).toBe(false);
    for (const path of ['/api/customers', '/_next/image?url=x', '/_next/webpack-hmr', '/chat/1']) {
      expect(match(at(path))).toBe(false);
    }
    expect(match(at('https://cdn.example/_next/static/chunks/a.js', false))).toBe(false);
    expect(strategy.options.cacheName).toBe(worker.STATIC_CACHE);
    expect(strategy.options.plugins.map((plugin) => plugin.options)).toEqual([
      { maxEntries: 200, maxAgeSeconds: 30 * 24 * 60 * 60, purgeOnQuotaError: true },
    ]);
  });

  it('has no production route for a public booking API fetch in cors mode', () => {
    wb.registerRoute.mockClear();
    worker.installWorker({ ...scope, addEventListener: () => undefined }, MANIFEST, true);
    const url = new URL('/api/public/booking/x', ORIGIN);
    for (const method of ['GET', 'POST']) {
      for (const [match] of wb.registerRoute.mock.calls) {
        expect(match({ url, sameOrigin: true, request: { mode: 'cors', method } })).toBe(false);
      }
    }
  });

  describe('a navigation', () => {
    type Handler = (options: {
      request: Request;
      url: URL;
      event?: { preloadResponse?: Promise<Response | undefined> };
    }) => Promise<Response>;
    /** The route handler, given the URL of the request as Workbox does. */
    const handler =
      () =>
      (options: {
        request: Request;
        event?: { preloadResponse?: Promise<Response | undefined> };
      }) =>
        ((workboxAtImport.routes[0] as unknown[])[1] as Handler)({
          ...options,
          url: new URL(options.request.url),
        });
    const request = { mode: 'navigate', url: `${ORIGIN}/chat/123` } as unknown as Request;
    const caches = { open: vi.fn(), match: vi.fn() };
    const offline = () =>
      new Response('<h1>Bạn đang ngoại tuyến</h1>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    beforeEach(() => {
      vi.stubGlobal('caches', caches);
      wb.matchPrecache.mockReset().mockImplementation(async () => offline());
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.stubGlobal('self', scope);
      expect(caches.open).not.toHaveBeenCalled(); // nothing personalised is ever stored
    });

    it('uses the preloaded response when there is one (no second request)', async () => {
      const preloaded = new Response('<html>chat</html>');
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const event = { preloadResponse: Promise.resolve(preloaded) };
      await expect(handler()({ request, event })).resolves.toBe(preloaded);
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['no preload', { preloadResponse: Promise.resolve(undefined) }],
      ['no preloadResponse field', {}],
      ['no event', undefined],
    ])('%s: fetches and returns the response untouched (no HTML is cached)', async (_c, event) => {
      const network = new Response('<html>chat</html>', { status: 200 });
      const fetch = vi.fn().mockResolvedValue(network);
      vi.stubGlobal('fetch', fetch);
      await expect(handler()({ request, event })).resolves.toBe(network);
      expect(fetch).toHaveBeenCalledWith(request);
      expect(wb.matchPrecache).not.toHaveBeenCalled();
    });

    it.each([
      ['fetch rejects', () => undefined, () => Promise.reject(new TypeError('Failed to fetch'))],
      [
        'the preload and the one fetch after it reject',
        () => ({ preloadResponse: Promise.reject(new TypeError('x')) }),
        () => Promise.reject(new TypeError('Failed to fetch')),
      ],
    ])(
      'offline (%s): the cached offline.html for the ORIGINAL request, no redirect',
      async (_c, event, fetch) => {
        vi.stubGlobal('fetch', fetch);
        const response = await handler()({ request, event: event() });
        expect(wb.matchPrecache).toHaveBeenCalledWith('/offline.html');
        // Served for /chat/123 itself, so the page's "Thử lại" (href="") reloads /chat/123.
        expect(await response.text()).toContain('Bạn đang ngoại tuyến');
        expect(response.status).toBe(200);
        expect(response.redirected).toBe(false);
        expect(response.headers.get('location')).toBeNull();
      },
    );

    it('a rejected preload is retried once with fetch, whose response is returned', async () => {
      const network = new Response('<html>chat</html>');
      const fetch = vi.fn().mockResolvedValue(network);
      vi.stubGlobal('fetch', fetch);
      const event = { preloadResponse: Promise.reject(new TypeError('preload failed')) };
      await expect(handler()({ request, event })).resolves.toBe(network);
      expect(fetch.mock.calls).toEqual([[request]]);
      expect(wb.matchPrecache).not.toHaveBeenCalled();
    });

    describe.each([
      '/api',
      '/api/customers/export.csv',
      '/api/auth/callback?code=x',
      '/dat-lich/abc',
      '/dat-lich',
      '/healthz',
      '/readyz',
      '/sw.js',
      '/dist/sw.js',
      '/_next/static/chunks/a.js',
    ])('a non-page navigation (%s)', (path) => {
      const other = { mode: 'navigate', url: `${ORIGIN}${path}` } as unknown as Request;

      it('answers with its preload: the browser never requests it twice', async () => {
        const preloaded = new Response('{}');
        const fetch = vi.fn();
        vi.stubGlobal('fetch', fetch);
        const event = { preloadResponse: Promise.resolve(preloaded) };
        await expect(handler()({ request: other, event })).resolves.toBe(preloaded);
        expect(fetch).not.toHaveBeenCalled();
      });

      it('without a preload, fetches it once and returns the answer untouched', async () => {
        const network = new Response('ok', { status: 503 });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(network));
        await expect(handler()({ request: other })).resolves.toBe(network);
      });

      it('offline: a network error, never the offline page', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
        await expect(handler()({ request: other })).rejects.toThrow('Failed to fetch');
        expect(wb.matchPrecache).not.toHaveBeenCalled();
      });
    });

    it('still serves the offline page for /dat-lich-x', async () => {
      const other = { mode: 'navigate', url: `${ORIGIN}/dat-lich-x` } as unknown as Request;
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
      const response = await handler()({ request: other });
      expect(wb.matchPrecache).toHaveBeenCalledWith('/offline.html');
      expect(await response.text()).toContain('Bạn đang ngoại tuyến');
    });

    it('a slow network (well past 4 s) is waited for and returned as-is, never replaced', async () => {
      vi.useFakeTimers();
      const network = new Response('<html>chat</html>');
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(network), 30_000))),
      );
      const pending = handler()({ request });
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toBe(network);
      expect(wb.matchPrecache).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('offline with no precached shell: a network error, never another page', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
      wb.matchPrecache.mockResolvedValue(undefined);
      const response = await handler()({ request });
      expect(response.type).toBe('error');
    });
  });
});

describe('push', () => {
  const valid = { v: 1, kind: 'diagnostic', id: ID, title: 'Chị Lan', body: 'Em đặt lịch 15h' };

  it('uses the same-origin brand icon, never a payload icon or badge', () => {
    expect(ICON).toMatch(/^\/api\/brand\/icon\/icon-192$/);
    push(
      json({ ...valid, icon: 'https://evil.example/x.png', badge: 'https://evil.example/b.png' }),
    );
    const { options } = lastShown();
    expect(options).toHaveProperty('icon', ICON);
    expect(options).not.toHaveProperty('badge');
  });

  it('shows the cleaned text of a valid payload, waiting on showNotification', () => {
    const pending = Promise.resolve();
    scope.registration.showNotification.mockReturnValue(pending);
    const waits = push(json(valid));
    expect(waits).toEqual([pending]);
    expect(lastShown()).toEqual({
      title: 'Chị Lan',
      options: {
        body: 'Em đặt lịch 15h',
        icon: ICON,
        lang: 'vi',
        tag: `diagnostic:${ID}`,
        renotify: true, // same tag again alerts again
        data: { kind: 'diagnostic', id: ID },
      },
    });
  });

  it.each(BUSINESS)('tags a %s push by its conversation', (kind) => {
    push(json({ ...valid, kind }));
    expect(lastShown().options.tag).toBe(`conversation:${ID}`);
    expect(lastShown().options.data).toEqual({ kind, id: ID });
  });

  it('tags a diagnostic push diagnostic:<id>', () => {
    push(json(valid));
    expect(lastShown().options.tag).toBe(`diagnostic:${ID}`);
  });

  it('keeps ref in notification data for a mention only, and only a lower-case UUID', () => {
    push(json({ ...valid, kind: 'mention', ref: NOTE }));
    expect(lastShown().options.data).toEqual({ kind: 'mention', id: ID, ref: NOTE });
    push(json({ ...valid, kind: 'mention', ref: NOTE.toUpperCase() }));
    expect(lastShown().options.data).toEqual({ kind: 'mention', id: ID });
    push(json({ ...valid, kind: 'mention', ref: 'https://evil.example' }));
    expect(lastShown().options.data).toEqual({ kind: 'mention', id: ID });
    push(json({ ...valid, kind: 'message', ref: NOTE }));
    expect(lastShown().options.data).toEqual({ kind: 'message', id: ID });
  });

  it('notification data has only kind, id (+ ref), never url, title or body', () => {
    push(json({ ...valid, kind: 'mention', ref: NOTE, url: 'https://evil.example' }));
    expect(Object.keys(lastShown().options.data as object).sort()).toEqual(['id', 'kind', 'ref']);
  });

  it('copies only the revalidated kind and id into notification data, never a URL', () => {
    push(
      json({
        ...valid,
        id: ID.toUpperCase(),
        url: 'https://evil.example/login',
        data: { url: 'https://evil.example' },
        target: '//evil.example',
      }),
    );
    expect(lastShown().options.data).toEqual({ kind: 'diagnostic', id: ID });
    expect(JSON.stringify(lastShown())).not.toContain('evil');
  });

  it.each([
    ['no data', null],
    ['malformed JSON', text('{"v":1,')],
    ['JSON null', text('null')],
    ['a JSON string', text('"hello"')],
    ['an array', json([valid])],
    ['an unknown kind', json({ ...valid, kind: 'chat' })],
    ['a kind that is not a string', json({ ...valid, kind: ['diagnostic'] })],
    ['an unknown version', json({ ...valid, v: 2 })],
    ['no version', json({ ...valid, v: undefined })],
    ['a malformed id', json({ ...valid, id: `${ID}x` })],
    ['an id that is a URL', json({ ...valid, id: 'https://evil.example' })],
    ['a numeric id', json({ ...valid, id: 42 })],
  ])('falls back to generic copy and no data for %s', (_case, data) => {
    const waits = push(data);
    expect(waits).toHaveLength(1);
    expect(lastShown()).toEqual({
      title: worker.GENERIC_PUSH_TITLE,
      options: { body: worker.GENERIC_PUSH_BODY, icon: ICON, lang: 'vi' }, // no tag
    });
  });

  it.each([
    ['null', null],
    ['an object', { text: 'x' }],
    ['a number', 7],
    ['an array', ['Chị Lan']],
    ['empty', ''],
    ['whitespace only', ' \n\t\u00a0 '],
    ['format characters only', '\u200b\u202e\ufeff'],
  ])('uses generic text when title and body are %s', (_case, value) => {
    push(json({ ...valid, title: value, body: value }));
    expect(lastShown().title).toBe(worker.GENERIC_PUSH_TITLE);
    expect(lastShown().options.body).toBe(worker.GENERIC_PUSH_BODY);
    expect(lastShown().options.data).toEqual({ kind: 'diagnostic', id: ID });
  });

  it('collapses whitespace and controls (no fake second line) and bounds the length', () => {
    push(json({ ...valid, title: '  Chị\n\nLan\t\u0007 ', body: 'x'.repeat(500) }));
    expect(lastShown().title).toBe('Chị Lan');
    const body = lastShown().options.body ?? '';
    expect(Array.from(body)).toHaveLength(worker.PUSH_BODY_MAX);
    expect(body.endsWith('…')).toBe(true);
  });

  it('privacy payload from the API: nothing but the generic copy reaches the lock screen', () => {
    push(text(api.diagnosticPayload(true, ID)));
    const notice = JSON.stringify(lastShown());
    expect(lastShown().title).toBe(worker.GENERIC_PUSH_TITLE);
    expect(lastShown().options.body).toBe(worker.GENERIC_PUSH_BODY);
    expect(notice).not.toContain(api.DIAGNOSTIC_PREVIEW.sender);
    expect(notice).not.toContain(api.DIAGNOSTIC_PREVIEW.text);
  });

  it('non-private payload from the API: shows its bounded preview', () => {
    push(text(api.diagnosticPayload(false, ID)));
    expect(lastShown().title).toBe(api.DIAGNOSTIC_PREVIEW.sender);
    expect(lastShown().options.body).toBe(api.DIAGNOSTIC_PREVIEW.text);
  });

  it('never groups through getNotifications (WSM REPORT §2.1)', () => {
    const source = readFileSync(new URL('../sw/worker.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\.getNotifications\s*\(/);
    push(json(valid));
    push(json(valid));
    expect(shown()).toHaveLength(2);
  });
});

describe('safeText (same rules and limits as the API)', () => {
  it('keeps its business kinds equal to PUSH_SETTING_KINDS of @spamkt/shared', () => {
    expect(
      worker.BUSINESS_KINDS.filter((kind) =>
        (PUSH_SETTING_KINDS as readonly string[]).includes(kind),
      ),
    ).toEqual([...PUSH_SETTING_KINDS]);
    expect(worker.BUSINESS_KINDS.filter((kind) => kind.startsWith('appointment_'))).toEqual([
      ...APPOINTMENT_PUSH_KINDS,
    ]);
    expect(
      worker.BUSINESS_KINDS.filter((kind) =>
        (SHIFT_PUSH_KINDS as readonly string[]).includes(kind),
      ),
    ).toEqual([...SHIFT_PUSH_KINDS]);
    expect(worker.SCHEDULE_KINDS).toEqual([...SHIFT_PUSH_KINDS]);
    expect(
      worker.BUSINESS_KINDS.filter((kind) =>
        (INVENTORY_PUSH_KINDS as readonly string[]).includes(kind),
      ),
    ).toEqual([...INVENTORY_PUSH_KINDS]);
  });

  it('mirrors the API constants', () => {
    expect(worker.PUSH_PAYLOAD_VERSION).toBe(api.PUSH_PAYLOAD_VERSION);
    expect(worker.PUSH_KINDS).toEqual(api.PUSH_KINDS);
    expect(worker.CAMPAIGN_KINDS).toEqual(CAMPAIGN_PUSH_KINDS);
    expect(worker.INVENTORY_KINDS).toEqual(INVENTORY_PUSH_KINDS);
    expect(worker.APPOINTMENT_KINDS).toEqual(APPOINTMENT_PUSH_KINDS);
    expect(worker.PUSH_TITLE_MAX).toBe(api.PUSH_TITLE_MAX);
    expect(worker.PUSH_BODY_MAX).toBe(api.PUSH_BODY_MAX);
    expect(worker.GENERIC_PUSH_TITLE).toBe(api.GENERIC_PUSH_TITLE);
    expect(worker.GENERIC_PUSH_BODY).toBe(api.GENERIC_PUSH_BODY);
  });

  it.each([
    undefined,
    null,
    12,
    true,
    {},
    ['a'],
    '',
    '   ',
    'Chị Lan',
    'a\r\nb\u2028c\td',
    '\u202eevil\u202c name',
    'zero\u200bwidth\ufeff',
    'family 👨‍👩‍👧 and flag 🇻🇳',
    'Tie\u0301ng Vie\u0323t', // decomposed: NFC
    'x'.repeat(200),
    '👨‍👩‍👧'.repeat(100),
    `${'ạ'.repeat(79)}  tail`,
  ])('agrees with the API for %j', (value) => {
    for (const max of [api.PUSH_TITLE_MAX, api.PUSH_BODY_MAX, 5]) {
      expect(worker.safeText(value, max, 'fallback')).toBe(api.safeText(value, max, 'fallback'));
    }
  });

  it('never splits an emoji when cutting', () => {
    const cut = worker.safeText('👨‍👩‍👧'.repeat(10), 4, 'f');
    expect(cut).toBe('👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧…');
  });
});

describe('notificationclick', () => {
  // S3-19f (intended change): a diagnostic click opens Settings → Thông báo (the dev-only /push-check
  // page is a 404 in production; brainstorm §7.3).
  const diagnostic = `${ORIGIN}/cai-dat/thong-bao`;
  const fallback = `${ORIGIN}/`;
  const hostile = [
    'https://evil.example/login',
    '//evil.example/login',
    'javascript:alert(1)',
    '/\\evil.example',
    'data:text/html,<script>alert(1)</script>',
  ];
  const cases: [string, unknown, string][] = [
    ['a valid diagnostic id', { kind: 'diagnostic', id: ID }, diagnostic],
    ['an upper-case id', { kind: 'diagnostic', id: ID.toUpperCase() }, diagnostic],
    // S3-19a (intended change): the URL now carries the fixed push=<kind> marker (brainstorm §3.1).
    ...BUSINESS.map((kind): [string, unknown, string] => [
      `a ${kind} push (its conversation)`,
      { kind, id: ID, url: 'https://evil.example' },
      `${ORIGIN}/hop-chat/${ID}?push=${kind}`,
    ]),
    [
      'a mention with a note ref',
      { kind: 'mention', id: ID, ref: NOTE },
      `${ORIGIN}/hop-chat/${ID}?push=mention&note=${NOTE}`,
    ],
    ...(['https://evil.example', 42, 'not-a-uuid', `${NOTE}x`, null] as unknown[]).map(
      (ref): [string, unknown, string] => [
        `a mention with a bad ref (${JSON.stringify(ref)})`,
        { kind: 'mention', id: ID, ref },
        `${ORIGIN}/hop-chat/${ID}?push=mention`,
      ],
    ),
    [
      'a message that carries a ref (dropped)',
      { kind: 'message', id: ID, ref: NOTE },
      `${ORIGIN}/hop-chat/${ID}?push=message`,
    ],
    ...hostile.flatMap((url): [string, unknown, string][] => [
      [
        `a URL beside a valid id (${url})`,
        { kind: 'diagnostic', id: ID, url, href: url },
        diagnostic,
      ],
      [`a URL as the id (${url})`, { kind: 'diagnostic', id: url }, fallback],
      [`a URL as data (${url})`, url, fallback],
    ]),
    ['an id with a path appended', { kind: 'diagnostic', id: `${ID}/../../x` }, fallback],
    ['an unknown kind', { kind: 'chat', id: ID }, fallback],
    ['a prototype key as kind', { kind: 'constructor', id: ID }, fallback],
    ['no data', null, fallback],
    ['a number', 42, fallback],
  ];

  it.each(cases)('openWindow branch (no window), %s', async (_case, data, expected) => {
    const close = await click(data);
    expect(close).toHaveBeenCalledOnce();
    // Only windows this worker controls: navigate() works on no other.
    expect(scope.clients.matchAll.mock.calls).toEqual([
      [{ type: 'window', includeUncontrolled: false }],
    ]);
    expect(scope.clients.openWindow.mock.calls).toEqual([[expected]]);
    expect(new URL(expected).origin).toBe(ORIGIN);
  });

  it.each(cases)(
    'existing-window branch, %s: focus first, then navigate',
    async (_c, data, expected) => {
      const open = windowClient('chat', { visibilityState: 'visible' });
      scope.clients.matchAll.mockResolvedValue([open]);
      await click(data);
      expect(open.focus).toHaveBeenCalledOnce();
      expect(open.navigate.mock.calls).toEqual([[expected]]);
      const [focusOrder] = open.focus.mock.invocationCallOrder;
      const [navigateOrder] = open.navigate.mock.invocationCallOrder;
      expect(focusOrder).toBeLessThan(navigateOrder ?? 0);
      expect(scope.clients.openWindow).not.toHaveBeenCalled();
    },
  );

  it.each(['/khach', '/khach/', '/khach/lich-hen'])(
    'leaves a customer-only window at %s untouched and opens a staff window',
    async (path) => {
      const customer = windowClient('customer', {
        url: `${ORIGIN}${path}`,
        focused: true,
        visibilityState: 'visible',
      });
      scope.clients.matchAll.mockResolvedValue([customer]);
      await click({ kind: 'diagnostic', id: ID });
      expect(customer.focus).not.toHaveBeenCalled();
      expect(customer.navigate).not.toHaveBeenCalled();
      expect(scope.clients.openWindow.mock.calls).toEqual([[diagnostic]]);
    },
  );

  it('selects a staff Customers window even beside a focused customer window', async () => {
    const customer = windowClient('customer', {
      url: `${ORIGIN}/khach/`,
      focused: true,
      visibilityState: 'visible',
    });
    const staff = windowClient('staff', { url: `${ORIGIN}/khach-hang` });
    scope.clients.matchAll.mockResolvedValue([customer, staff]);
    await click({ kind: 'diagnostic', id: ID });
    expect(customer.focus).not.toHaveBeenCalled();
    expect(customer.navigate).not.toHaveBeenCalled();
    expect(staff.focus).toHaveBeenCalledOnce();
    expect(staff.navigate.mock.calls).toEqual([[diagnostic]]);
    expect(scope.clients.openWindow).not.toHaveBeenCalled();
  });

  it('every whitelisted kind has its own click path; a kind without one opens /', async () => {
    expect([...worker.CLICK_PATHS.keys()]).toEqual([...worker.PUSH_KINDS]);
    const kinds = worker.PUSH_KINDS as string[];
    kinds.push('conversation'); // as if S3 whitelisted a kind and forgot its path
    try {
      expect(worker.clickTarget({ kind: 'conversation', id: ID }, ORIGIN)).toBe(fallback);
    } finally {
      kinds.pop();
    }
  });

  it('schedule payloads open their screen, set no push marker, tag schedule:<id>', () => {
    const paths: Record<string, string> = {
      time_off_requested: `/lich-lam-viec/nghi?request=${ID}`,
      time_off_decided: `/lich-lam-viec/nghi?request=${ID}`,
      shift_changed: `/lich-lam-viec?branch=${ID}`,
      appointments_affected: `/lich-hen?branch=${ID}`,
    };
    for (const kind of SHIFT_PUSH_KINDS) {
      expect(worker.clickTarget({ kind, id: ID }, ORIGIN)).toBe(`${ORIGIN}${paths[kind]}`);
      const shown = worker.notificationFor({ v: 1, kind, id: ID, title: 'spamkt', body: 'x' });
      expect(shown.options.tag).toBe(`schedule:${kind}:${ID}`);
      expect(shown.options.data).toEqual({ kind, id: ID });
      expect(worker.clickTarget({ kind, id: 'not-a-uuid' }, ORIGIN)).toBe(fallback);
      expect(
        worker.notificationFor({ v: 1, kind, id: 'not-a-uuid', title: 'x', body: 'x' }).title,
      ).toBe('spamkt');
    }
  });

  it('campaign payloads open the home page until S6-12b, set no push marker, tag campaign:<kind>:<id>', () => {
    for (const kind of CAMPAIGN_PUSH_KINDS) {
      expect(worker.clickTarget({ kind, id: ID }, ORIGIN)).toBe(fallback);
      const shown = worker.notificationFor({ v: 1, kind, id: ID, title: 'spamkt', body: 'x' });
      expect(shown.options.tag).toBe(`campaign:${kind}:${ID}`);
      expect(shown.options.data).toEqual({ kind, id: ID });
      expect(worker.clickTarget({ kind, id: 'not-a-uuid' }, ORIGIN)).toBe(fallback);
    }
  });

  it('shift_changed and appointments_affected of one branch get different tags', () => {
    const tag = (kind: string) =>
      worker.notificationFor({ v: 1, kind, id: ID, title: 'spamkt', body: 'x' }).options.tag;
    expect(tag('shift_changed')).not.toBe(tag('appointments_affected'));
  });

  it('inventory alerts open home until S8-16 without a chat marker, preserving only kind and id', () => {
    expect(worker.CLICK_PATHS.get('inventory_alert')?.('x')).toBe('/');
    expect(worker.clickTarget({ kind: 'inventory_alert', id: ID }, ORIGIN)).toBe(fallback);
    const shown = worker.notificationFor({
      v: 1,
      kind: 'inventory_alert',
      id: ID,
      title: 'spamkt',
      body: '1 dưới mức',
    });
    expect(shown.options.tag).toBe(`inventory:${ID}`);
    expect(shown.options.data).toEqual({ kind: 'inventory_alert', id: ID });
  });

  it('appointment payloads build a same-origin appointment route and ignore hostile URL fields', async () => {
    const path = `${ORIGIN}/lich-hen?id=${ID}`;
    const appointment = { kind: 'appointment_pending', id: ID };
    push(
      json({
        v: 1,
        ...appointment,
        title: 'spamkt',
        body: worker.GENERIC_PUSH_BODY,
        url: 'https://evil.example',
        href: 'javascript:alert(1)',
        link: '//evil',
      }),
    );
    expect(lastShown().options.data).toEqual(appointment);
    await click(lastShown().options.data);
    expect(scope.clients.openWindow.mock.calls).toEqual([[path]]);
    expect(new URL(path).origin).toBe(ORIGIN);
  });

  it('appointment_assigned opens my-day with the appointment id', () => {
    expect(worker.clickTarget({ kind: 'appointment_assigned', id: ID }, ORIGIN)).toBe(
      `${ORIGIN}/lich-cua-toi?appointment=${ID}`,
    );
  });

  it('uses generic copy and FALLBACK_PATH for invalid appointment targets or versions', () => {
    push(
      json({
        v: 1,
        kind: 'appointment_pending',
        id: 'not-a-uuid',
        title: 'secret',
        body: 'secret',
      }),
    );
    expect(lastShown().title).toBe(worker.GENERIC_PUSH_TITLE);
    expect(lastShown().options.data).toBeUndefined();
    expect(worker.clickTarget({ kind: 'appointment_pending', id: 'not-a-uuid' }, ORIGIN)).toBe(
      fallback,
    );
    push(json({ v: 2, kind: 'appointment_pending', id: ID, title: 'secret', body: 'secret' }));
    expect(lastShown().title).toBe(worker.GENERIC_PUSH_TITLE);
    expect(lastShown().options.data).toBeUndefined();
  });

  it('drops unknown appointment kinds from notification data', () => {
    push(json({ v: 1, kind: 'appointment_x', id: ID, title: 'secret', body: 'secret' }));
    expect(lastShown().title).toBe(worker.GENERIC_PUSH_TITLE);
    expect(lastShown().options.data).toBeUndefined();
  });

  it('prefers the focused window, then a visible one, over the first match', async () => {
    const background = windowClient('a');
    const visible = windowClient('b', { visibilityState: 'visible' });
    const focused = windowClient('c', { focused: true, visibilityState: 'visible' });
    scope.clients.matchAll.mockResolvedValue([background, visible, focused]);
    await click(null);
    expect(focused.navigate).toHaveBeenCalledOnce();
    scope.clients.matchAll.mockResolvedValue([background, visible]);
    await click(null);
    expect(visible.navigate).toHaveBeenCalledOnce();
    expect(background.navigate).not.toHaveBeenCalled();
    scope.clients.matchAll.mockResolvedValue([background]);
    await click(null);
    expect(background.navigate).toHaveBeenCalledOnce();
  });

  it('flows from a hostile push to a locally built target', async () => {
    push(json({ v: 1, kind: 'diagnostic', id: ID, url: 'https://evil.example' }));
    await click(lastShown().options.data);
    expect(scope.clients.openWindow.mock.calls).toEqual([[diagnostic]]);
  });

  it('opens a window when focus() is refused (activation expired), without navigating', async () => {
    const open = windowClient('home');
    open.focus.mockRejectedValue(new Error('InvalidAccessError'));
    scope.clients.matchAll.mockResolvedValue([open]);
    await click({ kind: 'diagnostic', id: ID });
    expect(open.navigate).not.toHaveBeenCalled();
    expect(scope.clients.openWindow.mock.calls).toEqual([[diagnostic]]);
  });

  it('opens a window when navigate() fails', async () => {
    const open = windowClient('home');
    open.navigate.mockRejectedValue(new TypeError('navigation failed'));
    scope.clients.matchAll.mockResolvedValue([open]);
    await click({ kind: 'diagnostic', id: ID });
    expect(scope.clients.openWindow.mock.calls).toEqual([[diagnostic]]);
  });

  it('opens a window when navigate() resolves null', async () => {
    const open = windowClient('home');
    open.navigate.mockResolvedValue(null);
    scope.clients.matchAll.mockResolvedValue([open]);
    await click(null);
    expect(scope.clients.openWindow.mock.calls).toEqual([[fallback]]);
  });

  /** matchAll answers: `all` with uncontrolled windows, `controlled` without. */
  function windows(all: FakeWindow[], controlled: FakeWindow[]) {
    scope.clients.matchAll.mockImplementation(async ({ includeUncontrolled }) =>
      includeUncontrolled ? all : controlled,
    );
  }

  it('an uncontrolled window only (e.g. after Shift+Reload): opens the target, never navigates it', async () => {
    const uncontrolled = windowClient('hard-reloaded', {
      focused: true,
      visibilityState: 'visible',
    });
    windows([uncontrolled], []);
    await click({ kind: 'diagnostic', id: ID });
    expect(uncontrolled.navigate).not.toHaveBeenCalled();
    expect(uncontrolled.focus).not.toHaveBeenCalled();
    expect(scope.clients.openWindow.mock.calls).toEqual([[diagnostic]]);
  });

  it('prefers a controlled window, even hidden, over a focused uncontrolled one', async () => {
    const uncontrolled = windowClient('hard-reloaded', {
      focused: true,
      visibilityState: 'visible',
    });
    const controlled = windowClient('app');
    windows([uncontrolled, controlled], [controlled]);
    await click(null);
    expect(uncontrolled.navigate).not.toHaveBeenCalled();
    expect(controlled.focus).toHaveBeenCalledOnce();
    expect(controlled.navigate.mock.calls).toEqual([[fallback]]);
    expect(scope.clients.openWindow).not.toHaveBeenCalled();
  });
});
