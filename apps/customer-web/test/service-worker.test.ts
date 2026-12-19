import { readFileSync } from 'node:fs';
import { CUSTOMER_PUSH_KINDS } from '@spamkt/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const origin = 'https://demo.spa.localhost';
const shell = [{ url: '/khach/offline.html', revision: 'r1' }];
const listeners = new Map<string, (event: never) => void>();
const scope = {
  location: { origin },
  registration: { showNotification: vi.fn().mockResolvedValue(undefined) },
  clients: {
    claim: vi.fn().mockResolvedValue(undefined),
    matchAll: vi.fn().mockResolvedValue([]),
    openWindow: vi.fn().mockResolvedValue(undefined),
  },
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
  ['/khach/lieu-trinh/0199f000-0000-7000-8000-00000000d101', 'navigate', 'GET', true, 'navigate'],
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
  ['/api/portal/me/consents', 'cors', 'GET', true, undefined],
  [
    '/api/portal/me/packages/0199f000-0000-7000-8000-00000000d101/clinical',
    'cors',
    'GET',
    true,
    undefined,
  ],
  ['https://storage.example/p.jpg?X-Amz-Signature=abc', 'no-cors', 'GET', true, undefined],
  ['/khach/dong-y', 'navigate', 'GET', true, 'navigate'],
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
  expect(source).not.toMatch(/localStorage|workbox/);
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

it('never caches consents or clinical views', () => {
  expect(dispatch(request('/api/portal/me/consents', 'cors')).respondWith).not.toHaveBeenCalled();
  const source = readFileSync(new URL('../sw/worker.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(/clinical|consents/);
});

// S12-03: customer appointment push and notification click.
const apptId = '0198b0f0-0000-7000-8000-000000000002';
async function push(data: { json(): unknown } | null | undefined) {
  const waits: Promise<unknown>[] = [];
  listeners.get('push')?.({
    data,
    waitUntil: (promise: Promise<unknown>) => waits.push(promise),
  } as never);
  await Promise.all(waits);
}
const jsonOf = (value: unknown) => ({ json: () => value });
const shown = () => scope.registration.showNotification.mock.calls[0] as [string, unknown];
const valid = {
  v: 1,
  kind: 'appointment_confirmed',
  id: apptId,
  title: 'Lịch hẹn',
  body: 'Đã xác nhận',
};
it('shows a valid push with a per-appointment tag, renotify and click data', async () => {
  await push(jsonOf(valid));
  expect(scope.registration.showNotification).toHaveBeenCalledOnce();
  expect(shown()).toEqual([
    'Lịch hẹn',
    {
      body: 'Đã xác nhận',
      tag: `appointment:${apptId}`,
      renotify: true,
      icon: '/api/brand/icon/icon-192',
      lang: 'vi',
      data: { kind: 'appointment_confirmed', id: apptId },
    },
  ]);
});
it.each([
  ['broken JSON', { json: () => JSON.parse('{') }],
  ['no data', null],
  ['an undefined data', undefined],
  ['a different version', jsonOf({ ...valid, v: 2 })],
  ['an unknown kind', jsonOf({ ...valid, kind: 'mention' })],
  ['a bad id', jsonOf({ ...valid, id: 'x' })],
  ['a non-object payload', jsonOf('text')],
])('shows only the generic notice for %s', async (_name, data) => {
  await push(data);
  const [title, options] = shown();
  expect(title).toBe('Spa');
  expect(options).toEqual({
    body: 'Bạn có thông báo mới',
    icon: '/api/brand/icon/icon-192',
    lang: 'vi',
  });
  expect(options).not.toHaveProperty('badge');
  expect(options).not.toHaveProperty('data');
  expect(options).not.toHaveProperty('tag');
});
it('ignores an icon or badge sent in the payload', async () => {
  await push(
    jsonOf({ ...valid, icon: 'https://evil.example/x.png', badge: 'https://evil.example/b.png' }),
  );
  const [, options] = shown();
  expect(options).toHaveProperty('icon', '/api/brand/icon/icon-192');
  expect(options).not.toHaveProperty('badge');
});
it('cleans control characters and cuts long text by code point', async () => {
  await push(
    jsonOf({ ...valid, title: `${'😀'.repeat(100)}`, body: 'a\u0000b\u202ec\n\td', extra: 'x' }),
  );
  const [title, options] = shown() as [string, { body: string }];
  expect(Array.from(title)).toHaveLength(80);
  expect(options.body).toBe('a b c d');
});
it('falls back to generic text when title or body are empty or not strings', async () => {
  await push(jsonOf({ ...valid, title: ' \u0000 ', body: 7 }));
  const [title, options] = shown() as [string, { body: string }];
  expect(title).toBe('Spa');
  expect(options.body).toBe('Bạn có thông báo mới');
});
it('keeps its kind list equal to the shared one', () => {
  expect([...worker.CUSTOMER_PUSH_KINDS]).toEqual([...CUSTOMER_PUSH_KINDS]);
});

type ClientStub = {
  url: string;
  focus: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
};
const client = (path: string, navigate = vi.fn().mockResolvedValue(undefined)): ClientStub => ({
  url: new URL(path, origin).href,
  focus: vi.fn().mockResolvedValue(undefined),
  navigate,
});
async function click(data: unknown, windows: ClientStub[] = []) {
  scope.clients.matchAll.mockResolvedValue(windows);
  const notification = { data, close: vi.fn() };
  const waits: Promise<unknown>[] = [];
  listeners.get('notificationclick')?.({
    notification,
    waitUntil: (promise: Promise<unknown>) => waits.push(promise),
  } as never);
  await Promise.all(waits);
  return notification;
}
const target = `${origin}/khach/lich-hen`;
it('opens the appointments tab for valid or invalid data (no per-appointment route)', () => {
  const data = { kind: 'appointment_reminder', id: apptId.toUpperCase() };
  expect(worker.clickTarget(data, origin)).toBe(target);
  expect(target).not.toContain(apptId);
  for (const bad of [
    { kind: 'appointment_reminder', id: '../x' },
    { kind: 'mention', id: apptId },
    undefined,
    null,
    'x',
  ])
    expect(worker.clickTarget(bad, origin)).toBe(target);
});
it('opens a new window at the appointments list when no customer window is open', async () => {
  const notification = await click({ kind: 'appointment_confirmed', id: apptId });
  expect(notification.close).toHaveBeenCalledOnce();
  expect(scope.clients.matchAll).toHaveBeenCalledWith({
    type: 'window',
    includeUncontrolled: false,
  });
  expect(scope.clients.openWindow).toHaveBeenCalledWith(target);
});
it('opens the list when the notification has no valid data', async () => {
  await click(undefined);
  expect(scope.clients.openWindow).toHaveBeenCalledWith(`${origin}/khach/lich-hen`);
});
it.each(['/khach', '/khach/tai-khoan'])('focuses and navigates the %s window', async (path) => {
  const open = client(path);
  await click({ kind: 'appointment_confirmed', id: apptId }, [client('/hop-chat'), open]);
  expect(open.focus).toHaveBeenCalledOnce();
  expect(open.navigate).toHaveBeenCalledWith(target);
  expect(scope.clients.openWindow).not.toHaveBeenCalled();
});
it('ignores windows outside the customer scope', async () => {
  const staff = client('/hop-chat');
  const lookalike = client('/khach-hang');
  await click({ kind: 'appointment_confirmed', id: apptId }, [staff, lookalike]);
  expect(staff.focus).not.toHaveBeenCalled();
  expect(lookalike.focus).not.toHaveBeenCalled();
  expect(scope.clients.openWindow).toHaveBeenCalledWith(target);
});
it('opens a new window when navigating the existing one fails', async () => {
  const open = client('/khach/lich-hen', vi.fn().mockRejectedValue(new TypeError('blocked')));
  await click({ kind: 'appointment_confirmed', id: apptId }, [open]);
  expect(open.focus).toHaveBeenCalledOnce();
  expect(scope.clients.openWindow).toHaveBeenCalledWith(target);
});
