// Staff worker leaves /khach and /khach/* to the customer app; /khach-hang stays with staff.
// Service worker (S0-11e), bundled with local Workbox by tooling/build-sw.mjs; served at /sw.js.
// Ports web-push-wsm/ref/sw.js. Precaches the public shell only (install never waits on app chunks);
// /_next/static is cached on use (production); never HTML, RSC or API. A page navigation (GET)
// that fails on the network gets the cached /offline.html IN PLACE (its href="" reloads that URL).
// No skipWaiting. Payloads are untrusted: safeText, generic copy unless kind, version and UUID
// check out (privacy: the server sends generic copy). No getNotifications grouping (REPORT §2.1).
// S3-19a (US-PUSH-07; brainstorm §3.1; invariant 7): a click opens /hop-chat/<id>?push=<kind> (+ note=<ref>
// for a mention); the path, the marker and every value come from fixed text and revalidated UUIDs, never
// from a payload URL. The tag is per conversation. S3-19f: a diagnostic (test) push opens
// Settings → Thông báo (the dev-only check page is no target).
import { clientsClaim } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import { enable as enableNavigationPreload } from 'workbox-navigation-preload';
import { cleanupOutdatedCaches, matchPrecache, precacheAndRoute } from 'workbox-precaching';
import type { PrecacheEntry } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';
import { UUID } from '../lib/uuid';

// Mirrors apps/api/src/modules/push/push-payload.ts (test/service-worker.test.ts checks they agree).
export const PUSH_PAYLOAD_VERSION = 1;
export const PUSH_KINDS: readonly string[] = [
  'diagnostic',
  'message',
  'queue',
  'mention',
  'assigned',
  'sla',
  'appointment_pending',
  'appointment_pending_overdue',
  'appointment_assigned',
  'appointment_proposal_failed',
  'time_off_requested',
  'time_off_decided',
  'shift_changed',
  'appointments_affected',
  'campaign_pending_approval',
  'campaign_decided',
  'campaign_auto_paused',
  'campaign_ending',
  'campaign_ended',
  'inventory_alert',
];
export const APPOINTMENT_KINDS: readonly string[] = [
  'appointment_pending',
  'appointment_pending_overdue',
  'appointment_assigned',
  'appointment_proposal_failed',
];
export const SCHEDULE_KINDS: readonly string[] = [
  'time_off_requested',
  'time_off_decided',
  'shift_changed',
  'appointments_affected',
];
export const CAMPAIGN_KINDS: readonly string[] = [
  'campaign_pending_approval',
  'campaign_decided',
  'campaign_auto_paused',
  'campaign_ending',
  'campaign_ended',
];
export const INVENTORY_KINDS: readonly string[] = ['inventory_alert'];
export const PUSH_TITLE_MAX = 80;
export const PUSH_BODY_MAX = 160;
export const GENERIC_PUSH_TITLE = 'spamkt';
export const GENERIC_PUSH_BODY = 'Bạn có thông báo mới';
export const OFFLINE_URL = '/offline.html';
export const CUSTOMER_APP = /^\/khach(?:\/|$)/;
/** GET navigations outside the app shell, including public booking: network only, no offline page. */
export const NON_PAGE =
  /^\/(?:api(?:\/|$)|dat-lich(?:\/|$)|healthz$|readyz$|sw\.js$|dist\/|_next\/)/;
export const STATIC_CACHE = 'next-static';
const STATIC_EXPIRATION = { maxEntries: 200, maxAgeSeconds: 30 * 86_400, purgeOnQuotaError: true };
const ICON_URL = '/api/brand/icon/icon-192';
/** The five business kinds: same order as PUSH_SETTING_KINDS (test/service-worker.test.ts checks it). */
export const BUSINESS_KINDS: readonly string[] = [
  'message',
  'queue',
  'mention',
  'assigned',
  'sla',
  ...APPOINTMENT_KINDS,
  ...SCHEDULE_KINDS,
  ...CAMPAIGN_KINDS,
  ...INVENTORY_KINDS,
];
/** Query marker the signed-in shell reports and strips (lib/push/opened.ts). */
const MARKER = 'push';
/** Click path per notification kind; a kind without one (or anything else) opens FALLBACK_PATH. */
const conversation = (id: string) => `/hop-chat/${id}`; // business kinds: id is the conversation
export const CLICK_PATHS = new Map<string, (id: string) => string>([
  ['diagnostic', () => '/cai-dat/thong-bao'], // the test push: no id, no marker
  ['message', conversation],
  ['queue', conversation],
  ['mention', conversation],
  ['assigned', conversation],
  ['sla', conversation],
  ['appointment_pending', (id) => `/lich-hen?id=${id}`],
  ['appointment_pending_overdue', (id) => `/lich-hen?id=${id}`],
  ['appointment_assigned', (id) => `/lich-cua-toi?appointment=${id}`],
  ['appointment_proposal_failed', (id) => `/lich-hen?id=${id}`],
  ['time_off_requested', (id) => `/lich-lam-viec/nghi?request=${id}`],
  ['time_off_decided', (id) => `/lich-lam-viec/nghi?request=${id}`],
  ['shift_changed', (id) => `/lich-lam-viec?branch=${id}`],
  ['appointments_affected', (id) => `/lich-hen?branch=${id}`],
  // No /campaign/<id> page until S6-12b: the campaign kinds open the home page for now.
  ['campaign_pending_approval', () => '/'],
  ['campaign_decided', () => '/'],
  ['campaign_auto_paused', () => '/'],
  ['campaign_ending', () => '/'],
  ['campaign_ended', () => '/'],
  // No inventory alerts page until S8-16: open the home page for now.
  ['inventory_alert', () => '/'],
]);
const FALLBACK_PATH = '/';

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
  readonly url: string;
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

