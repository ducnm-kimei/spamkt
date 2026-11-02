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
// The directory caches (monotonic clock, from when each lookup started; a hit never extends):
// - tenants for CACHE_TTL_MS, at most CACHE_MAX (LRU): a directory edit shows within five minutes,
//   or at once after a restart. If an expired entry's refresh fails, the old tenant is served for up
//   to STALE_GRACE_MS after expiry: at once (stale-while-revalidate), refreshed in the background at
//   most once per STALE_RETRY_MS, so a database outage adds no per-request latency.
// - misses for MISS_TTL_MS, at most MISS_MAX, in a separate LRU: random hosts neither evict tenants
//   nor reach the database on every request. Failures are never cached.
// One hostname's concurrent lookups share one call (single-flight), run outside the first caller's
// async context (a caller inside withTenant fails alone, TX_NESTED). Known hostnames (cached, even
// expired, or a tenant within RECENT_TTL_MS: RECENT_MAX, LRU) take the priority lane
// (lookupTenantByHost's own 1-connection pool, REFRESH_PENDING_MAX pending), unknown ones the other
// (PENDING_MAX): random hosts never delay a known tenant, even evicted. After a restart the set is
// empty, so each tenant's first request takes the unknown lane (accepted). Beyond its cap a request
// fails fast with HOST_LOOKUP_BUSY (503), or a known one is served stale within the grace. Busy,
// stale and failed lookups warn at most once per WARN_INTERVAL_MS per code (code and count only).
import { AsyncLocalStorage } from 'node:async_hooks';
import { domainToASCII } from 'node:url';
import { type AppLogger, LOG } from '@spamkt/logger';
import { isCanonicalHostname } from '../../db/schema/index.js';
import { assertOutsideTx, DbAccessError } from '../db/index.js';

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
  // then refuses empty labels, a remaining dot, bad hyphens, long labels and numeric last labels,
  // hence every IPv4 form (RAW_HOST already refused IPv6).
  const name = rawName!.endsWith('.') ? rawName!.slice(0, -1) : rawName!;
  const ascii = domainToASCII(name);
  return isCanonicalHostname(ascii) ? ascii : undefined;
}

/** Most hostnames kept in the positive cache (least recently used evicted first). */
export const CACHE_MAX = 1024;
/** Absolute lifetime of a cached hostname → tenant answer. */
export const CACHE_TTL_MS = 300_000;
/** How long after expiry a tenant is still served when its refresh fails. */
export const STALE_GRACE_MS = 60_000;
/** After a failed refresh: the stale tenant is answered at once, refreshed at most this often. */
export const STALE_RETRY_MS = 5_000;
/** Most unknown hostnames kept in the miss cache, and how long a miss is remembered. */
export const MISS_MAX = 1024;
export const MISS_TTL_MS = 30_000;
/** Hostnames that resolved to a tenant recently: they keep the priority lane after eviction. */
export const RECENT_MAX = 8192;
export const RECENT_TTL_MS = 6 * 3_600_000;
/** Most distinct unknown hostnames being looked up at once (waiters on one hostname share one). */
export const PENDING_MAX = 16;
/** Most distinct known hostnames being looked up at once, in the priority lane. */
export const REFRESH_PENDING_MAX = 16;
/** Busy, stale and failed lookups are logged at most once per this interval (each). */
export const WARN_INTERVAL_MS = 60_000;

export interface TenantDirectoryOptions {
  /** canonical hostname → tenant id or null; lookupTenantByHost in production. */
  readonly lookup: (host: string, options: { priority: boolean }) => Promise<string | null>;
  /** Receives the rate-limited warnings; none are logged without it. */
  readonly logger?: AppLogger;
  /** Monotonic milliseconds (tests inject a fake clock). */
  readonly now?: () => number;
  readonly max?: number;
  readonly missMax?: number;
  readonly pendingMax?: number;
  readonly refreshPendingMax?: number;
}

/** retryAt: set once a refresh failed (stale answered at once; time of the next refresh). */
type Entry = { tenantId: string; expires: number; retryAt?: number };
type DegradedCode = 'HOST_LOOKUP_BUSY' | 'HOST_LOOKUP_STALE' | 'HOST_LOOKUP_FAILED';

/** Bounded, absolute-TTL LRU caches (tenants, misses) with bounded single-flight lookups. */
export class TenantDirectory {
  private readonly entries = new Map<string, Entry>();
  private readonly misses = new Map<string, number>();
  /** Hostname → until when it counts as known (priority lane), cached or not. */
  private readonly recent = new Map<string, number>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private pendingUnknown = 0;
  private pendingRefresh = 0;
  /** Bumped by clear(): a lookup that started before it never fills a cache after it. */
  private generation = 0;
  private readonly warned = new Map<DegradedCode, { at: number; count: number }>();
  /** Runs a lookup in the async context of construction, never in its first caller's. */
  private readonly detached = AsyncLocalStorage.snapshot();
  private readonly lookup: TenantDirectoryOptions['lookup'];
  private readonly logger: AppLogger | undefined;
  private readonly now: () => number;
  private readonly max: number;
  private readonly missMax: number;
  private readonly pendingMax: number;
  private readonly refreshPendingMax: number;

