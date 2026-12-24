// Bounded download of one Zalo CDN attachment (MessagingChannel.downloadMedia; #69, invariants 5,
// 7, 10). Only an https URL on an allowlisted Zalo CDN host, scoped to the account that serves it,
// ever reaches the fetcher. Decisions:
// • Hosts: suffixes observed in the spike (REPORT.md item 2: `*.zdn.vn`, `*.dlmd.me`) and in the
//   S2-20 owner acceptance (B5: `share.file` from `*.dlfl.vn`), default port only; https, no
//   credentials, no IP literal or localhost come from mediaRefSchema (and no IP literal ends in an
//   allowlisted suffix). Conservative: only hosts seen serving real attachments are added
//   (`*.zadn.vn` serves sticker images resolved by the gateway, ported from workshopman-crm S14-14).
//   Connection-level address vetting is supplied by the API fetcher, outside this shared reader.
// • Redirects are followed by hand (`redirect: 'manual'`), at most MAX_MEDIA_REDIRECTS: the CDN
//   answers 301 to a mirror domain (`zdn.vn` → `zadn.vn`, `dlmd.me` → `mdchat.me`, `dlfl.vn` →
//   `flchat.vn`, observed 23/12/2026). Every hop must be https without credentials on an
//   allowlisted host, and goes through the same fetcher, so it is address-vetted again. Anything
//   else, or `redirected` (the fetcher followed it itself), is `redirect_refused`.
// • Bounds: Content-Length above maxBytes fails before the body is read; the streamed count
//   aborts past maxBytes; one overall timeout aborts the request and the body read. A declared
//   length is allocated once and filled in place (peak ≈ maxBytes); a body that disagrees with it
//   is `bad_response`.
// • An empty body, a text/html or text/plain answer, or a body that sniffs as HTML is
//   `bad_content` (retryable): an expired link's error page is never stored as the attachment.
// • contentType: known media types pass, anything else (SVG, malformed) is stored as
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
} from './messaging.ts';

export const ZALO_CDN_HOST_SUFFIXES: readonly string[] = [
  'zdn.vn',
  'dlmd.me',
  'dlfl.vn',
  'zadn.vn',
  'mdchat.me',
  'flchat.vn',
];
const MAX_MEDIA_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** A 21.9 MB video downloaded in the spike; 50 MiB at a slow 1 MB/s still fits. */
export const DEFAULT_MEDIA_TIMEOUT_MS = 60_000;

export type MediaErrorCode =
  | 'invalid_ref' // drop the reference
  | 'invalid_options' // a caller bug
  | 'not_started' // no account bound: before start(), after stop() or a session end
  | 'scope_mismatch'
  | 'address_not_allowed'
  | 'host_not_allowed'
  | 'redirect_refused'
  | 'http_error'
  | 'bad_response' // unreadable Content-Length or a body that disagrees with it
  | 'bad_content' // empty or an error page: retryable while the link lives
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

export interface MediaScheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const PERMANENT_MEDIA_ERRORS = [
  'invalid_ref',
  'invalid_options',
  'host_not_allowed',
  'address_not_allowed',
  'redirect_refused',
  'too_large',
  'scope_mismatch',
] as const satisfies readonly MediaErrorCode[];

export interface MediaDeps {
  account: AccountScope | null; // the account this channel serves; null when none is bound
  fetch: MediaFetch;
  scheduler: MediaScheduler;
  timeoutMs?: number | undefined; // range-checked by the adapter
}

const SAFE_TYPES = new Set([
  ...['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif'],
  ...['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'],
  ...['audio/aac', 'audio/mp4', 'audio/x-m4a', 'audio/mpeg', 'audio/ogg', 'audio/wav'],
  'application/pdf',
]);
const FALLBACK_TYPE = 'application/octet-stream';
const ERROR_PAGE_TYPES = new Set(['text/html', 'text/plain']);
const HTML_STARTS = ['<!doctype html', '<html', '<head', '<body', '<title', '<script'];

/** The fetchable URL of an href mediaRefSchema accepted, or null: allowlisted host, default port. */
export function allowedMediaUrl(href: string): string | null {
  const url = URL.parse(href);
  if (!url || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!ZALO_CDN_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) return null;
  url.hash = '';
  return url.href;
}

/** The next URL of a redirect answer, held to the same rules as the first one, or null. */
function redirectTarget(res: MediaResponse, from: string): string | null {
  const location = res.headers.get('location');
  if (!REDIRECT_STATUSES.has(res.status) || !location) return null;
  const url = URL.parse(location, from);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return null;
  return allowedMediaUrl(url.href);
}

const mimeOf = (header: string | null) => (header ?? '').split(';')[0]!.trim().toLowerCase();

export function safeContentType(header: string | null): string {
  const type = mimeOf(header);
  return SAFE_TYPES.has(type) ? type : FALLBACK_TYPE;
}

