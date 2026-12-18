// Server-side lookup of the public brand info of the host a page is served on (S23-02d): the API
// route GET /brand/info (S23-02c) answers by Host. Used by the root layout metadata and the web app
// manifest, so the favicon, tab title and installed-app name follow the spa. Everything that can go
// wrong (no API address, bad host, timeout, non-200, bad body) gives null = the default brand; it
// never throws and never makes the page wait longer than BRAND_INFO_TIMEOUT_MS.
//
// `node:http`, not `fetch`: undici may replace a custom Host header, and the API picks the tenant
// from that header. Results are cached per host for a short time (and failures for a shorter one),
// concurrent requests for one host share a single call, and the cache is bounded.
import 'server-only';
import { brandInfoSchema, type BrandInfo } from '@spamkt/shared';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hostnameOf } from '../platform-host';

export const BRAND_INFO_TTL_MS = 15_000;
export const BRAND_INFO_FAILURE_TTL_MS = 5_000;
export const BRAND_INFO_MAX_HOSTS = 500;
export const BRAND_INFO_TIMEOUT_MS = 1_500;
const MAX_BODY_BYTES = 8192;

const cache = new Map<string, { value: BrandInfo | null; expires: number }>();
const inFlight = new Map<string, Promise<BrandInfo | null>>();
let warnedNoApi = false;

/** For tests. */
export function resetBrandInfoCache(): void {
  cache.clear();
  inFlight.clear();
  warnedNoApi = false;
}

/**
 * The Host header to ask the API about, or null when the default brand applies without any request:
 * empty or malformed, or the platform host (the Super Admin area has no tenant).
 */
export function brandHostOf(
  hostHeader: string | null | undefined,
  platformHost: string | undefined,
): string | null {
  const host = (hostHeader ?? '').trim().toLowerCase();
  if (host === '' || !/^[a-z0-9.-]+(:\d{1,5})?$/.test(host)) return null;
  const platform = hostnameOf(platformHost);
  if (platform !== '' && hostnameOf(host) === platform) return null;
  return host;
}

function apiBase(): URL | null {
  const raw = process.env.API_INTERNAL_URL?.trim();
  let url: URL | null = null;
  try {
    if (raw) url = new URL(raw);
  } catch {
    url = null;
  }
  if (url !== null && (url.protocol === 'http:' || url.protocol === 'https:')) return url;
  if (!warnedNoApi) {
    warnedNoApi = true;
    // eslint-disable-next-line no-console -- one startup-style warning; the web app has no logger
    console.warn(
      'API_INTERNAL_URL is not set to an http(s) URL: every host shows the default brand.',
    );
  }
  return null;
}

function fetchBrandInfo(base: URL, host: string): Promise<BrandInfo | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (value: BrandInfo | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };
    try {
      const send: typeof httpRequest =
        base.protocol === 'https:' ? (httpsRequest as unknown as typeof httpRequest) : httpRequest;
      const req = send(
        {
          hostname: base.hostname,
          port: base.port === '' ? undefined : base.port,
          path: '/brand/info',
          method: 'GET',
          headers: { host, accept: 'application/json' },
          timeout: BRAND_INFO_TIMEOUT_MS,
        },
        (res: IncomingMessage) => {
          const type = String(res.headers['content-type'] ?? '').toLowerCase();
          if (res.statusCode !== 200 || !type.includes('json')) {
            res.resume();
            req.destroy();
            done(null);
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              req.destroy();
              done(null);
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              const parsed = brandInfoSchema.safeParse(
                JSON.parse(Buffer.concat(chunks).toString('utf8')),
              );
              done(parsed.success ? parsed.data : null);
            } catch {
              done(null);
            }
          });
          res.on('error', () => done(null));
          res.on('close', () => done(null));
        },
      );
      req.on('timeout', () => {
        req.destroy();
        done(null);
      });
      req.on('error', () => done(null));
      // The socket idle timeout alone does not stop a server that trickles bytes.
      timer = setTimeout(() => {
        req.destroy();
        done(null);
      }, BRAND_INFO_TIMEOUT_MS);
      timer.unref?.();
      req.end();
    } catch {
      done(null);
    }
  });
}

function remember(host: string, value: BrandInfo | null): void {
  cache.delete(host);
  while (cache.size >= BRAND_INFO_MAX_HOSTS) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(host, {
    value,
    expires: Date.now() + (value === null ? BRAND_INFO_FAILURE_TTL_MS : BRAND_INFO_TTL_MS),
  });
}

/** The brand info of the page's host, or null for the default brand. Never throws. */
export async function getBrandInfo(
  hostHeader: string | null | undefined,
): Promise<BrandInfo | null> {
  const host = brandHostOf(hostHeader, process.env.PLATFORM_HOST);
  if (host === null) return null;
  const hit = cache.get(host);
  if (hit !== undefined && hit.expires > Date.now()) return hit.value;
  const pending = inFlight.get(host);
  if (pending !== undefined) return pending;
  const base = apiBase();
  if (base === null) return null;
  const call = fetchBrandInfo(base, host)
    .then((value) => {
      remember(host, value);
      return value;
    })
    .finally(() => {
      inFlight.delete(host);
    });
  inFlight.set(host, call);
  return call;
}
