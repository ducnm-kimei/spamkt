// Revision-validated permission cache (S1-08f) on the Compose Postgres (spa_app, RLS) and Redis:
// entries are served only when their revision equals the DB's current one; committed RBAC changes
// are visible on the next call without any deletion; old loaders, failed deletions, corrupt values,
// Redis outages and timeouts never restore stale grants; a DB failure never answers from Redis;
// nothing is computed or cached inside a transaction. Every test makes its own tenants and users
// (fresh UUID v7), so no Redis key or row of an earlier run matters.
import { createServer, type Server, type Socket } from 'node:net';
import { type EffectivePermissions, scopeOf } from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import {
  createPermissionCacheRedis,
  PERMISSION_CACHE_MAX_BYTES,
  PERMISSION_CACHE_REDIS_OPTIONS,
  PERMISSION_CACHE_TTL_SECONDS,
  PermissionCache,
  type PermissionCacheRedis,
  permissionCacheKey,
} from '../../src/modules/rbac/permission-cache.js';
import { readRbacRevision } from '../../src/modules/rbac/permissions.repository.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, DbAccessError, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const redis = createPermissionCacheRedis(config.redis);
const cache = new PermissionCache(redis);
const service = new PermissionsService(cache);

beforeAll(async () => {
  await redis.connect();
});
afterAll(async () => {
  await redis.quit();
  await closeDatabase();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
/** A valid entry no loader would compute for the fixture: seeing it proves the cache answered. */
const PLANTED: EffectivePermissions = { isOwner: true, permissions: { 'report.view': ALL } };

/** Tenant with active branches b1, b2, custom role (chat.view at branch), `lan` assigned at b1. */
async function rbacTenant(name = 'Spa cache') {
  const tenantId = await createTestTenant(name);
  const [b1, b2] = [uuidv7(), uuidv7()].sort();
  const t = { tenantId, b1: b1!, b2: b2!, role: uuidv7(), lan: uuidv7() };
  await withTenant(tenantId, async (tx) => {
    await tx
      .insert(branches)
      .values([t.b1, t.b2].map((id, i) => ({ id, tenantId, name: `${name} CS${i + 1}` })));
    await tx.insert(roles).values({ id: t.role, tenantId, name: 'Lễ tân' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: t.role, permissionKey: 'chat.view', scope: 'branch' });
    await tx.insert(users).values({
      id: t.lan,
      tenantId,
      fullName: 'Lan',
      email: `${t.lan}@spa.vn`,
      status: 'active',
    });
    await tx
      .insert(userBranchRoles)
      .values({ tenantId, userId: t.lan, branchId: t.b1, roleId: t.role });
  });
  return t;
}
type Fixture = Awaited<ReturnType<typeof rbacTenant>>;

const revisionOf = (tenantId: string) => withTenant(tenantId, readRbacRevision);
const rawEntry = (t: Fixture) => redis.get(permissionCacheKey(t.tenantId, t.lan)!);
const grantCustomerView = (t: Fixture) =>
  withTenant(t.tenantId, (tx) =>
    tx
      .insert(rolePermissions)
      .values({
        tenantId: t.tenantId,
        roleId: t.role,
        permissionKey: 'customer.view',
        scope: 'assigned',
      }),
  );

/** A client to a port nothing listens on: every command fails. */
async function deadRedis(): Promise<Redis> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const client = new Redis({ host: '127.0.0.1', port, ...PERMISSION_CACHE_REDIS_OPTIONS });
  client.on('error', () => undefined);
  return client;
}

/** A server that accepts connections and never answers: every command times out. */
async function silentServer(): Promise<{ server: Server; sockets: Socket[]; port: number }> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, sockets, port: (server.address() as { port: number }).port };
}

