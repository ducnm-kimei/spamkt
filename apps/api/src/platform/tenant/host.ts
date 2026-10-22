// Host → tenant, the pure half of request tenant resolution (S0-09b; architecture.md §4):
//
//   normalizeHost(req.headers.host, hostValues)  raw Host header → canonical hostname, or undefined
//   new TenantDirectory({ lookup }).resolve(host) canonical hostname → tenant id (or null), cached
//
// Only the raw Host header is ever read: Forwarded, X-Forwarded-Host, query parameters and any
// caller-supplied tenant header never select a tenant. Every malformed value (missing or repeated
// Host, non-ASCII bytes, whitespace, control characters, commas, URL syntax, credentials, paths, a
// bad port, IP literals in any notation, invalid DNS labels) is simply undefined, so callers answer
// it exactly like an unknown host and nothing about the value is echoed or logged. Node decodes
// header bytes as latin1, so a Unicode name sent as raw UTF-8 arrives as mojibake: only ASCII is
// accepted, and an IDN must be sent as its punycode A-labels (what browsers and HTTP clients do).
//
// The directory caches, on a monotonic clock measured from when each lookup started (a hit never
// extends an entry):
// - positive answers (hostname → tenant) for CACHE_TTL_MS, at most CACHE_MAX (LRU). A directory
//   edit is visible within five minutes; restarting the API makes it visible at once (no
//   distributed invalidation in S0). When the refresh of an expired entry fails, the old tenant is
//   still served for up to STALE_GRACE_MS after expiry (a short database outage does not take every
//   tenant down), then the failure is passed on.
// - misses (no tenant) for MISS_TTL_MS, at most MISS_MAX, in a separate LRU: a flood of unknown
//   hosts neither evicts tenants nor reaches the database on every request. Failures are never
//   cached.
// Concurrent lookups of one hostname share one database call (single-flight). Pending lookups are
// capped separately for refreshes of known (cached, expired) hostnames and for unknown ones, so a
// flood of random hosts cannot starve a known tenant: beyond its cap, a request fails fast with
// HOST_LOOKUP_BUSY (503) instead of queueing without bound behind the 2-connection lookup pool (a
// known one is served stale within the grace instead). Busy and stale events are logged as a warn
// at most once per WARN_INTERVAL_MS each (code and count only, never a hostname).
import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { type AppLogger, LOG } from '@spamkt/logger';
import { isCanonicalHostname } from '../../db/schema/index.js';
import { DbAccessError } from '../db/index.js';

/** Longest raw Host value considered: a 253-character name, a trailing dot and ":65535". */
export const HOST_HEADER_MAX = 260;
/** Raw Host: ASCII letters, digits, '.', '-' and an optional port. Anything else (non-ASCII, space,
 * control, ',', '/', '\\', '@', '?', '#', '%', '[', ']', '_', a second ':') is refused. */
