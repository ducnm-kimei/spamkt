// Bounded download of one Zalo CDN attachment (MessagingChannel.downloadMedia; #69, invariants 5,
// 7, 10). Only an https URL on an allowlisted Zalo CDN host, scoped to the account that serves it,
// ever reaches the fetcher. Decisions:
// • Hosts: suffixes observed in the spike (REPORT.md item 2: `*.zdn.vn`, `*.dlmd.me`), default
//   port only, no credentials, no IP literal. Conservative: the j2 owner checklist confirms them.
//   The names are Zalo's; a DNS answer pointing them at a private address is not re-checked here.
// • Redirects are refused, not followed (`redirect: 'manual'`, any 3xx or `redirected` fails):
//   nothing observed redirects, and refusing leaves no second URL to validate.
// • Bounds: Content-Length above maxBytes fails before the body is read; the streamed count
//   aborts past maxBytes; one overall timeout aborts the request and the body read.
// • contentType: known media types pass, anything else (text/html, SVG, malformed) is stored as
//   application/octet-stream, so a stored file is never served as an active document.
// • Errors carry a stable code only: never the URL, a header or a byte of the body.
// Not a send: it never touches the per-account send queue or its quota (send-queue.ts passes
// downloadMedia straight to the adapter); CDN fetches are not Zalo API calls.
import {
  mediaDownloadOptionsSchema,
  mediaRefSchema,
  type AccountScope,
  type MediaDownload,
  type MediaDownloadOptions,
} from '@spamkt/shared';
import type { Scheduler } from '../session/lifecycle.js';

export const ZALO_CDN_HOST_SUFFIXES: readonly string[] = ['zdn.vn', 'dlmd.me'];
/** A 21.9 MB video downloaded in the spike; 50 MiB at a slow 1 MB/s still fits. */
export const DEFAULT_MEDIA_TIMEOUT_MS = 60_000;

export type MediaErrorCode =
  | 'invalid_ref'
  | 'not_started'
  | 'scope_mismatch'
  | 'host_not_allowed'
  | 'redirect_refused'
  | 'http_error'
  | 'too_large'
  | 'timeout'
  | 'fetch_failed';

export class MediaError extends Error {
  constructor(readonly code: MediaErrorCode) {
    super(code);
    this.name = 'MediaError';
  }
}

export interface MediaRequestInit {
  method: 'GET';
  redirect: 'manual';
  credentials: 'omit';
  signal: AbortSignal;
}
export interface MediaResponse {
  status: number;
  redirected?: boolean;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}
/** `globalThis.fetch` in production; tests inject a fake (no network, invariant 10). */
export type MediaFetch = (url: string, init: MediaRequestInit) => Promise<MediaResponse>;

export interface MediaDeps {
  account: AccountScope | null; // the account this channel serves; null before start()
  fetch: MediaFetch;
  scheduler: Scheduler;
  timeoutMs?: number;
}

const SAFE_TYPES = new Set([
  ...['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif'],
  ...['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'],
  ...['audio/aac', 'audio/mp4', 'audio/x-m4a', 'audio/mpeg', 'audio/ogg', 'audio/wav'],
  'application/pdf',
]);
const FALLBACK_TYPE = 'application/octet-stream';

/** The fetchable URL, or null: https, an allowlisted host, default port, no credentials. */
export function allowedMediaUrl(href: string): string | null {
  const url = URL.parse(href);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  // WHATWG URL turns every IPv4 form into a dotted quad and IPv6 into `[...]`.
  if (host.startsWith('[') || /^[\d.]+$/.test(host)) return null;
  const ok = ZALO_CDN_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  if (!ok) return null;
  url.hash = '';
  return url.href;
}

export function safeContentType(header: string | null): string {
  const type = (header ?? '').split(';')[0]!.trim().toLowerCase();
  return SAFE_TYPES.has(type) ? type : FALLBACK_TYPE;
}

export async function downloadMedia(
  ref: unknown,
  options: MediaDownloadOptions | undefined,
  deps: MediaDeps,
): Promise<MediaDownload> {
  const parsed = mediaRefSchema.safeParse(ref);
  if (!parsed.success) throw new MediaError('invalid_ref');
  const opts = mediaDownloadOptionsSchema.safeParse(options);
  if (!opts.success) throw new MediaError('invalid_ref');
  const { maxBytes } = opts.data;
  const { account } = deps;
  if (!account) throw new MediaError('not_started');
  const { tenantId, channelAccountId, href } = parsed.data;
  // Only the account that produced a reference resolves it (invariant 1).
  if (tenantId !== account.tenantId || channelAccountId !== account.channelAccountId) {
    throw new MediaError('scope_mismatch');
  }
  const url = allowedMediaUrl(href);
  if (!url) throw new MediaError('host_not_allowed');

  const abort = new AbortController();
  let timedOut = false;
  // Rejects on the timeout; the abort in `finally` settles it unobserved.
  const aborted = new Promise<never>((_, reject) => {
    abort.signal.addEventListener('abort', () => reject(new MediaError('timeout')));
  });
  aborted.catch(() => undefined);
  const timer = deps.scheduler.setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, deps.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);
  // Every await races the abort: a fetcher or stream that ignores the signal still stops here.
  const bounded = <T>(p: Promise<T>) => Promise.race([p, aborted]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const init = { method: 'GET', redirect: 'manual', credentials: 'omit', signal: abort.signal };
    const res = await bounded(deps.fetch(url, init as MediaRequestInit));
    if (res.redirected === true || (res.status >= 300 && res.status < 400)) {
      throw new MediaError('redirect_refused');
    }
    if (res.status !== 200) throw new MediaError('http_error');
    const declared = res.headers.get('content-length');
    if (declared !== null && !(/^\d+$/.test(declared.trim()) && Number(declared) <= maxBytes)) {
      throw new MediaError('too_large');
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    reader = res.body?.getReader();
    for (;;) {
      if (!reader) break;
      const { done, value } = await bounded(reader.read());
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new MediaError('too_large');
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) bytes.set(c, (at += c.byteLength) - c.byteLength);
    return { contentType: safeContentType(res.headers.get('content-type')), bytes };
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError(timedOut ? 'timeout' : 'fetch_failed'); // the cause may hold the URL
  } finally {
    deps.scheduler.clearTimeout(timer);
    abort.abort();
    reader?.cancel().catch(() => undefined);
  }
}
