import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const origin = 'https://demo.spa.localhost';
const shell = [{ url: '/khach/offline.html', revision: 'r1' }];
const listeners = new Map<string, (event: never) => void>();
const scope = {
  location: { origin },
  clients: { claim: vi.fn().mockResolvedValue(undefined) },
  skipWaiting: vi.fn().mockResolvedValue(undefined),
  addEventListener: (type: string, listener: (event: never) => void) =>
    listeners.set(type, listener),
  __KHACH_SHELL__: shell,
  __KHACH_BUILD__: 'b1',
};
vi.stubGlobal('self', scope);
const worker = await import('../sw/worker');
const entries = new Map<string, Response>();
const cache = {
  addAll: vi.fn().mockResolvedValue(undefined),
  match: vi.fn(async (key: string | Request) =>
    entries.get(typeof key === 'string' ? key : key.url)?.clone(),
  ),
  put: vi.fn(async (key: Request, response: Response) => {
    entries.set(key.url, response);
  }),
  keys: vi.fn(async () => [...entries.keys()].map((url) => new Request(url))),
  delete: vi.fn(async (key: Request) => entries.delete(key.url)),
};
const caches = {
  open: vi.fn(async () => cache),
  keys: vi.fn(async () => [] as string[]),
  delete: vi.fn(async () => true),
};
beforeEach(() => {
  vi.clearAllMocks();
  entries.clear();
  vi.stubGlobal('caches', caches);
  vi.stubGlobal('fetch', vi.fn());
  worker.installWorker(scope, shell, 'b1', true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.stubGlobal('self', scope);
});

async function lifecycle(type: string) {
  const waits: Promise<unknown>[] = [];
  listeners.get(type)?.({ waitUntil: (promise: Promise<unknown>) => waits.push(promise) } as never);
  await Promise.all(waits);
}
function request(path: string, mode: RequestMode = 'navigate', method = 'GET') {
  return { url: new URL(path, origin).href, mode, method } as Request;
}
function dispatch(req: Request) {
  const respondWith = vi.fn<(response: Promise<Response>) => void>();
  listeners.get('fetch')?.({ request: req, respondWith } as never);
  return { respondWith, response: respondWith.mock.calls[0]?.[0] };
}
it.each([
  ['/khach/lich-hen', 'navigate', 'GET', true, 'navigate'],
  ['/khach/_next/static/a.js', 'no-cors', 'GET', true, 'static'],
  ['/khach/_next/static/a.js', 'no-cors', 'GET', false, undefined],
  ['/khach/x', 'navigate', 'POST', true, undefined],
  ['/api/portal/me', 'navigate', 'GET', true, undefined],
  ['/api/portal/public/home', 'cors', 'GET', true, undefined],
  ['/', 'navigate', 'GET', true, undefined],
  ['/dat-lich/t', 'navigate', 'GET', true, undefined],
  ['https://other.example/khach/', 'navigate', 'GET', true, undefined],
  ['/khach/a.png?X-Amz-Signature=1', 'navigate', 'GET', true, undefined],
  ['/khach/?signature=x', 'navigate', 'GET', true, undefined],
] as const)('routes %s (%s, %s, static=%s)', (path, mode, method, cacheStatic, expected) => {
  expect(
    worker.routeFor(
      { ...request(path, mode, method), url: new URL(path, origin) },
      origin,
      cacheStatic,
    ),
  ).toBe(expected);
});
it('installs only the shell without forced activation or private browser storage', async () => {
  await lifecycle('install');
  expect(caches.open).toHaveBeenCalledWith('khach-shell-b1');
  expect(cache.addAll).toHaveBeenCalledWith(shell.map(({ url }) => url));
  const source = readFileSync(new URL('../sw/worker.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(/localStorage|['"]push['"]|workbox/);
  expect(scope.skipWaiting).not.toHaveBeenCalled();
  expect(worker.cacheNamesFor('b1')).toEqual({
    shell: 'khach-shell-b1',
    static: 'khach-static-b1',
  });
});
it('activates without deleting staff or unrelated caches', async () => {
  caches.keys.mockResolvedValueOnce([
    'khach-shell-old',
    'khach-static-old',
    'khach-shell-b1',
    'khach-static-b1',
    `workbox-precache-v2-${origin}/`,
    'next-static',
    'other',
  ]);
  await lifecycle('activate');
  expect(caches.delete.mock.calls).toEqual([['khach-shell-old'], ['khach-static-old']]);
  expect(scope.clients.claim).toHaveBeenCalledOnce();
});
it('returns network HTML untouched and never stores it', async () => {
  const network = new Response('private HTML');
  vi.mocked(fetch).mockResolvedValueOnce(network);
  await expect(dispatch(request('/khach/lich-hen')).response).resolves.toBe(network);
  expect(cache.put).not.toHaveBeenCalled();
  expect(caches.open).not.toHaveBeenCalled();
});
it('falls back only to its offline shell, or a network error if missing', async () => {
  vi.mocked(fetch).mockRejectedValue(new TypeError('offline'));
  entries.set(worker.OFFLINE_URL, new Response('offline shell'));
  const response = await dispatch(request('/khach/lich-hen')).response;
  expect(await response?.text()).toBe('offline shell');
  expect(cache.match).toHaveBeenCalledWith(worker.OFFLINE_URL);
  entries.clear();
  expect((await dispatch(request('/khach/lich-hen')).response)?.type).toBe('error');
});
it('caches basic successful static responses and reuses them', async () => {
  const network = new Response('chunk');
  Object.defineProperty(network, 'type', { value: 'basic' });
  vi.mocked(fetch).mockResolvedValue(network);
  const req = request('/khach/_next/static/a.js', 'no-cors');
  expect(await (await dispatch(req).response)?.text()).toBe('chunk');
  expect(await (await dispatch(req).response)?.text()).toBe('chunk');
  expect(fetch).toHaveBeenCalledOnce();
  expect(cache.put).toHaveBeenCalledOnce();
});
it.each(['opaque', 'error'] as const)('does not cache %s responses', async (kind) => {
  const response =
    kind === 'error' ? new Response('failed', { status: 500 }) : new Response('opaque');
  Object.defineProperty(response, 'type', { value: kind === 'error' ? 'basic' : kind });
  vi.mocked(fetch).mockResolvedValue(response);
  await dispatch(request('/khach/_next/static/a.js', 'no-cors')).response;
  expect(cache.put).not.toHaveBeenCalled();
});
it('bounds static entries by evicting the oldest key', async () => {
  for (let i = 0; i < worker.MAX_STATIC_ENTRIES; i++)
    entries.set(`${origin}/khach/_next/static/${i}.js`, new Response('old'));
  const response = new Response('new');
  Object.defineProperty(response, 'type', { value: 'basic' });
  vi.mocked(fetch).mockResolvedValue(response);
  await dispatch(request('/khach/_next/static/new.js', 'no-cors')).response;
  expect(entries.size).toBe(200);
  expect(entries.has(`${origin}/khach/_next/static/0.js`)).toBe(false);
});
it.each(['/api/portal/me', '/khach/a?signature=x', '/khach/_next/static/a.js?X-Amz-Credential=x'])(
  'does not intercept %s',
  (path) => {
    expect(dispatch(request(path)).respondWith).not.toHaveBeenCalled();
    expect(caches.open).not.toHaveBeenCalled();
  },
);

function message(data: unknown) {
  listeners.get('message')?.({ data } as never);
}
it('activates a waiting worker only when the page asks with SKIP_WAITING', () => {
  message({ type: worker.SKIP_WAITING });
  expect(worker.SKIP_WAITING).toBe('SKIP_WAITING');
  expect(scope.skipWaiting).toHaveBeenCalledOnce();
});
it.each([[{ type: 'x' }], [null], ['SKIP_WAITING'], [undefined]])(
  'ignores other messages (%j)',
  (data) => {
    message(data);
    expect(scope.skipWaiting).not.toHaveBeenCalled();
  },
);
it('keeps install passive and API/signed URLs network-only alongside the update message', async () => {
  await lifecycle('install');
  expect(scope.skipWaiting).not.toHaveBeenCalled();
  expect(dispatch(request('/api/portal/public/home', 'cors')).respondWith).not.toHaveBeenCalled();
  expect(
    dispatch(request('/khach/a.png?X-Amz-Signature=1', 'no-cors')).respondWith,
  ).not.toHaveBeenCalled();
});
