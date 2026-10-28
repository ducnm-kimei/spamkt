// Redis cache of effective permissions (S1-08f; permissions.md §4.4, erd.md §4 rbac_revisions,
// migration 0021; CLAUDE.md invariants 1-3). One entry per (tenant, user, code version) at
// `perm:<tenant uuid>:<user uuid>:<code version>`: tenants never share a key, two builds of a
// rolling deploy never overwrite each other's entries, and the value holds only the entry
// layout version, the code version that computed it, the RBAC version it was computed at (the
// tenant's durable revision and the database epoch) and the validated EffectivePermissions
// (permission keys and scopes with branch ids): no profile, customer data, credential or token.
//
// THE CACHE IS NEVER AN AUTHORITY. An entry is only a candidate: PermissionsService serves it only
// after reading the tenant's current revision and database epoch from PostgreSQL and finding both
// EQUAL to the entry's (revisions are drawn from a sequence and never reused within one epoch,
// 0021; the epoch covers restores: DB_EPOCH in permissions.repository.ts). So a stale entry (an
// old loader's late write, a failed post-commit deletion, entries surviving a Redis outage or a DB
// restore) is never served, and correctness never depends on a deletion reaching Redis. Entries
// computed by other code (another catalogue, EFFECTIVE_PERMISSIONS_RULES_VERSION or
// PERMISSION_LOADER_VERSION: a deploy, or the other side of a rolling deploy) live under another
// key (PERMISSION_CODE_VERSION) and are never read by this build.
//
// FAIL SAFE: every Redis failure (down, timed out, AUTH refused), and every value that is not a
// well-formed entry (corrupt, another schema version, oversized, unknown permission, non-canonical
// scope), reads as a MISS: the caller computes from the DB. Writes and deletions are best effort
// and report false instead of throwing. Errors are dropped without their text (the driver may quote
// keys or hosts); the only log is a rate-limited fixed code when an entry is too large to cache
// (PERMISSION_CACHE_ENTRY_TOO_LARGE, with a count: no id, no permission). The client fails fast: no offline queue, so while
// Redis is down or reconnecting a command fails at once, and a connected Redis that stops answering
// costs at most commandTimeout. Entries expire after PERMISSION_CACHE_TTL_SECONDS whatever
// happens, so memory stays bounded.
import { createHash } from 'node:crypto';
import {
  EFFECTIVE_PERMISSIONS_RULES_VERSION,
  type EffectivePermissions,
  effectivePermissionsSchema,
  PERMISSION_CATALOGUE,
} from '@spamkt/shared';
import { type AppLogger, LOG } from '@spamkt/logger';
import { Redis, type RedisOptions } from 'ioredis';
import { z } from 'zod';
import { type ApiRedisConfig, redisOptions } from '../../platform/config/config.module.js';
import { tenantIdSchema } from '../../platform/db/index.js';
import { PERMISSION_LOADER_VERSION } from './permissions.repository.js';

/** Options of the permission cache's own client (merged over redisOptions(config.redis)): a down
 * or reconnecting Redis fails each command at once (no offline queue; the first command of the
 * lazy client starts the connection and is itself a miss), a silent one after commandTimeout. */
export const PERMISSION_CACHE_REDIS_OPTIONS = {
  commandTimeout: 150,
  connectTimeout: 1_000,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  lazyConnect: true,
} as const satisfies RedisOptions;

/** Upper bound of an entry's life: a forgotten entry is gone after this, valid or not. */
export const PERMISSION_CACHE_TTL_SECONDS = 600;

/** Values longer than this are never written and read as a miss. A chain-wide `branch` grant lists
 * every active branch id (~39 bytes each) per permission: a chain-wide manager holding all 27
 * permissions at `branch` in a tenant of 500 branches needs about 0.53 MB, so 1 MiB leaves room. */
export const PERMISSION_CACHE_MAX_BYTES = 1_048_576;

/** At most one oversize log line per this interval per cache (with the count since the last). */
const OVERSIZE_LOG_INTERVAL_MS = 60_000;

/** Bumped when the entry layout changes: entries of another version read as misses. */
const ENTRY_VERSION = 2;

/** The code version of a computation: a digest of the evaluator's rules version, the loader's
 * version and the whole permission catalogue (names, scopes, flags). */
export const permissionCodeVersion = (
  rulesVersion: number,
  loaderVersion: number,
  catalogue: unknown,
): string =>
  createHash('sha256')
    .update(JSON.stringify([rulesVersion, loaderVersion, catalogue]))
    .digest('base64url')
    .slice(0, 22);

/** This build's code version: entries of any other build live under other keys. */
export const PERMISSION_CODE_VERSION = permissionCodeVersion(
  EFFECTIVE_PERMISSIONS_RULES_VERSION,
  PERMISSION_LOADER_VERSION,
  PERMISSION_CATALOGUE,
);

/** A cached computation: the permissions and the RBAC version they were computed at. */
export interface CachedPermissions {
  readonly revision: number;
  readonly epoch: string;
  readonly effective: EffectivePermissions;
}

