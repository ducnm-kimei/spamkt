// Customer-only offline shell and immutable static assets; never persist customer HTML or API data.
export const CACHE_PREFIX = 'khach-';
export const SCOPE_PATH = '/khach/';
export const OFFLINE_URL = '/khach/offline.html';
export const MAX_STATIC_ENTRIES = 200;
/** Page → worker message asking a waiting worker to activate (lib/pwa-registration.tsx sends it on "Cập nhật"). */
export const SKIP_WAITING = 'SKIP_WAITING';

// Customer appointment push (S12-03). The payload carries only a version, a kind from this closed
// list (mirrors CUSTOMER_PUSH_KINDS in @spamkt/shared; the worker does not import it) and an
// appointment id plus short title/body; anything else shows a generic notice without a link.
export const PUSH_PAYLOAD_VERSION = 1;
export const CUSTOMER_PUSH_KINDS = [
  'appointment_confirmed',
  'appointment_rescheduled',
  'appointment_proposed',
  'appointment_rejected',
  'appointment_cancelled',
  'appointment_reminder',
] as const;
export const GENERIC_TITLE = 'Spa';
export const GENERIC_BODY = 'Bạn có thông báo mới';
export const TITLE_MAX = 80;
export const BODY_MAX = 160;
export const ICON_URL = '/api/brand/icon/icon-192';
export const APPOINTMENTS_PATH = '/khach/lich-hen';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Shell = { url: string; revision: string }[];
interface Extendable {
  waitUntil(promise: Promise<unknown>): void;
}
interface WindowClientLike {
  readonly url: string;
  focus(): Promise<unknown>;
  navigate(url: string): Promise<unknown>;
}
export interface NotificationOptionsLike {
  body: string;
  tag?: string;
  renotify?: boolean;
  icon: string;
  lang: string;
  data?: { kind: string; id: string };
}
interface WorkerEvents {
  install: Extendable;
  activate: Extendable;
  fetch: { request: Request; respondWith(response: Promise<Response>): void };
  message: { data: unknown };
  push: Extendable & { data?: { json(): unknown } | null };
  notificationclick: Extendable & { notification: { data?: unknown; close(): void } };
}
export interface WorkerScope {
  readonly location: { readonly origin: string };
  readonly registration: {
    showNotification(title: string, options: NotificationOptionsLike): Promise<void>;
  };
  readonly clients: {
    claim(): Promise<void>;
    matchAll(options: {
      type: 'window';
      includeUncontrolled: boolean;
    }): Promise<readonly WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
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

/** Text from a push payload: strings only, control/format characters become spaces, cut by code point. */
export function clean(value: unknown, max: number, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = Array.from(value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim())
    .slice(0, max)
    .join('')
    .trim();
  return text === '' ? fallback : text;
}

function isKind(value: unknown): value is (typeof CUSTOMER_PUSH_KINDS)[number] {
  return (CUSTOMER_PUSH_KINDS as readonly unknown[]).includes(value);
}
function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** What to show for a push payload; an invalid payload gives the generic notice and no `data`. */
export function notificationFor(payload: unknown): {
  title: string;
  options: NotificationOptionsLike;
} {
  const p = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<
    string,
    unknown
  >;
  // No monochrome (white on transparent) badge asset exists, so none is sent; Android shows its default.
  const base = { icon: ICON_URL, lang: 'vi' };
  if (p.v !== PUSH_PAYLOAD_VERSION || !isKind(p.kind) || !isUuid(p.id))
    return { title: GENERIC_TITLE, options: { body: GENERIC_BODY, ...base } };
  return {
    title: clean(p.title, TITLE_MAX, GENERIC_TITLE),
    options: {
      body: clean(p.body, BODY_MAX, GENERIC_BODY),
      tag: `appointment:${p.id}`,
      renotify: true,
      ...base,
      data: { kind: p.kind, id: p.id },
    },
  };
}

/** Absolute same-origin URL a click opens: the appointment when `data` is valid, else the list. */
export function clickTarget(data: unknown, origin: string): string {
  const d = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  if (isKind(d.kind) && isUuid(d.id))
    return new URL(`${APPOINTMENTS_PATH}/${d.id.toLowerCase()}`, origin).href;
  return new URL(APPOINTMENTS_PATH, origin).href;
}

function inCustomerScope(url: string): boolean {
  try {
    const { pathname } = new URL(url);
    return pathname === '/khach' || pathname.startsWith('/khach/');
  } catch {
    return false;
  }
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
  scope.addEventListener('push', (event) => {
    let payload: unknown;
    try {
      payload = event.data?.json();
    } catch {
      payload = undefined;
    }
    const { title, options } = notificationFor(payload);
    event.waitUntil(scope.registration.showNotification(title, options));
  });
  scope.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const url = clickTarget(event.notification.data, scope.location.origin);
    event.waitUntil(
      (async () => {
        const windows = await scope.clients.matchAll({
          type: 'window',
          includeUncontrolled: false,
        });
        const target = windows.find((client) => inCustomerScope(client.url));
        if (target) {
          try {
            await target.focus();
            await target.navigate(url);
            return;
          } catch {
            // Fall through to a new window.
          }
        }
        await scope.clients.openWindow(url);
      })(),
    );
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