interface Target {
  kind: string;
  id: string;
  /** A mention's note id; only a lower-case UUID survives. */
  ref?: string;
}

/** `{ kind, id, ref? }` when `value` names a known kind with a UUID id; every other field is dropped. */
function target(value: unknown): Target | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { kind, id, ref } = value as Record<string, unknown>;
  if (typeof kind !== 'string' || !PUSH_KINDS.includes(kind)) return undefined;
  if (typeof id !== 'string' || !UUID.test(id)) return undefined;
  const known: Target = { kind, id: id.toLowerCase() };
  if (
    kind === 'mention' &&
    typeof ref === 'string' &&
    ref === ref.toLowerCase() &&
    UUID.test(ref)
  ) {
    known.ref = ref;
  }
  return known;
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
  // No monochrome (white on transparent) badge asset exists, so none is sent; Android shows its default.
  const base = { icon: ICON_URL, lang: 'vi' };
  const known = target(payload);
  if (!known || (payload as Record<string, unknown>).v !== PUSH_PAYLOAD_VERSION) {
    return { title: GENERIC_PUSH_TITLE, options: { ...base, body: GENERIC_PUSH_BODY } };
  }
  const { title, body } = payload as Record<string, unknown>;
  const text = safeText(body, PUSH_BODY_MAX, GENERIC_PUSH_BODY);
  // renotify: a later push with the same tag alerts again instead of replacing silently.
  const appointment = APPOINTMENT_KINDS.includes(known.kind);
  const group = appointment
    ? 'appointment'
    : SCHEDULE_KINDS.includes(known.kind)
      ? 'schedule'
      : CAMPAIGN_KINDS.includes(known.kind)
        ? 'campaign'
        : INVENTORY_KINDS.includes(known.kind)
          ? 'inventory'
          : BUSINESS_KINDS.includes(known.kind)
            ? 'conversation'
            : 'diagnostic';
  const tag =
    group === 'schedule' || group === 'campaign'
      ? `${group}:${known.kind}:${known.id}`
      : `${group}:${known.id}`;
  return {
    title: safeText(title, PUSH_TITLE_MAX, GENERIC_PUSH_TITLE),
    options: { ...base, tag, renotify: true, data: known, body: text },
  };
}

/** Same-origin URL built from fixed paths and a revalidated UUID; never from a payload string. */
export function clickTarget(data: unknown, origin: string): string {
  const known = target(data);
  const path = known && CLICK_PATHS.get(known.kind)?.(known.id);
  const markerless =
    known !== undefined &&
    (APPOINTMENT_KINDS.includes(known.kind) ||
      SCHEDULE_KINDS.includes(known.kind) ||
      CAMPAIGN_KINDS.includes(known.kind) ||
      INVENTORY_KINDS.includes(known.kind));
  const url = new URL(path ?? FALLBACK_PATH, origin);
  if (known && BUSINESS_KINDS.includes(known.kind) && path) {
    if (!markerless) url.searchParams.set(MARKER, known.kind);
    if (known.ref) url.searchParams.set('note', known.ref);
  }
  return url.href;
}

// navigate() needs a staff window this worker controls: take one (focused, else visible, else any), focus
// it while the click allows, then navigate. No controlled window (none, or only uncontrolled ones
// such as after Shift+Reload) or a failed step: open the target in a new window.
async function openTarget(scope: WorkerScope, url: string): Promise<void> {
  const controlled = await scope.clients.matchAll({ type: 'window', includeUncontrolled: false });
  const windows = controlled.filter((client) => !CUSTOMER_APP.test(new URL(client.url).pathname));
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

/**
 * The preloaded response (never discarded, so no second GET), else one fetch, however slow. Only an
 * app page that fails on the network gets the offline shell; other errors stay network errors.
 */
async function navigate(request: Request, event: unknown, page: boolean): Promise<Response> {
  const { preloadResponse } = (event ?? {}) as { preloadResponse?: Promise<Response | undefined> };
  const network = async () => (await preloadResponse?.catch(() => undefined)) ?? fetch(request);
  if (!page) return network();
  try {
    return await network();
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
      request.mode === 'navigate' && request.method === 'GET' && !CUSTOMER_APP.test(url.pathname),
    ({ request, event, url }) => navigate(request, event, !NON_PAGE.test(url.pathname)),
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
