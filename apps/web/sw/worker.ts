// Service worker (S0-11e), bundled with local Workbox by tooling/build-sw.mjs; served at /sw.js.
// Ports docs/research/web-push-wsm/ref/sw.js. Caches only the build's precache manifest (public
// shell, immutable Next static files): never HTML, RSC or API responses. A failed navigation is
// answered IN PLACE with the cached /offline.html (its "Thử lại", href="", reloads that URL). No
// skipWaiting: an update waits until no window uses the old worker. Push payloads are untrusted
// (safeText; generic copy unless kind, version and UUID check out; privacy = the server sends
// generic copy only). No getNotifications grouping (REPORT.md §2.1). Click targets are built here.
import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  matchPrecache,
  precacheAndRoute,
  type PrecacheEntry,
} from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

// Mirrors apps/api/src/modules/push/push-payload.ts (test/service-worker.test.ts checks they agree).
export const PUSH_PAYLOAD_VERSION = 1;
export const PUSH_KINDS: readonly string[] = ['diagnostic'];
export const PUSH_TITLE_MAX = 80;
export const PUSH_BODY_MAX = 160;
export const GENERIC_PUSH_TITLE = 'spamkt';
export const GENERIC_PUSH_BODY = 'Bạn có thông báo mới';
export const OFFLINE_URL = '/offline.html';
const ICON_URL = '/icons/icon-192.png';
const DIAGNOSTIC_PATH = '/push-check';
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
  readonly url: string;
  focus(): Promise<WindowClientLike>;
  navigate(url: string): Promise<WindowClientLike | null>;
}
export interface WorkerScope {
  readonly location: { readonly origin: string };
  readonly registration: {
    showNotification(title: string, options: NotificationOptions): Promise<void>;
  };
  readonly clients: {
    matchAll(options: WindowQuery): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener<K extends keyof WorkerEvents>(type: K, on: (e: WorkerEvents[K]) => void): void;
}
type WindowQuery = { type: 'window'; includeUncontrolled: boolean };
interface WorkerEvents {
  push: PushEventLike;
  notificationclick: NotificationClickLike;
}

const graphemes =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('vi', { granularity: 'grapheme' })
    : null;

/**
 * The API's safeText, again, because this file trusts no payload: strings only, NFC, format
 * characters removed (bidi overrides, zero-width; ZWNJ/ZWJ and emoji tags kept), whitespace and
 * control runs collapsed to one space (no fake second line), trimmed, cut to `max` graphemes.
 */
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
  const cut = parts
    .slice(0, max - 1)
    .join('')
    .trimEnd();
  return parts.length <= max ? text : `${cut}…`;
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
export function notificationFor(payload: unknown): { title: string; options: NotificationOptions } {
  const base = { icon: ICON_URL, lang: 'vi' };
  const known = target(payload);
  if (!known || (payload as Record<string, unknown>).v !== PUSH_PAYLOAD_VERSION) {
    return { title: GENERIC_PUSH_TITLE, options: { ...base, body: GENERIC_PUSH_BODY } };
  }
  const { title, body } = payload as Record<string, unknown>;
  const tag = `${known.kind}:${known.id}`;
  return {
    title: safeText(title, PUSH_TITLE_MAX, GENERIC_PUSH_TITLE),
    options: { ...base, tag, data: known, body: safeText(body, PUSH_BODY_MAX, GENERIC_PUSH_BODY) },
  };
}

/** Same-origin URL built from fixed paths and a revalidated UUID; never from a payload string. */
export function clickTarget(data: unknown, origin: string): string {
  const known = target(data);
  const path = known ? `${DIAGNOSTIC_PATH}?id=${known.id}` : FALLBACK_PATH;
  return new URL(path, origin).href;
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin; // not URL.parse: Safari before 18 lacks it
  } catch {
    return undefined;
  }
}

/** Reuses a window of this origin (navigate, then focus); otherwise, or if that fails, opens one. */
async function openTarget(scope: WorkerScope, url: string): Promise<void> {
  const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const existing = windows.find((client) => originOf(client.url) === scope.location.origin);
  if (existing) {
    try {
      const navigated = await existing.navigate(url);
      if (navigated) {
        await navigated.focus().catch(() => undefined);
        return;
      }
    } catch {
      // An uncontrolled window cannot be navigated by the worker: open a new one instead.
    }
  }
  await scope.clients.openWindow(url);
}

export function installWorker(scope: WorkerScope, manifest: (PrecacheEntry | string)[]): void {
  // cleanURLs off: /offline must not quietly serve /offline.html; only exact manifest URLs match.
  precacheAndRoute(manifest, { cleanURLs: false });
  cleanupOutdatedCaches();
  clientsClaim(); // first install only in practice: an update activates once old windows are gone

  registerRoute(
    ({ request }) => request.mode === 'navigate',
    async ({ request }) => {
      try {
        return await fetch(request);
      } catch {
        return (await matchPrecache(OFFLINE_URL)) ?? Response.error();
      }
    },
  );

  scope.addEventListener('push', (event) => {
    const { title, options } = notificationFor(readPayload(event.data));
    event.waitUntil(scope.registration.showNotification(title, options));
  });

  scope.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(openTarget(scope, clickTarget(event.notification.data, scope.location.origin)));
  });
}

// esbuild `define` replaces `self.__WB_MANIFEST` (the cast is type-only) with the build's manifest.
installWorker(
  self as unknown as WorkerScope,
  (self as unknown as { __WB_MANIFEST: (PrecacheEntry | string)[] }).__WB_MANIFEST,
);
