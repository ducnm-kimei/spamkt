// Redis cache of effective permissions (S1-08f; permissions.md §4.4, erd.md §4 rbac_revisions,
// migration 0021; CLAUDE.md invariants 1-3). One entry per (tenant, user) at
// `perm:<tenant uuid>:<user uuid>`: tenants never share a key, and the value holds only the schema
// version, the tenant's durable RBAC revision the permissions were computed at, and the validated
// EffectivePermissions (permission keys and scopes with branch ids): no profile, customer data,
// credential or token.
//
// THE CACHE IS NEVER AN AUTHORITY. An entry is only a candidate: PermissionsService serves it only
// after reading the tenant's current revision from PostgreSQL and finding it EQUAL to the entry's
// (revisions are drawn from a sequence and never reused, 0021). So a stale entry (an old loader's
// late write, a failed post-commit deletion, entries surviving a Redis outage) is never served,
// and correctness never depends on a deletion reaching Redis.
//
// FAIL SAFE: every Redis failure (down, timed out, AUTH refused), and every value that is not a
// well-formed entry (corrupt, another schema version, oversized, unknown permission, non-canonical
// scope), reads as a MISS: the caller computes from the DB. Writes and deletions are best effort
// and report false instead of throwing. Errors are dropped without their text (the driver may quote
// keys or hosts) and nothing is logged here. Each call is bounded by PERMISSION_CACHE_REDIS_OPTIONS
// (commandTimeout, also while ioredis queues it during a reconnect); entries expire after
// PERMISSION_CACHE_TTL_SECONDS whatever happens, so memory stays bounded.
import { type EffectivePermissions, effectivePermissionsSchema } from '@spamkt/shared';
import { Redis, type RedisOptions } from 'ioredis';
import { z } from 'zod';
import { type ApiRedisConfig, redisOptions } from '../../platform/config/config.module.js';
import { tenantIdSchema } from '../../platform/db/index.js';

/** Options of the permission cache's own client (merged over redisOptions(config.redis)): a slow
 * Redis costs a request at most this long before it falls back to the DB. */
export const PERMISSION_CACHE_REDIS_OPTIONS = {
  commandTimeout: 150,
  connectTimeout: 1_000,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: true,
  lazyConnect: true,
} as const satisfies RedisOptions;

/** Upper bound of an entry's life: a forgotten entry is gone after this, valid or not. */
export const PERMISSION_CACHE_TTL_SECONDS = 600;

/** Values longer than this are never written and read as a miss (the whole catalogue fits). */
export const PERMISSION_CACHE_MAX_BYTES = 65_536;

/** Bumped when the entry layout changes: entries of another version read as misses. */
const ENTRY_VERSION = 1;

/** A cached computation: the permissions and the durable revision they were computed at. */
export interface CachedPermissions {
  readonly revision: number;
  readonly effective: EffectivePermissions;
}

const entrySchema = z.strictObject({
  v: z.literal(ENTRY_VERSION),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  effective: effectivePermissionsSchema,
});

/** The Redis commands the cache uses (a real ioredis client in production and tests). */
export type PermissionCacheRedis = Pick<Redis, 'get' | 'set' | 'del'>;

const ids = z.tuple([tenantIdSchema, z.uuid()]);

/**
 * The cache key of (tenant, user), lowercased, or undefined when either id is not a UUID: such a
 * pair is never cached (the DB answers it, and an invalid tenant fails there).
 */
export function permissionCacheKey(tenantId: string, userId: string): string | undefined {
  const parsed = ids.safeParse([tenantId, userId]);
  if (!parsed.success) return undefined;
  const [tenant, user] = parsed.data;
  return `perm:${tenant.toLowerCase()}:${user.toLowerCase()}`;
}

/** The permission cache's own lazy client: it opens no connection until its first command, its
 * error events are dropped (a failed call is a miss), and the owner disconnects it at shutdown. */
export function createPermissionCacheRedis(config: ApiRedisConfig): Redis {
  const redis = new Redis({ ...redisOptions(config), ...PERMISSION_CACHE_REDIS_OPTIONS });
  redis.on('error', () => undefined);
  return redis;
}

export class PermissionCache {
  constructor(
    private readonly redis: PermissionCacheRedis,
    private readonly ttlSeconds: number = PERMISSION_CACHE_TTL_SECONDS,
  ) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
      throw new RangeError('the permission cache TTL must be a positive whole number of seconds');
    }
  }

  /** The candidate entry of (tenant, user), or undefined: a miss, a Redis failure or a bad value.
   * The caller must still compare its revision with the DB's before using it. */
  async read(tenantId: string, userId: string): Promise<CachedPermissions | undefined> {
    const key = permissionCacheKey(tenantId, userId);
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
    return parsed.success
      ? { revision: parsed.data.revision, effective: parsed.data.effective }
      : undefined;
  }

  /** Stores `entry` for (tenant, user) with the TTL. Only for values computed by a committed-state
   * read of their own (PermissionsService), never inside an RBAC-changing transaction. Best effort:
   * false when nothing was stored. */
  async write(tenantId: string, userId: string, entry: CachedPermissions): Promise<boolean> {
    const key = permissionCacheKey(tenantId, userId);
    if (key === undefined) return false;
    const parsed = entrySchema.safeParse({ v: ENTRY_VERSION, ...entry });
    if (!parsed.success) return false;
    const value = JSON.stringify(parsed.data);
    if (Buffer.byteLength(value) > PERMISSION_CACHE_MAX_BYTES) return false;
    try {
      return (await this.redis.set(key, value, 'EX', this.ttlSeconds)) === 'OK';
    } catch {
      return false;
    }
  }

  /** Deletes the entries of `userIds` in the tenant (after a committed RBAC change, S1-08g). Best
   * effort: false if Redis failed; readers stay correct through the revision check. */
  async invalidate(tenantId: string, userIds: readonly string[]): Promise<boolean> {
    const keys = [...new Set(userIds.map((id) => permissionCacheKey(tenantId, id)))];
    if (keys.includes(undefined)) return false;
    if (keys.length === 0) return true;
    try {
      await this.redis.del(...(keys as string[]));
      return true;
    } catch {
      return false;
    }
  }
}
