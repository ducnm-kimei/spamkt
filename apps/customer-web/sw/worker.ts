// Customer-only offline shell and immutable static assets; never persist customer HTML or API data.
export const CACHE_PREFIX = 'khach-';
export const SCOPE_PATH = '/khach/';
export const OFFLINE_URL = '/khach/offline.html';
export const MAX_STATIC_ENTRIES = 200;
/** Page → worker message asking a waiting worker to activate (lib/pwa-registration.tsx sends it on "Cập nhật"). */
export const SKIP_WAITING = 'SKIP_WAITING';

type Shell = { url: string; revision: string }[];
interface Extendable {
  waitUntil(promise: Promise<unknown>): void;
}
interface WorkerEvents {
  install: Extendable;
  activate: Extendable;
  fetch: { request: Request; respondWith(response: Promise<Response>): void };
  message: { data: unknown };
}
export interface WorkerScope {
  readonly location: { readonly origin: string };
  readonly clients: { claim(): Promise<void> };
  skipWaiting(): Promise<void>;
  addEventListener<K extends keyof WorkerEvents>(
    type: K,
    listener: (event: WorkerEvents[K]) => void,
  ): void;
}

export function cacheNamesFor(build: string) {
  return { shell: `${CACHE_PREFIX}shell-${build}`, static: `${CACHE_PREFIX}static-${build}` };
}

export function routeFor(
  { method, mode, url }: { method: string; mode: string; url: URL },
  origin: string,
  cacheStatic: boolean,
): 'navigate' | 'static' | undefined {
  if (method !== 'GET' || url.origin !== origin || !url.pathname.startsWith(SCOPE_PATH))
    return undefined;
  if ([...url.searchParams.keys()].some((name) => /^x-amz-|signature/i.test(name)))
    return undefined;
  if (mode === 'navigate') return 'navigate';
  if (cacheStatic && url.pathname.startsWith('/khach/_next/static/')) return 'static';
  return undefined;
}

export function installWorker(
  scope: WorkerScope,
  shell: Shell,
  build: string,
  cacheStatic: boolean,
): void {
  const names = cacheNamesFor(build);
  scope.addEventListener('install', (event) => {
    event.waitUntil(
      caches.open(names.shell).then((cache) => cache.addAll(shell.map(({ url }) => url))),
    );
  });
  scope.addEventListener('activate', (event) => {
    event.waitUntil(
      (async () => {
        const current = Object.values(names);
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && !current.includes(key))
            .map((key) => caches.delete(key)),
        );
        await scope.clients.claim();
      })(),
    );
  });
  // Never activate on install: only the customer's explicit "Cập nhật" swaps the running version.
  scope.addEventListener('message', (event) => {
    const { data } = event;
    if (
      typeof data === 'object' &&
      data !== null &&
      (data as { type?: unknown }).type === SKIP_WAITING
    )
      void scope.skipWaiting();
  });
  scope.addEventListener('fetch', (event) => {
    const { request } = event;
    const route = routeFor(
      { method: request.method, mode: request.mode, url: new URL(request.url) },
      scope.location.origin,
      cacheStatic,
    );
    if (!route) return;
    event.respondWith(
      (async () => {
        if (route === 'navigate') {
          try {
            return await fetch(request);
          } catch {
            const cache = await caches.open(names.shell);
            return (await cache.match(OFFLINE_URL)) ?? Response.error();
          }
        }
        const cache = await caches.open(names.static);
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
          await cache.put(request, response.clone());
          const keys = await cache.keys();
          for (const key of keys.slice(0, Math.max(0, keys.length - MAX_STATIC_ENTRIES))) {
            await cache.delete(key);
          }
        }
        return response;
      })(),
    );
  });
}

installWorker(
  self as unknown as WorkerScope,
  (self as unknown as { __KHACH_SHELL__: Shell }).__KHACH_SHELL__,
  (self as unknown as { __KHACH_BUILD__: string }).__KHACH_BUILD__,
  process.env.NODE_ENV === 'production',
);