describe('PermissionCache', () => {
  it('keys entries per tenant and user; non-UUID ids are never cached', async () => {
    const tenant = uuidv7();
    const user = uuidv7();
    expect(permissionCacheKey(tenant.toUpperCase(), user)).toBe(`perm:${tenant}:${user}`);
    expect(permissionCacheKey('demo', user)).toBeUndefined();
    expect(permissionCacheKey(tenant, `${user}*`)).toBeUndefined();
    expect(await cache.write(tenant, 'x', { revision: 1, effective: PLANTED })).toBe(false);
    expect(await cache.read(tenant, 'x')).toBeUndefined();
    expect(await cache.invalidate(tenant, [user, '*'])).toBe(false);
    expect(() => new PermissionCache(redis, 0)).toThrow(RangeError);
  });

  it('stores only version, revision and permissions, with a bounded TTL', async () => {
    const [tenant, user] = [uuidv7(), uuidv7()];
    expect(await cache.write(tenant, user, { revision: 7, effective: PLANTED })).toBe(true);
    expect(JSON.parse((await redis.get(`perm:${tenant}:${user}`))!)).toEqual({
      v: 1,
      revision: 7,
      effective: PLANTED,
    });
    const ttl = await redis.ttl(`perm:${tenant}:${user}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(PERMISSION_CACHE_TTL_SECONDS);
    expect(await cache.read(tenant, user)).toEqual({ revision: 7, effective: PLANTED });
    // Another tenant's key for the same user id is a different entry.
    expect(await cache.read(uuidv7(), user)).toBeUndefined();
    // Invalid values are refused before Redis.
    const bad = {
      isOwner: false,
      permissions: { 'no.such': ALL },
    } as unknown as EffectivePermissions;
    expect(await cache.write(tenant, user, { revision: 8, effective: bad })).toBe(false);
    expect(await cache.write(tenant, user, { revision: -1, effective: PLANTED })).toBe(false);
  });

  it.each([
    ['not JSON', '{'],
    ['JSON null', 'null'],
    ['another entry version', JSON.stringify({ v: 2, revision: 1, effective: PLANTED })],
    ['a string revision', JSON.stringify({ v: 1, revision: '1', effective: PLANTED })],
    ['an extra field', JSON.stringify({ v: 1, revision: 1, effective: PLANTED, userId: 'x' })],
    [
      'an unknown permission',
      JSON.stringify({ v: 1, revision: 1, effective: { isOwner: false, permissions: { x: ALL } } }),
    ],
    [
      'a non-canonical scope',
      JSON.stringify({
        v: 1,
        revision: 1,
        effective: {
          isOwner: false,
          permissions: {
            'chat.view': { all: true, branchIds: [uuidv7()], assigned: false, own: false },
          },
        },
      }),
    ],
    ['an oversized value', 'x'.repeat(PERMISSION_CACHE_MAX_BYTES + 1)],
  ])('reads %s as a miss', async (_, value) => {
    const [tenant, user] = [uuidv7(), uuidv7()];
    await redis.set(`perm:${tenant}:${user}`, value, 'EX', 60);
    expect(await cache.read(tenant, user)).toBeUndefined();
  });

  it('deletes only the named users of the named tenant', async () => {
    const [tenant, other, a, b] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const entry = { revision: 3, effective: PLANTED };
    await Promise.all([
      cache.write(tenant, a, entry),
      cache.write(tenant, b, entry),
      cache.write(other, a, entry),
    ]);
    expect(await cache.invalidate(tenant, [a, a])).toBe(true);
    expect(await cache.read(tenant, a)).toBeUndefined();
    expect(await cache.read(tenant, b)).toEqual(entry);
    expect(await cache.read(other, a)).toEqual(entry);
    expect(await cache.invalidate(tenant, [])).toBe(true);
  });

  it('turns an unreachable Redis into misses and false, never an exception', async () => {
    const dead = await deadRedis();
    try {
      const down = new PermissionCache(dead);
      const [tenant, user] = [uuidv7(), uuidv7()];
      const started = Date.now();
      expect(await down.read(tenant, user)).toBeUndefined();
      expect(await down.write(tenant, user, { revision: 1, effective: PLANTED })).toBe(false);
      expect(await down.invalidate(tenant, [user])).toBe(false);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      dead.disconnect();
    }
  });

  it('bounds a Redis that never answers by the command timeout', async () => {
    const { server, sockets, port } = await silentServer();
    const silent = new Redis({ host: '127.0.0.1', port, ...PERMISSION_CACHE_REDIS_OPTIONS });
    silent.on('error', () => undefined);
    try {
      const slow = new PermissionCache(silent);
      const started = Date.now();
      expect(await slow.read(uuidv7(), uuidv7())).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      silent.disconnect();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('creates a lazy client that connects on first use and closes cleanly', async () => {
    const client = createPermissionCacheRedis(config.redis);
    expect(client.status).toBe('wait');
    expect(await new PermissionCache(client).read(uuidv7(), uuidv7())).toBeUndefined();
    expect(client.status).toBe('ready');
    const ended = new Promise((resolve) => client.once('end', resolve));
    expect(await client.quit()).toBe('OK');
    await ended;
    expect(client.status).toBe('end');
  });
});

describe('PermissionsService', () => {
  it('computes from the DB on a miss and caches with the revision read', async () => {
    const t = await rbacTenant();
    const effective = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(effective!, 'chat.view')?.branchIds).toEqual([t.b1]);
    expect(JSON.parse((await rawEntry(t))!)).toEqual({
      v: 1,
      revision: await revisionOf(t.tenantId),
      effective,
    });
  });

  it('serves an entry only when its revision equals the current DB revision', async () => {
    const t = await rbacTenant();
    const revision = await revisionOf(t.tenantId);
    expect(revision).toBeGreaterThan(0);
    await cache.write(t.tenantId, t.lan, { revision, effective: PLANTED });
    expect(await service.effectivePermissions(t.tenantId, t.lan)).toEqual(PLANTED);
    for (const stale of [revision - 1, revision + 1, 0]) {
      await cache.write(t.tenantId, t.lan, { revision: stale, effective: PLANTED });
      const effective = await service.effectivePermissions(t.tenantId, t.lan);
      expect(effective).not.toEqual(PLANTED);
      expect(scopeOf(effective!, 'chat.view')).toBeDefined();
      expect(JSON.parse((await rawEntry(t))!).revision).toBe(revision);
    }
  });

  it('recomputes over a corrupt entry and replaces it', async () => {
    const t = await rbacTenant();
    await redis.set(permissionCacheKey(t.tenantId, t.lan)!, '{"v":1,"revision":', 'EX', 60);
    const effective = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(effective!, 'chat.view')).toBeDefined();
    expect(JSON.parse((await rawEntry(t))!).effective).toEqual(effective);
  });

  const changes: [string, (t: Fixture) => Promise<unknown>, (e: EffectivePermissions) => void][] = [
    [
      'a grant added to the role',
      grantCustomerView,
      (e) => expect(scopeOf(e, 'customer.view')?.assigned).toBe(true),
    ],
    [
      'the assignment removed',
      (t) =>
        withTenant(t.tenantId, (tx) =>
          tx.delete(userBranchRoles).where(eq(userBranchRoles.userId, t.lan)),
        ),
      (e) => expect(e.permissions).toEqual({}),
    ],
    [
      'the user disabled',
      (t) =>
        withTenant(t.tenantId, (tx) =>
          tx
            .update(users)
            .set({ status: 'disabled', disabledAt: new Date() })
            .where(eq(users.id, t.lan)),
        ),
      (e) => expect(e.permissions).toEqual({}),
    ],
    [
      'the branch archived',
      (t) =>
        withTenant(t.tenantId, (tx) =>
          tx
            .update(branches)
            .set({ status: 'archived', archivedAt: new Date() })
            .where(eq(branches.id, t.b1)),
        ),
      (e) => expect(scopeOf(e, 'chat.view')).toBeUndefined(),
    ],
  ];

  it.each(changes)(
    'observes %s on the next call, without any deletion',
    async (_, change, check) => {
      const t = await rbacTenant();
      const before = await service.effectivePermissions(t.tenantId, t.lan);
      expect(scopeOf(before!, 'chat.view')?.branchIds).toEqual([t.b1]);
      expect(await rawEntry(t)).not.toBeNull(); // warm
      await change(t); // committed; the cache entry is left in place
      check((await service.effectivePermissions(t.tenantId, t.lan))!);
      expect(JSON.parse((await rawEntry(t))!).revision).toBe(await revisionOf(t.tenantId));
    },
  );

  it('rejects the late write of an old loader that raced a committed change', async () => {
    const t = await rbacTenant();
    let release!: () => void;
    let parked!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reachedSet = new Promise<void>((resolve) => (parked = resolve));
    const paused: PermissionCacheRedis = {
      get: (key: string) => redis.get(key),
      del: (...keys: string[]) => redis.del(...keys),
      set: (async (...args: Parameters<Redis['set']>) => {
        parked();
        await gate;
        return (redis.set as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as unknown as Redis['set'],
    } as PermissionCacheRedis;
    const oldLoader = new PermissionsService(new PermissionCache(paused));
    const old = oldLoader.effectivePermissions(t.tenantId, t.lan);
    await reachedSet; // computed and tagged, not yet written
    const oldRevision = await revisionOf(t.tenantId);
    await grantCustomerView(t); // committed while the old loader is parked
    release();
    expect(scopeOf((await old)!, 'customer.view')).toBeUndefined(); // valid at its time
    expect(JSON.parse((await rawEntry(t))!).revision).toBe(oldRevision); // stale entry landed
    const fresh = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(fresh!, 'customer.view')?.assigned).toBe(true);
    expect(JSON.parse((await rawEntry(t))!).revision).toBe(await revisionOf(t.tenantId));
  });

  it('sees every change of concurrent committed RBAC transactions', async () => {
    const t = await rbacTenant();
    await service.effectivePermissions(t.tenantId, t.lan); // warm
    const grant = (permissionKey: string, scope: 'assigned' | 'own') =>
      withTenant(t.tenantId, (tx) =>
        tx
          .insert(rolePermissions)
          .values({ tenantId: t.tenantId, roleId: t.role, permissionKey, scope }),
      );
    await Promise.all([grant('customer.view', 'assigned'), grant('appointment.view', 'own')]);
    const effective = (await service.effectivePermissions(t.tenantId, t.lan))!;
    expect(scopeOf(effective, 'customer.view')?.assigned).toBe(true);
    expect(scopeOf(effective, 'appointment.view')?.own).toBe(true);
  });

  it('never restores stale entries after a Redis outage with a failed deletion', async () => {
    const t = await rbacTenant();
    await service.effectivePermissions(t.tenantId, t.lan); // entry at the old revision
    const dead = await deadRedis();
    try {
      const duringOutage = new PermissionsService(new PermissionCache(dead));
      await grantCustomerView(t);
      expect(await new PermissionCache(dead).invalidate(t.tenantId, [t.lan])).toBe(false);
      const fromDb = await duringOutage.effectivePermissions(t.tenantId, t.lan);
      expect(scopeOf(fromDb!, 'customer.view')?.assigned).toBe(true);
    } finally {
      dead.disconnect();
    }
    // Redis is back with the stale entry still in it.
    expect(JSON.parse((await rawEntry(t))!).revision).toBeLessThan(await revisionOf(t.tenantId));
    const recovered = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(recovered!, 'customer.view')?.assigned).toBe(true);
  });

  it('fails closed when the DB fails, even with a matching entry in Redis', async () => {
    const t = await rbacTenant();
    const revision = await revisionOf(t.tenantId);
    await cache.write(t.tenantId, t.lan, { revision, effective: PLANTED });
    const down = new PermissionsService(cache, () =>
      Promise.reject(new DbAccessError('DB_CLOSED')),
    );
    await expect(down.effectivePermissions(t.tenantId, t.lan)).rejects.toMatchObject({
      code: 'DB_CLOSED',
    });
    const broken = new PermissionsService(cache, () =>
      Promise.reject(Object.assign(new Error('connection terminated'), { code: '57P01' })),
    );
    await expect(broken.effectivePermissions(t.tenantId, t.lan)).rejects.toThrow();
  });

  it('refuses to run inside a transaction, even an RBAC-changing one, and caches nothing', async () => {
    const t = await rbacTenant();
    const attempt = withTenant(t.tenantId, async (tx) => {
      await tx.insert(rolePermissions).values({
        tenantId: t.tenantId,
        roleId: t.role,
        permissionKey: 'customer.view',
        scope: 'assigned',
      });
      await service.effectivePermissions(t.tenantId, t.lan);
    });
    await expect(attempt).rejects.toMatchObject({ code: 'TX_NESTED' });
    expect(await rawEntry(t)).toBeNull();
    const effective = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(effective!, 'customer.view')).toBeUndefined(); // rolled back
  });

  it('answers undefined for unknown and foreign users, caching nothing', async () => {
    const [a, b] = [await rbacTenant('Spa A'), await rbacTenant('Spa B')];
    expect(await service.effectivePermissions(b.tenantId, a.lan)).toBeUndefined();
    expect(await redis.get(permissionCacheKey(b.tenantId, a.lan)!)).toBeNull();
    const nobody = uuidv7();
    expect(await service.effectivePermissions(a.tenantId, nobody)).toBeUndefined();
    expect(await redis.get(permissionCacheKey(a.tenantId, nobody)!)).toBeNull();
    expect(await service.effectivePermissions(a.tenantId, 'not-a-uuid')).toBeUndefined();
    await expect(service.effectivePermissions('demo', a.lan)).rejects.toMatchObject({
      code: 'TENANT_ID_INVALID',
    });
  });
});