  constructor(options: TenantDirectoryOptions) {
    this.lookup = options.lookup;
    this.logger = options.logger;
    this.now = options.now ?? (() => performance.now());
    this.max = options.max ?? CACHE_MAX;
    this.missMax = options.missMax ?? MISS_MAX;
    this.pendingMax = options.pendingMax ?? PENDING_MAX;
    this.refreshPendingMax = options.refreshPendingMax ?? REFRESH_PENDING_MAX;
  }

  /** Cached or looked-up tenant id of a canonical hostname, or null when none is registered.
   * Rejects with TX_NESTED inside withTenant (this caller only), with the lookup's error (unless a
   * stale tenant may be served), or with HOST_LOOKUP_BUSY when its lane's lookups are capped. */
  resolve(host: string): Promise<string | null> {
    try {
      assertOutsideTx();
    } catch (error) {
      return Promise.reject(error);
    }
    const now = this.now();
    const hit = this.entries.get(host);
    if (hit !== undefined) {
      this.entries.delete(host);
      this.entries.set(host, hit); // most recently used; expiry unchanged
      if (now < hit.expires) return Promise.resolve(hit.tenantId);
      if (hit.retryAt !== undefined && this.servable(hit, now)) {
        if (now >= hit.retryAt && !this.pending.has(host)) {
          hit.retryAt = now + STALE_RETRY_MS;
          this.start(host, hit, now)?.catch(() => undefined); // in the background
        }
        return this.stale(hit);
      }
    }
    const missUntil = this.misses.get(host);
    if (missUntil !== undefined) {
      this.misses.delete(host);
      if (now < missUntil) {
        this.misses.set(host, missUntil);
        return Promise.resolve(null);
      }
    }
    const lookup = this.pending.get(host) ?? this.start(host, hit, now);
    if (lookup !== undefined) return lookup;
    if (hit !== undefined && this.servable(hit, now)) return this.stale(hit);
    this.warn('HOST_LOOKUP_BUSY');
    return Promise.reject(new DbAccessError('HOST_LOOKUP_BUSY'));
  }

  /** Forgets every cached answer (shutdown); in-flight lookups finish, unjoined, filling nothing. */
  clear(): void {
    this.generation++;
    this.entries.clear();
    this.misses.clear();
    this.recent.clear();
    this.pending.clear();
  }

  /** Forgets one hostname everywhere (a domain was added or removed, S1-16m2): its answer, its
   * miss, its priority mark and any lookup in flight (which never fills a cache after this). The
   * next request asks the database. */
  forget(host: string): void {
    this.generation++;
    this.entries.delete(host);
    this.misses.delete(host);
    this.recent.delete(host);
    this.pending.delete(host);
  }

  /** Cached tenants (tests and diagnostics; never the hostnames themselves). */
  get size(): number {
    return this.entries.size;
  }

  /** Cached misses (tests and diagnostics). */
  get missSize(): number {
    return this.misses.size;
  }

  /** Starts the single-flight lookup of `host` in its lane; undefined when that lane is full. */
  private start(host: string, hit: Entry | undefined, now: number) {
    const recent = this.recent.get(host);
    const priority = hit !== undefined || (recent !== undefined && now < recent);
    const full = priority
      ? this.pendingRefresh >= this.refreshPendingMax
      : this.pendingUnknown >= this.pendingMax;
    if (full) return undefined;
    const generation = this.generation;
    if (priority) this.pendingRefresh++;
    else this.pendingUnknown++;
    const lookup: Promise<string | null> = Promise.resolve()
      .then(() => this.detached(() => this.lookup(host, { priority })))
      .then(
        (tenantId) => {
          if (generation === this.generation) this.store(host, tenantId, now);
          return tenantId;
        },
        (error: unknown) => {
          // Only the entry this refresh started from, while it is within its grace.
          const stale = this.entries.get(host);
          if (stale !== undefined && stale === hit && this.servable(stale, this.now())) {
            stale.retryAt = this.now() + STALE_RETRY_MS;
            return this.stale(stale);
          }
          if (error instanceof DbAccessError && error.code === 'HOST_LOOKUP_FAILED') {
            this.warn('HOST_LOOKUP_FAILED');
          }
          throw error;
        },
      )
      .finally(() => {
        if (priority) this.pendingRefresh--;
        else this.pendingUnknown--;
        if (this.pending.get(host) === lookup) this.pending.delete(host);
      });
    this.pending.set(host, lookup);
    return lookup;
  }

  private stale(entry: Entry): Promise<string> {
    this.warn('HOST_LOOKUP_STALE');
    return Promise.resolve(entry.tenantId);
  }

  private servable(entry: Entry, now: number): boolean {
    return now < entry.expires + STALE_GRACE_MS;
  }

  private store(host: string, tenantId: string | null, started: number): void {
    this.entries.delete(host);
    this.misses.delete(host);
    this.recent.delete(host);
    if (tenantId === null) {
      setBounded(this.misses, host, started + MISS_TTL_MS, this.missMax);
    } else {
      setBounded(this.entries, host, { tenantId, expires: started + CACHE_TTL_MS }, this.max);
      setBounded(this.recent, host, started + RECENT_TTL_MS, RECENT_MAX);
    }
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