/** True when the body starts (after a BOM and whitespace) like an HTML document. */
export function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 512));
  const text = head.replace(/^(\u00ef\u00bb\u00bf)?\s*/, '').toLowerCase();
  return HTML_STARTS.some((start) => text.startsWith(start));
}

export async function downloadMedia(
  ref: unknown,
  options: MediaDownloadOptions | undefined,
  deps: MediaDeps,
): Promise<MediaDownload> {
  const opts = mediaDownloadOptionsSchema.safeParse(options);
  if (!opts.success) throw new MediaError('invalid_options');
  const { maxBytes } = opts.data;
  const parsed = mediaRefSchema.safeParse(ref);
  if (!parsed.success) throw new MediaError('invalid_ref');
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
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // One listener: the timeout (or the end, in `finally`) settles the fetch race and cancels the
  // body, which ends a pending read; each read then checks `timedOut`.
  const stopped = new Promise<never>((_, reject) =>
    abort.signal.addEventListener('abort', () => {
      reader?.cancel().catch(() => undefined);
      reject(new MediaError('timeout'));
    }),
  );
  stopped.catch(() => undefined);
  const timer = deps.scheduler.setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, deps.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS);
  try {
    const init = { method: 'GET', redirect: 'manual', credentials: 'omit', signal: abort.signal };
    // Raced: a fetcher that ignores the signal still stops at the timeout.
    let target = url;
    let res = await Promise.race([deps.fetch(target, init as MediaRequestInit), stopped]);
    for (let hops = 0; res.redirected === true || (res.status >= 300 && res.status < 400); hops++) {
      const next =
        res.redirected === true || hops >= MAX_MEDIA_REDIRECTS ? null : redirectTarget(res, target);
      res.body?.cancel().catch(() => undefined);
      if (!next) throw new MediaError('redirect_refused');
      target = next;
      res = await Promise.race([deps.fetch(target, init as MediaRequestInit), stopped]);
    }
    if (res.status !== 200) throw new MediaError('http_error');
    if (ERROR_PAGE_TYPES.has(mimeOf(res.headers.get('content-type')))) {
      throw new MediaError('bad_content');
    }
    const header = res.headers.get('content-length');
    const declared = header === null ? null : /^\d+$/.test(header.trim()) ? Number(header) : NaN;
    if (Number.isNaN(declared)) throw new MediaError('bad_response');
    if (declared !== null && declared > maxBytes) throw new MediaError('too_large');
    if (declared === 0) throw new MediaError('bad_content');

    // Known length: one buffer, filled in place. Unknown: chunks, joined at the end.
    const buffer = declared === null ? null : new Uint8Array(declared);
    const chunks: Uint8Array[] = [];
    let total = 0;
    reader = res.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (timedOut) throw new MediaError('timeout');
      if (done) break;
      if (total + value.byteLength > maxBytes) throw new MediaError('too_large');
      if (buffer) {
        if (total + value.byteLength > buffer.byteLength) throw new MediaError('bad_response');
        buffer.set(value, total);
      } else {
        chunks.push(value);
      }
      total += value.byteLength;
    }
    if (total === 0) throw new MediaError('bad_content');
    if (buffer && total !== buffer.byteLength) throw new MediaError('bad_response'); // truncated
    let bytes = buffer;
    if (!bytes) {
      bytes = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.byteLength;
      }
    }
    if (looksLikeHtml(bytes)) throw new MediaError('bad_content');
    return { contentType: safeContentType(res.headers.get('content-type')), bytes };
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError(timedOut ? 'timeout' : 'fetch_failed'); // the cause may hold the URL
  } finally {
    deps.scheduler.clearTimeout(timer);
    abort.abort(); // also cancels the body
  }
}

/** Identify media from its leading bytes alone; unknown bytes remain opaque. */
export function sniffMediaType(bytes: Uint8Array): string {
  const at = (offset: number, ...signature: number[]) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  const text = (offset: number, value: string) =>
    at(offset, ...Array.from(value, (char) => char.charCodeAt(0)));
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (text(0, 'GIF87a') || text(0, 'GIF89a')) return 'image/gif';
  if (text(0, 'RIFF') && text(8, 'WEBP')) return 'image/webp';
  if (text(4, 'ftyp') && bytes.length >= 12) {
    const brand = new TextDecoder('latin1').decode(bytes.subarray(8, 12));
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (['mif1', 'msf1'].includes(brand)) return 'image/heif';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand.startsWith('3gp')) return 'video/3gpp';
    if (brand === 'M4A ') return 'audio/mp4';
    return 'video/mp4';
  }
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'video/webm';
  if (at(0, 0xff, 0xf1) || at(0, 0xff, 0xf9)) return 'audio/aac';
  if (text(0, 'ID3') || [0xfb, 0xf3, 0xf2].some((b) => at(0, 0xff, b))) return 'audio/mpeg';
  if (text(0, 'OggS')) return 'audio/ogg';
  if (text(0, 'RIFF') && text(8, 'WAVE')) return 'audio/wav';
  if (text(0, '%PDF-')) return 'application/pdf';
  return FALLBACK_TYPE;
}