const RAW_HOST = /^([A-Za-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/;

/**
 * The canonical hostname (schema.isCanonicalHostname: lower-case ASCII, IDN as punycode, no port,
 * no trailing dot) of a raw Host header, or undefined when it is missing, repeated or malformed.
 * `values` are every Host value of the request (from rawHeaders): more than one is refused, since
 * Node keeps only the first in `req.headers.host`.
 */
export function normalizeHost(
  host: string | undefined,
  values: readonly string[],
): string | undefined {
  if (host === undefined || values.length !== 1 || values[0] !== host) return undefined;
  if (host.length > HOST_HEADER_MAX) return undefined;
  const match = RAW_HOST.exec(host);
  if (!match) return undefined;
  const [, rawName, port] = match;
  if (port !== undefined && Number(port) > 65_535) return undefined;
  // One terminal DNS dot is the same name. WHATWG domain-to-ASCII lower-cases and turns numeric
  // forms (127.1, 0x7f.0.0.1) into dotted IPv4; the canonical check (the CHECK of tenant_domains)
  // then refuses empty labels, a remaining dot, bad hyphens, long labels and numeric last labels.
  const name = rawName!.endsWith('.') ? rawName!.slice(0, -1) : rawName!;
  const ascii = domainToASCII(name);
  return isCanonicalHostname(ascii) && isIP(ascii) === 0 ? ascii : undefined;
}

/** Most hostnames kept in the positive cache (least recently used evicted first). */
export const CACHE_MAX = 1024;
/** Absolute lifetime of a cached hostname → tenant answer. */
export const CACHE_TTL_MS = 300_000;
/** How long after expiry a tenant is still served when its refresh fails. */
export const STALE_GRACE_MS = 60_000;
/** Most unknown hostnames kept in the miss cache, and how long a miss is remembered. */
export const MISS_MAX = 1024;
export const MISS_TTL_MS = 30_000;
/** Most distinct unknown hostnames being looked up at once (waiters on one hostname share one). */
export const PENDING_MAX = 16;
/** Most distinct known hostnames being refreshed at once: never taken by unknown hostnames. */
export const REFRESH_PENDING_MAX = 16;
/** Busy and stale events are logged at most once per this interval (each). */
export const WARN_INTERVAL_MS = 60_000;

export interface TenantDirectoryOptions {
  /** canonical hostname → tenant id or null; lookupTenantByHost in production. */
  readonly lookup: (host: string) => Promise<string | null>;
  /** Receives the rate-limited busy/stale warnings; none are logged without it. */
  readonly logger?: AppLogger;
  /** Monotonic milliseconds (tests inject a fake clock). */
  readonly now?: () => number;
  readonly max?: number;
  readonly ttlMs?: number;
  readonly staleGraceMs?: number;
  readonly missMax?: number;
  readonly missTtlMs?: number;
  readonly pendingMax?: number;
  readonly refreshPendingMax?: number;
}

type Entry = { tenantId: string; expires: number };
type DegradedCode = 'HOST_LOOKUP_BUSY' | 'HOST_LOOKUP_STALE';

/** Bounded, absolute-TTL LRU caches (tenants, misses) with bounded single-flight lookups. */
export class TenantDirectory {
  private readonly entries = new Map<string, Entry>();
  private readonly misses = new Map<string, number>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private pendingUnknown = 0;
  private pendingRefresh = 0;
  /** Bumped by clear(): a lookup that started before it never fills a cache after it. */
  private generation = 0;
  private readonly warned = new Map<DegradedCode, { at: number; count: number }>();
  private readonly lookup: TenantDirectoryOptions['lookup'];
  private readonly logger: AppLogger | undefined;
  private readonly now: () => number;
  private readonly max: number;
  private readonly ttlMs: number;
  private readonly staleGraceMs: number;
  private readonly missMax: number;
  private readonly missTtlMs: number;
  private readonly pendingMax: number;
  private readonly refreshPendingMax: number;

  constructor(options: TenantDirectoryOptions) {
    this.lookup = options.lookup;
    this.logger = options.logger;
    this.now = options.now ?? (() => performance.now());
    this.max = options.max ?? CACHE_MAX;
    this.ttlMs = options.ttlMs ?? CACHE_TTL_MS;
    this.staleGraceMs = options.staleGraceMs ?? STALE_GRACE_MS;
    this.missMax = options.missMax ?? MISS_MAX;
    this.missTtlMs = options.missTtlMs ?? MISS_TTL_MS;
    this.pendingMax = options.pendingMax ?? PENDING_MAX;
    this.refreshPendingMax = options.refreshPendingMax ?? REFRESH_PENDING_MAX;
  }

  /** Cached or looked-up tenant id of a canonical hostname, or null when none is registered.
   * Rejects with the lookup's error (unless a stale tenant may be served), or DbAccessError
   * HOST_LOOKUP_BUSY when too many lookups of its kind are pending. */
  resolve(host: string): Promise<string | null> {
    const now = this.now();
    const hit = this.entries.get(host);
    if (hit !== undefined) {
      this.entries.delete(host);
      this.entries.set(host, hit); // most recently used; expiry unchanged
      if (now < hit.expires) return Promise.resolve(hit.tenantId);
    }
    const missUntil = this.misses.get(host);
    if (missUntil !== undefined) {
      this.misses.delete(host);
      if (now < missUntil) {
        this.misses.set(host, missUntil);
        return Promise.resolve(null);
      }
    }
    const shared = this.pending.get(host);
    if (shared !== undefined) return shared;
    const known = hit !== undefined;
    if (
      known ? this.pendingRefresh >= this.refreshPendingMax : this.pendingUnknown >= this.pendingMax
    ) {
      this.warn('HOST_LOOKUP_BUSY');
      if (known && this.servable(hit, now)) return Promise.resolve(hit.tenantId);
      return Promise.reject(new DbAccessError('HOST_LOOKUP_BUSY'));
    }
    const generation = this.generation;
    if (known) this.pendingRefresh++;
    else this.pendingUnknown++;
    const lookup: Promise<string | null> = Promise.resolve()
      .then(() => this.lookup(host))
      .then(
        (tenantId) => {
          if (generation === this.generation) this.store(host, tenantId, now);
          return tenantId;
        },
        (error: unknown) => {
          // Only the entry this refresh started from, while it is within its grace.
          const stale = this.entries.get(host);
          if (stale !== undefined && stale === hit && this.servable(stale, this.now())) {
            this.warn('HOST_LOOKUP_STALE');
            return stale.tenantId;
          }
          throw error;
        },
      )
      .finally(() => {
        if (known) this.pendingRefresh--;
        else this.pendingUnknown--;
        if (this.pending.get(host) === lookup) this.pending.delete(host);
      });
    this.pending.set(host, lookup);
    return lookup;
  }

  /** Forgets every cached answer (shutdown); in-flight lookups finish but fill nothing. */
  clear(): void {
    this.generation++;
    this.entries.clear();
    this.misses.clear();
  }

  /** Cached tenants (tests and diagnostics; never the hostnames themselves). */
  get size(): number {
    return this.entries.size;
  }

  /** Cached misses (tests and diagnostics). */
  get missSize(): number {
    return this.misses.size;
  }

  private servable(entry: Entry, now: number): boolean {
    return now < entry.expires + this.staleGraceMs;
  }

  private store(host: string, tenantId: string | null, started: number): void {
    this.entries.delete(host);
    this.misses.delete(host);
    if (tenantId === null) setBounded(this.misses, host, started + this.missTtlMs, this.missMax);
    else setBounded(this.entries, host, { tenantId, expires: started + this.ttlMs }, this.max);
  }

  /** A warn per code at most once per WARN_INTERVAL_MS, with how many events it stands for. */
  private warn(code: DegradedCode): void {
    const now = this.now();
    const last = this.warned.get(code);
    if (last !== undefined && now - last.at < WARN_INTERVAL_MS) {
      last.count++;
      return;
    }
    const count = (last?.count ?? 0) + 1;
    this.warned.set(code, { at: now, count: 0 });
    this.logger?.warn(LOG.tenantLookupDegraded, { code, count });
  }
}

/** Inserts `key` as the most recent entry, evicting the least recently used beyond `max`. */
function setBounded<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}
