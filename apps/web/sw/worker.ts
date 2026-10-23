// Service worker (S0-11e), bundled with local Workbox by tooling/build-sw.mjs; served at /sw.js.
// Ports web-push-wsm/ref/sw.js. Precaches the public shell only (install never waits on app chunks);
// /_next/static is cached on use (production); never HTML, RSC or API. A page navigation (GET)
// that fails on the network gets the cached /offline.html IN PLACE (its href="" reloads that URL).
// No skipWaiting. Payloads are untrusted: safeText, generic copy unless kind, version and UUID
// check out (privacy: the server sends generic copy). No getNotifications grouping (REPORT §2.1).
import { clientsClaim } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import { enable as enableNavigationPreload } from 'workbox-navigation-preload';
import { cleanupOutdatedCaches, matchPrecache, precacheAndRoute } from 'workbox-precaching';
import type { PrecacheEntry } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';

// Mirrors apps/api/src/modules/push/push-payload.ts (test/service-worker.test.ts checks they agree).
export const PUSH_PAYLOAD_VERSION = 1;
export const PUSH_KINDS: readonly string[] = ['diagnostic'];
export const PUSH_TITLE_MAX = 80;
export const PUSH_BODY_MAX = 160;
export const GENERIC_PUSH_TITLE = 'spamkt';
export const GENERIC_PUSH_BODY = 'Bạn có thông báo mới';
export const OFFLINE_URL = '/offline.html';
/** Navigations that are not app pages (API, probes, the worker): always straight to the network. */
export const NON_PAGE = /^\/(?:api(?:\/|$)|healthz$|readyz$|sw\.js$|dist\/|_next\/)/;
export const STATIC_CACHE = 'next-static';
const STATIC_EXPIRATION = { maxEntries: 200, maxAgeSeconds: 30 * 86_400, purgeOnQuotaError: true };
const ICON_URL = '/icons/icon-192.png';
/** Click path per notification kind; a kind without one (or anything else) opens FALLBACK_PATH. */
export const CLICK_PATHS = new Map<string, (id: string) => string>([
  ['diagnostic', (id) => `/push-check?id=${id}`],
]);
const FALLBACK_PATH = '/';
/** RFC 9562 UUID (versions 1–8, RFC variant), as the API generates them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The worker globals used here: the web tsconfig has the DOM library, not ServiceWorkerGlobalScope.
interface Extendable {
  waitUntil(promise: Promise<unknown>): void;
}
export interface PushEventLike extends Extendable {
  readonly data: { json(): unknown } | null;
}
export interface NotificationClickLike extends Extendable {
  readonly notification: { readonly data: unknown; close(): void };
}
export interface WindowClientLike {
  readonly id: string;
  readonly focused: boolean;
  readonly visibilityState: string;
  focus(): Promise<WindowClientLike>;
  navigate(url: string): Promise<WindowClientLike | null>;
}
export interface WorkerScope {
  readonly location: { readonly origin: string };
  readonly registration: { showNotification(title: string, options: Options): Promise<void> };
  readonly clients: {
    matchAll(options: WindowQuery): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener<K extends keyof WorkerEvents>(type: K, on: (e: WorkerEvents[K]) => void): void;
}
type WindowQuery = { type: 'window'; includeUncontrolled: boolean };
type Options = NotificationOptions & { renotify?: boolean }; // renotify: not in lib.dom
type Manifest = (PrecacheEntry | string)[];
interface WorkerEvents {
  push: PushEventLike;
  notificationclick: NotificationClickLike;
}

// Firefox before 125 has no Intl.Segmenter: cut by code point there.
const graphemes = Intl.Segmenter && new Intl.Segmenter('vi', { granularity: 'grapheme' });

// The API's safeText: strings only, NFC, format characters removed (ZWNJ/ZWJ, emoji tags kept),
// whitespace/control runs collapsed to one space (no fake second line), cut to `max` graphemes.
export function safeText(value: unknown, max: number, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = value
    .normalize('NFC')
    .replace(/[^\P{Cf}\u200c-\u200d\u{e0020}-\u{e007f}]+/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  if (text === '') return fallback;
  const parts = graphemes
    ? Array.from(graphemes.segment(text), (part) => part.segment)
    : Array.from(text);
  const head = parts.slice(0, max - 1).join('');
  return parts.length <= max ? text : `${head.trimEnd()}…`;
}

/** `{ kind, id }` when `value` names a known notification kind with a UUID id; else undefined. */
function target(value: unknown): { kind: string; id: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { kind, id } = value as Record<string, unknown>;
  if (typeof kind !== 'string' || !PUSH_KINDS.includes(kind)) return undefined;
  if (typeof id !== 'string' || !UUID.test(id)) return undefined;
  return { kind, id: id.toLowerCase() };
}

