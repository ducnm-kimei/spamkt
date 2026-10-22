// Host → tenant, the pure half of request tenant resolution (S0-09b; architecture.md §4):
//
//   normalizeHost(req.headers.host, hostValues)  raw Host header → canonical hostname, or undefined
//   new TenantDirectory({ lookup }).resolve(host) canonical hostname → tenant id (or null), cached
//
// Only the raw Host header is ever read: Forwarded, X-Forwarded-Host, query parameters and any
// caller-supplied tenant header never select a tenant. Every malformed value (missing or repeated
// Host, whitespace, control characters, commas, URL syntax, credentials, paths, a bad port, IP
// literals in any notation, invalid DNS labels) is simply undefined, so callers answer it exactly
// like an unknown host and nothing about the value is echoed or logged.
//
// The cache holds positive answers only (a hostname that resolved to a tenant), at most CACHE_MAX
// entries, each for CACHE_TTL_MS measured on a monotonic clock from when it was looked up: a hit
// never extends it. A directory edit is therefore visible within five minutes; restarting the API
// processes makes it visible at once (no distributed invalidation in S0). Misses and failures are
// never cached. Concurrent lookups of one hostname share one database call (single-flight), and at
// most PENDING_MAX distinct hostnames are looked up at once: beyond that a request fails fast with
// HOST_LOOKUP_FAILED (503) instead of queueing without bound behind the 2-connection lookup pool.
import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { isCanonicalHostname } from '../../db/schema/index.js';
import { DbAccessError } from '../db/index.js';

/** Longest raw Host value considered: a 253-character name, a trailing dot and ":65535". */
export const HOST_HEADER_MAX = 260;
/** Raw name characters before IDN conversion: letters and digits of any script, '.', '-'. Anything
 * else (space, control, ',', '/', '\\', '@', '?', '#', '%', '[', ']', '_', a second ':') is refused. */
const RAW_HOST = /^([\p{L}\p{M}\p{N}.-]+)(?::([1-9][0-9]{0,4}))?$/u;

/**
 * The canonical hostname (schema.isCanonicalHostname: lower-case ASCII, IDN as punycode, no port,
 * no trailing dot) of a raw Host header, or undefined when it is missing, repeated or malformed.
 * `values` are every Host value of the request (from rawHeaders): more than one is refused, since
 * Node keeps only the first in `req.headers.host`.
 */
export function normalizeHost(
  host: string | undefined,
  values: readonly string[] = host === undefined ? [] : [host],
): string | undefined {
  if (host === undefined || values.length !== 1 || values[0] !== host) return undefined;
  if (host.length > HOST_HEADER_MAX) return undefined;
  const match = RAW_HOST.exec(host);
  if (!match) return undefined;
  const [, rawName, port] = match;
  if (port !== undefined && Number(port) > 65_535) return undefined;
  // One terminal DNS dot is the same name; an empty label anywhere else is invalid.
  const name = rawName!.endsWith('.') ? rawName!.slice(0, -1) : rawName!;
  if (name === '' || name.startsWith('.') || name.includes('..') || isIP(name) !== 0) {
    return undefined;
  }
  // WHATWG domain-to-ASCII (UTS #46): lower-cases, maps IDN to punycode, returns '' for an invalid
  // name, and turns numeric forms (127.1, 0x7f.0.0.1) into dotted IPv4, which the canonical check
  // then refuses (numeric last label). Validation above runs first, so the permissive parser only
  // ever sees a bare name.
  const ascii = domainToASCII(name);
  return isCanonicalHostname(ascii) && isIP(ascii) === 0 ? ascii : undefined;
}

/** Most hostnames kept in the positive cache (least recently used evicted first). */
export const CACHE_MAX = 1024;
/** Absolute lifetime of a cached hostname → tenant answer. */
export const CACHE_TTL_MS = 300_000;
/** Most distinct hostnames being looked up at once (waiters on the same hostname share one). */
export const PENDING_MAX = 32;

export interface TenantDirectoryOptions {
  /** canonical hostname → tenant id or null; lookupTenantByHost in production. */
  readonly lookup: (host: string) => Promise<string | null>;
  /** Monotonic milliseconds (tests inject a fake clock). */
  readonly now?: () => number;
  readonly max?: number;
  readonly ttlMs?: number;
  readonly pendingMax?: number;
}

/** Positive-only, bounded, absolute-TTL LRU cache with bounded single-flight lookups. */
export class TenantDirectory {
  private readonly entries = new Map<string, { tenantId: string; expires: number }>();
  private readonly pending = new Map<string, Promise<string | null>>();
  /** Bumped by clear(): a lookup that started before it never fills the cache after it. */
  private generation = 0;
  private readonly lookup: TenantDirectoryOptions['lookup'];
  private readonly now: () => number;
  private readonly max: number;
  private readonly ttlMs: number;
  private readonly pendingMax: number;

  constructor(options: TenantDirectoryOptions) {
    this.lookup = options.lookup;
    this.now = options.now ?? (() => performance.now());
    this.max = options.max ?? CACHE_MAX;
    this.ttlMs = options.ttlMs ?? CACHE_TTL_MS;
    this.pendingMax = options.pendingMax ?? PENDING_MAX;
  }

  /** Cached or looked-up tenant id of a canonical hostname, or null when none is registered.
   * Rejects with the lookup's error, or DbAccessError HOST_LOOKUP_FAILED when too many lookups are
   * pending. */
  resolve(host: string): Promise<string | null> {
    const hit = this.entries.get(host);
    if (hit !== undefined) {
      this.entries.delete(host);
      if (this.now() < hit.expires) {
        this.entries.set(host, hit); // most recently used; expiry unchanged
        return Promise.resolve(hit.tenantId);
      }
    }
    const shared = this.pending.get(host);
    if (shared !== undefined) return shared;
    if (this.pending.size >= this.pendingMax) {
      return Promise.reject(new DbAccessError('HOST_LOOKUP_FAILED'));
    }
    const generation = this.generation;
    const started = this.now();
    const lookup: Promise<string | null> = Promise.resolve()
      .then(() => this.lookup(host))
      .then((tenantId) => {
        if (tenantId !== null && generation === this.generation)
          this.store(host, tenantId, started);
        return tenantId;
      })
      .finally(() => {
        if (this.pending.get(host) === lookup) this.pending.delete(host);
      });
    this.pending.set(host, lookup);
    return lookup;
  }

  /** Forgets every cached answer (shutdown); in-flight lookups no longer fill the cache. */
  clear(): void {
    this.generation++;
    this.entries.clear();
    this.pending.clear();
  }

  /** Cached hostnames (tests and diagnostics; never the hostnames themselves). */
  get size(): number {
    return this.entries.size;
  }

  private store(host: string, tenantId: string, started: number): void {
    this.entries.delete(host);
    while (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(host, { tenantId, expires: started + this.ttlMs });
  }
}