const entrySchema = z.strictObject({
  v: z.literal(ENTRY_VERSION),
  code: z.string(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  epoch: z.string().min(1).max(64),
  effective: effectivePermissionsSchema,
});

export interface PermissionCacheOptions {
  readonly ttlSeconds?: number;
  /** Tests only: pretend to be another build. */
  readonly codeVersion?: string;
  /** Where the rate-limited oversize warning goes (the API logger; none in some tests). */
  readonly logger?: Pick<AppLogger, 'warn'>;
}

/** The Redis commands the cache uses (a real ioredis client in production and tests). */
export type PermissionCacheRedis = Pick<Redis, 'get' | 'set' | 'del'>;

const ids = z.tuple([tenantIdSchema, z.uuid()]);

/**
 * The cache key of (tenant, user) for a code version (this build's by default), lowercased, or
 * undefined when either id is not a UUID: such a pair is never cached (the DB answers it, and an
 * invalid tenant fails there).
 */
export function permissionCacheKey(
  tenantId: string,
  userId: string,
  codeVersion: string = PERMISSION_CODE_VERSION,
): string | undefined {
  const parsed = ids.safeParse([tenantId, userId]);
  if (!parsed.success) return undefined;
  const [tenant, user] = parsed.data;
  return `perm:${tenant.toLowerCase()}:${user.toLowerCase()}:${codeVersion}`;
}

/** The permission cache's own lazy client: it opens no connection until its first command, its
 * error events are dropped (a failed call is a miss), and the owner disconnects it at shutdown. */
export function createPermissionCacheRedis(config: ApiRedisConfig): Redis {
  const redis = new Redis({ ...redisOptions(config), ...PERMISSION_CACHE_REDIS_OPTIONS });
  redis.on('error', () => undefined);
  return redis;
}

export class PermissionCache {
  private readonly ttlSeconds: number;
  private readonly code: string;
  private readonly logger: Pick<AppLogger, 'warn'> | undefined;
  private oversized = { count: 0, loggedAt: -Infinity };

  constructor(
    private readonly redis: PermissionCacheRedis,
    options: PermissionCacheOptions = {},
  ) {
    const { ttlSeconds = PERMISSION_CACHE_TTL_SECONDS, codeVersion = PERMISSION_CODE_VERSION } =
      options;
    this.ttlSeconds = ttlSeconds;
    this.code = codeVersion;
    this.logger = options.logger;
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
      throw new RangeError('the permission cache TTL must be a positive whole number of seconds');
    }
  }

  /** The candidate entry of (tenant, user), or undefined: a miss, a Redis failure or a bad value.
   * The caller must still compare its revision and epoch with the DB's before using it. */
  async read(tenantId: string, userId: string): Promise<CachedPermissions | undefined> {
    const key = permissionCacheKey(tenantId, userId, this.code);
    if (key === undefined) return undefined;
    let raw: string | null;
    try {
      raw = await this.redis.get(key);
    } catch {
      return undefined; // fall back to the DB; the driver error may quote the key
    }
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > PERMISSION_CACHE_MAX_BYTES)
      return undefined;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return undefined;
    }
    const parsed = entrySchema.safeParse(json);
    if (!parsed.success || parsed.data.code !== this.code) return undefined;
    const { revision, epoch, effective } = parsed.data;
    return { revision, epoch, effective };
  }

  /** Stores `entry` for (tenant, user) with the TTL. Only for values computed by a committed-state
   * read of their own (PermissionsService), never inside an RBAC-changing transaction. Best effort:
   * false when nothing was stored. */
  async write(tenantId: string, userId: string, entry: CachedPermissions): Promise<boolean> {
    const key = permissionCacheKey(tenantId, userId, this.code);
    if (key === undefined) return false;
    const { revision, epoch, effective } = entry;
    const parsed = entrySchema.safeParse({
      v: ENTRY_VERSION,
      code: this.code,
      revision,
      epoch,
      effective,
    });
    if (!parsed.success) return false;
    const value = JSON.stringify(parsed.data);
    if (Buffer.byteLength(value) > PERMISSION_CACHE_MAX_BYTES) {
      this.reportOversize();
      return false;
    }
    try {
      return (await this.redis.set(key, value, 'EX', this.ttlSeconds)) === 'OK';
    } catch {
      return false;
    }
  }

  /** Deletes this build's entries of `userIds` in the tenant (after a committed RBAC change,
   * S1-08g). Ids that are not UUIDs are skipped (never cached); the others are deleted. Entries of
   * other builds (a rolling deploy) are not deleted: they are never read by this build, the other
   * build rejects them by the version check, and they expire within the TTL. Best effort: false if
   * Redis failed; readers stay correct through the version check. */
  async invalidate(tenantId: string, userIds: readonly string[]): Promise<boolean> {
    const keys = new Set<string>();
    for (const id of userIds) {
      const key = permissionCacheKey(tenantId, id, this.code);
      if (key !== undefined) keys.add(key);
    }
    if (keys.size === 0) return true;
    try {
      await this.redis.del(...keys);
      return true;
    } catch {
      return false;
    }
  }

  /** Counts an entry too large to cache; logs the count at most once per interval. */
  private reportOversize(): void {
    this.oversized.count += 1;
    const now = Date.now();
    if (this.logger === undefined || now - this.oversized.loggedAt < OVERSIZE_LOG_INTERVAL_MS) {
      return;
    }
    this.logger.warn(LOG.permissionCacheDegraded, {
      code: 'PERMISSION_CACHE_ENTRY_TOO_LARGE',
      count: this.oversized.count,
    });
    this.oversized = { count: 0, loggedAt: now };
  }
}