function readPayload(data: PushEventLike['data']): unknown {
  try {
    return data ? data.json() : undefined;
  } catch {
    return undefined; // not JSON: generic notification
  }
}

/** Title and options for a push. Notification data holds only the revalidated kind and id. */
export function notificationFor(payload: unknown): { title: string; options: Options } {
  // No monochrome badge asset yet: the app icon, as ref/sw.js does.
  const base = { icon: ICON_URL, badge: ICON_URL, lang: 'vi' };
  const known = target(payload);
  if (!known || (payload as Record<string, unknown>).v !== PUSH_PAYLOAD_VERSION) {
    return { title: GENERIC_PUSH_TITLE, options: { ...base, body: GENERIC_PUSH_BODY } };
  }
  const { title, body } = payload as Record<string, unknown>;
  const text = safeText(body, PUSH_BODY_MAX, GENERIC_PUSH_BODY);
  // renotify: a later push with the same tag alerts again instead of replacing silently.
  const tag = `${known.kind}:${known.id}`;
  return {
    title: safeText(title, PUSH_TITLE_MAX, GENERIC_PUSH_TITLE),
    options: { ...base, tag, renotify: true, data: known, body: text },
  };
}

/** Same-origin URL built from fixed paths and a revalidated UUID; never from a payload string. */
export function clickTarget(data: unknown, origin: string): string {
  const known = target(data);
  const path = known && CLICK_PATHS.get(known.kind)?.(known.id);
  return new URL(path ?? FALLBACK_PATH, origin).href;
}

// navigate() needs a window this worker controls: take one (focused, else visible, else any), focus
// it while the click allows, then navigate. Only uncontrolled windows (e.g. after Shift+Reload),
// none, or a failed step: open the target in a new window (focusing the old one would not show it).
async function openTarget(scope: WorkerScope, url: string): Promise<void> {
  const query = (includeUncontrolled: boolean) =>
    scope.clients.matchAll({ type: 'window', includeUncontrolled });
  const [all, controlled] = await Promise.all([query(true), query(false)]);
  const ids = new Set(controlled.map((c) => c.id));
  const windows = all.filter((c) => ids.has(c.id));
  const client =
    windows.find((c) => c.focused) ??
    windows.find((c) => c.visibilityState === 'visible') ??
    windows[0];
  if (client) {
    try {
      if (await (await client.focus()).navigate(url)) return;
    } catch {
      // focus refused (no user activation left) or navigation failed: open a window instead
    }
  }
  await scope.clients.openWindow(url);
}

/** Preloaded (or fetched) response, however slow; only a network error gets the offline shell. */
async function navigate(request: Request, event: unknown): Promise<Response> {
  const { preloadResponse } = (event ?? {}) as { preloadResponse?: Promise<Response | undefined> };
  try {
    return (await preloadResponse) ?? (await fetch(request));
  } catch {
    return (await matchPrecache(OFFLINE_URL)) ?? Response.error();
  }
}

export function installWorker(scope: WorkerScope, manifest: Manifest, cacheStatic: boolean): void {
  // cleanURLs off: /offline must not quietly serve /offline.html; only exact manifest URLs match.
  precacheAndRoute(manifest, { cleanURLs: false });
  cleanupOutdatedCaches();
  clientsClaim(); // first install only in practice: an update activates once old windows are gone
  enableNavigationPreload();
  registerRoute(
    ({ request, url }) =>
      request.mode === 'navigate' && request.method === 'GET' && !NON_PAGE.test(url.pathname),
    ({ request, event }) => navigate(request, event),
  );
  // Content-hashed or build-id URLs: a cached copy is always right. Off in dev (same URL, new code).
  if (cacheStatic) {
    registerRoute(
      ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith('/_next/static/'),
      new CacheFirst({
        cacheName: STATIC_CACHE,
        plugins: [new ExpirationPlugin(STATIC_EXPIRATION)],
      }),
    );
  }
  scope.addEventListener('push', (event) => {
    const { title, options } = notificationFor(readPayload(event.data));
    event.waitUntil(scope.registration.showNotification(title, options));
  });
  scope.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(openTarget(scope, clickTarget(event.notification.data, scope.location.origin)));
  });
}

// esbuild `define` replaces `self.__WB_MANIFEST` (the cast is type-only) and NODE_ENV.
installWorker(
  self as unknown as WorkerScope,
  (self as unknown as { __WB_MANIFEST: Manifest }).__WB_MANIFEST,
  process.env.NODE_ENV === 'production',
);
