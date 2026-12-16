// Revision-validated permission cache (S1-08f) on the Compose Postgres (spa_app, RLS) and Redis:
// entries are served only when their revision and DB epoch equal the DB's current ones and they
// were computed by this build's code (catalogue + rules version); committed RBAC changes
// are visible on the next call without any deletion; old loaders, failed deletions, corrupt values,
// Redis outages and timeouts never restore stale grants; a DB failure never answers from Redis;
// nothing is computed or cached inside a transaction. Every test makes its own tenants and users
// (fresh UUID v7), so no Redis key or row of an earlier run matters.
import { createServer, type Server, type Socket } from 'node:net';
import {
  EFFECTIVE_PERMISSIONS_RULES_VERSION as RULES,
  type EffectivePermissions,
  PERMISSION_CATALOGUE,
  scopeOf,
} from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  PERMISSION_CODE_VERSION,
  PermissionCache,
  type PermissionCacheRedis,
  permissionCacheKey,
  permissionCodeVersion,
} from '../../src/modules/rbac/permission-cache.js';
import {
  loadEffectivePermissions,
  PERMISSION_LOADER_VERSION,
  type RbacVersion,
} from '../../src/modules/rbac/permissions.repository.js';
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

/** The tenant's current RBAC version (revision + DB epoch), read as the service reads it. */
const versionOf = async (t: Fixture): Promise<RbacVersion> => {
  const loaded = await withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, t.lan));
  return { revision: loaded!.revision, epoch: loaded!.epoch };
};
const rawEntry = (t: Fixture) => redis.get(permissionCacheKey(t.tenantId, t.lan)!);
const parsedEntry = async (t: Fixture) => {
  const raw = await rawEntry(t);
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
};
/** The service's cache write is not awaited: wait until the entry carries `version`. */
const entryAt = (t: Fixture, version: RbacVersion) =>
  eventually(async () => {
    expect(await parsedEntry(t)).toMatchObject({ ...version, code: PERMISSION_CODE_VERSION });
  });
const EPOCH = '1:1';
const grantCustomerView = (t: Fixture) =>
  withTenant(t.tenantId, (tx) =>
    tx.insert(rolePermissions).values({
      tenantId: t.tenantId,
      roleId: t.role,
      permissionKey: 'customer.view',
      scope: 'assigned',
    }),
  );

/** A Redis that is down: a server we keep listening (no other process can take its port) that
 * drops every connection at once, so the client never becomes ready. close() stops both. */
async function deadRedis(): Promise<{ client: Redis; close: () => Promise<void> }> {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const client = new Redis({ host: '127.0.0.1', port, ...PERMISSION_CACHE_REDIS_OPTIONS });
  client.on('error', () => undefined);
  const close = async () => {
    client.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { client, close };
}

/** The error ioredis raises for a command it refuses at once (not connected, no offline queue);
 * a command that waited would fail with "Command timed out" instead. */
const NOT_QUEUED = /enableOfflineQueue options is false/;

/** A server that answers +OK to every command (the client's connection handshake) until muted,
 * then never answers again: a connected Redis that stops responding. */
async function silentServer() {
  const sockets: Socket[] = [];
  const state = { muted: false };
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on('data', (chunk) => {
      if (state.muted) return;
      // One RESP array per command; a chunk may hold several pipelined commands.
      const commands = chunk.toString('latin1').split(/^\*/m).length - 1;
      socket.write('+OK\r\n'.repeat(Math.max(commands, 1)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, sockets, state, port: (server.address() as { port: number }).port };
}

describe('PermissionCache', () => {
  it('keys entries per tenant and user; non-UUID ids are never cached', async () => {
    const tenant = uuidv7();
    const user = uuidv7();
    const entry = { revision: 1, epoch: EPOCH, effective: PLANTED };
    expect(permissionCacheKey(tenant.toUpperCase(), user)).toBe(
      `perm:${tenant}:${user}:${PERMISSION_CODE_VERSION}`,
    );
    expect(permissionCacheKey('demo', user)).toBeUndefined();
    expect(permissionCacheKey(tenant, `${user}*`)).toBeUndefined();
    expect(await cache.write(tenant, 'x', entry)).toBe(false);
    expect(await cache.read(tenant, 'x')).toBeUndefined();
    expect(() => new PermissionCache(redis, { ttlSeconds: 0 })).toThrow(RangeError);
  });

  it('stores only versions and permissions, with a bounded TTL', async () => {
    const [tenant, user] = [uuidv7(), uuidv7()];
    const entry = { revision: 7, epoch: EPOCH, effective: PLANTED };
    expect(await cache.write(tenant, user, entry)).toBe(true);
    const key = permissionCacheKey(tenant, user)!;
    expect(JSON.parse((await redis.get(key))!)).toEqual({
      v: 2,
      code: PERMISSION_CODE_VERSION,
      ...entry,
    });
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(PERMISSION_CACHE_TTL_SECONDS);
    expect(await cache.read(tenant, user)).toEqual(entry);
    // Another tenant's key for the same user id is a different entry.
    expect(await cache.read(uuidv7(), user)).toBeUndefined();
    // Invalid values are refused before Redis.
    const bad = {
      isOwner: false,
      permissions: { 'no.such': ALL },
    } as unknown as EffectivePermissions;
    expect(await cache.write(tenant, user, { ...entry, effective: bad })).toBe(false);
    expect(await cache.write(tenant, user, { ...entry, revision: -1 })).toBe(false);
    expect(await cache.write(tenant, user, { ...entry, epoch: '' })).toBe(false);
  });

  it('keys entries by the code that computed them (catalogue, rules and loader)', async () => {
    expect(PERMISSION_LOADER_VERSION).toBe(1);
    expect(PERMISSION_CODE_VERSION).toBe(permissionCodeVersion(RULES, 1, PERMISSION_CATALOGUE));
    expect(permissionCodeVersion(RULES + 1, 1, PERMISSION_CATALOGUE)).not.toBe(
      PERMISSION_CODE_VERSION,
    );
    expect(permissionCodeVersion(RULES, 2, PERMISSION_CATALOGUE)).not.toBe(PERMISSION_CODE_VERSION);
    const changed = { ...PERMISSION_CATALOGUE, 'chat.view': { module: 'chat', scopes: ['all'] } };
    expect(permissionCodeVersion(RULES, 1, changed)).not.toBe(PERMISSION_CODE_VERSION);
    // Two builds of a rolling deploy keep separate entries: neither reads nor overwrites the other.
    const [tenant, user] = [uuidv7(), uuidv7()];
    const otherBuild = new PermissionCache(redis, { codeVersion: 'previous-build' });
    const theirs = { revision: 3, epoch: EPOCH, effective: PLANTED };
    const ours = { revision: 3, epoch: EPOCH, effective: { isOwner: false, permissions: {} } };
    expect(await otherBuild.write(tenant, user, theirs)).toBe(true);
    expect(await cache.read(tenant, user)).toBeUndefined();
    expect(await cache.write(tenant, user, ours)).toBe(true);
    expect(await otherBuild.read(tenant, user)).toEqual(theirs);
    expect(await cache.read(tenant, user)).toEqual(ours);
    // invalidate() deletes this build's entry; the other build's one expires within its TTL.
    expect(await cache.invalidate(tenant, [user])).toBe(true);
    expect(await cache.read(tenant, user)).toBeUndefined();
    expect(await otherBuild.read(tenant, user)).toEqual(theirs);
    expect(
      await redis.ttl(permissionCacheKey(tenant, user, 'previous-build')!),
    ).toBeLessThanOrEqual(PERMISSION_CACHE_TTL_SECONDS);
  });

  it('fits a chain-wide manager of a 500-branch tenant; logs oversize skips, rate-limited', async () => {
    const branches500 = Array.from({ length: 500 }, () => uuidv7()).sort();
    const wide = { all: false, branchIds: branches500, assigned: true, own: false };
    const big = {
      isOwner: false,
      permissions: Object.fromEntries(Object.keys(PERMISSION_CATALOGUE).map((p) => [p, wide])),
    } as EffectivePermissions;
    const warn = vi.fn();
    const logged = new PermissionCache(redis, { logger: { warn } });
    const [tenant, user] = [uuidv7(), uuidv7()];
    expect(await logged.write(tenant, user, { revision: 1, epoch: EPOCH, effective: big })).toBe(
      true,
    );
    expect(await logged.read(tenant, user)).toEqual({ revision: 1, epoch: EPOCH, effective: big });
    expect(warn).not.toHaveBeenCalled();
    const branches2000 = Array.from({ length: 2_000 }, () => uuidv7()).sort();
    const huge = {
      isOwner: false,
      permissions: Object.fromEntries(
        Object.keys(PERMISSION_CATALOGUE).map((p) => [p, { ...wide, branchIds: branches2000 }]),
      ),
    } as EffectivePermissions;
    const tooBig = { revision: 2, epoch: EPOCH, effective: huge };
    expect(await logged.write(tenant, user, tooBig)).toBe(false);
    expect(await logged.write(tenant, user, tooBig)).toBe(false);
    expect(warn).toHaveBeenCalledOnce(); // the second skip waits for the next interval
    expect(warn).toHaveBeenCalledWith('permission cache degraded', {
      code: 'PERMISSION_CACHE_ENTRY_TOO_LARGE',
      count: 1,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(tenant);
  });

  const entry = (fields: Record<string, unknown>) =>
    JSON.stringify({ v: 2, code: PERMISSION_CODE_VERSION, revision: 1, epoch: EPOCH, ...fields });
  it.each([
    ['not JSON', '{'],
    ['JSON null', 'null'],
    ['another entry layout', entry({ v: 1, effective: PLANTED })],
    [
      'a missing code version',
      JSON.stringify({ v: 2, revision: 1, epoch: EPOCH, effective: PLANTED }),
    ],
    ['a missing epoch', entry({ epoch: undefined, effective: PLANTED })],
    ['a string revision', entry({ revision: '1', effective: PLANTED })],
    ['an extra field', entry({ effective: PLANTED, userId: 'x' })],
    ['an unknown permission', entry({ effective: { isOwner: false, permissions: { x: ALL } } })],
    [
      'a non-canonical scope',
      entry({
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
    await redis.set(permissionCacheKey(tenant, user)!, value, 'EX', 60);
    expect(await cache.read(tenant, user)).toBeUndefined();
  });

  it('accepts the control entry of the miss table', async () => {
    const [tenant, user] = [uuidv7(), uuidv7()];
    await redis.set(permissionCacheKey(tenant, user)!, entry({ effective: PLANTED }), 'EX', 60);
    expect(await cache.read(tenant, user)).toEqual({
      revision: 1,
      epoch: EPOCH,
      effective: PLANTED,
    });
  });

  it('deletes the named valid users of the named tenant, skipping invalid ids', async () => {
    const [tenant, other, a, b, c] = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const entry = { revision: 3, epoch: EPOCH, effective: PLANTED };
    await Promise.all([
      cache.write(tenant, a, entry),
      cache.write(tenant, b, entry),
      cache.write(tenant, c, entry),
      cache.write(other, a, entry),
    ]);
    expect(await cache.invalidate(tenant, [a, a])).toBe(true);
    expect(await cache.read(tenant, a)).toBeUndefined();
    expect(await cache.read(tenant, b)).toEqual(entry);
    expect(await cache.read(other, a)).toEqual(entry);
    expect(await cache.invalidate(tenant, ['legacy-id', b, '*', c])).toBe(true);
    expect(await cache.read(tenant, b)).toBeUndefined();
    expect(await cache.read(tenant, c)).toBeUndefined();
    expect(await cache.invalidate(tenant, [])).toBe(true);
    expect(await cache.invalidate(tenant, ['*'])).toBe(true);
  });

  it('turns an unreachable Redis into immediate misses and false, never an exception', async () => {
    const dead = await deadRedis();
    try {
      const down = new PermissionCache(dead.client);
      const [tenant, user] = [uuidv7(), uuidv7()];
      for (let i = 0; i < 5; i++) {
        expect(await down.read(tenant, user)).toBeUndefined();
        const entry = { revision: 1, epoch: EPOCH, effective: PLANTED };
        expect(await down.write(tenant, user, entry)).toBe(false);
        expect(await down.invalidate(tenant, [user])).toBe(false);
      }
      // Each command is refused at once (no offline queue), never left to time out.
      await expect(dead.client.get('perm:probe')).rejects.toThrow(NOT_QUEUED);
      await expect(dead.client.set('perm:probe', '1')).rejects.toThrow(NOT_QUEUED);
    } finally {
      await dead.close();
    }
  });

  it('bounds a Redis that never answers by the command timeout', async () => {
    const { server, sockets, state, port } = await silentServer();
    const silent = new Redis({
      host: '127.0.0.1',
      port,
      ...PERMISSION_CACHE_REDIS_OPTIONS,
      lazyConnect: false,
      enableReadyCheck: false,
    });
    silent.on('error', () => undefined);
    try {
      await eventually(() => expect(silent.status).toBe('ready'));
      state.muted = true;
      const slow = new PermissionCache(silent);
      const started = Date.now();
      expect(await slow.read(uuidv7(), uuidv7())).toBeUndefined();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(PERMISSION_CACHE_REDIS_OPTIONS.commandTimeout - 20);
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      silent.disconnect();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('creates a lazy client that connects on first use and closes cleanly', async () => {
    const client = createPermissionCacheRedis(config.redis);
    expect(client.status).toBe('wait');
    const lazy = new PermissionCache(client);
    const [tenant, user] = [uuidv7(), uuidv7()];
    expect(await lazy.read(tenant, user)).toBeUndefined(); // starts connecting, fails fast
    await eventually(() => expect(client.status).toBe('ready'));
    const entry = { revision: 1, epoch: EPOCH, effective: PLANTED };
    expect(await lazy.write(tenant, user, entry)).toBe(true);
    expect(await lazy.read(tenant, user)).toEqual(entry);
    const ended = new Promise((resolve) => client.once('end', resolve));
    expect(await client.quit()).toBe('OK');
    await ended;
    expect(client.status).toBe('end');
  });
});

describe('PermissionsService', () => {
  it('computes from the DB on a miss and caches with the version read', async () => {
    const t = await rbacTenant();
    const effective = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(effective!, 'chat.view')?.branchIds).toEqual([t.b1]);
    const version = await versionOf(t);
    expect(version.epoch).toMatch(/^[0-9]+:[0-9]+$/);
    await entryAt(t, version);
    expect(await parsedEntry(t)).toEqual({
      v: 2,
      code: PERMISSION_CODE_VERSION,
      ...version,
      effective,
    });
  });

  it('serves an entry only when revision and epoch equal the current DB version', async () => {
    const t = await rbacTenant();
    const version = await versionOf(t);
    expect(version.revision).toBeGreaterThan(0);
    await cache.write(t.tenantId, t.lan, { ...version, effective: PLANTED });
    expect(await service.effectivePermissions(t.tenantId, t.lan)).toEqual(PLANTED);
    const stale: RbacVersion[] = [
      { ...version, revision: version.revision - 1 },
      { ...version, revision: version.revision + 1 },
      { ...version, revision: 0 },
      // Same revision, another database incarnation (a restore rewound the sequence).
      { ...version, epoch: `${version.epoch}0` },
    ];
    for (const other of stale) {
      await cache.write(t.tenantId, t.lan, { ...other, effective: PLANTED });
      const effective = await service.effectivePermissions(t.tenantId, t.lan);
      expect(effective).not.toEqual(PLANTED);
      expect(scopeOf(effective!, 'chat.view')).toBeDefined();
      await entryAt(t, version);
    }
  });

  it('ignores an entry another build wrote, even at the current version', async () => {
    const t = await rbacTenant();
    const version = await versionOf(t);
    const otherBuild = new PermissionCache(redis, { codeVersion: 'previous-build' });
    await otherBuild.write(t.tenantId, t.lan, { ...version, effective: PLANTED });
    const effective = await service.effectivePermissions(t.tenantId, t.lan);
    expect(effective).not.toEqual(PLANTED);
    await entryAt(t, version);
  });

  it('recomputes over a corrupt entry and replaces it', async () => {
    const t = await rbacTenant();
    await redis.set(permissionCacheKey(t.tenantId, t.lan)!, '{"v":2,"revision":', 'EX', 60);
    const effective = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(effective!, 'chat.view')).toBeDefined();
    await entryAt(t, await versionOf(t));
    expect((await parsedEntry(t))!.effective).toEqual(effective);
  });

  it('does not wait for the cache write, and an unavailable Redis costs no timeout', async () => {
    const t = await rbacTenant();
    const set = vi.fn(() => new Promise<never>(() => undefined)); // a write that never settles
    const unavailable = {
      get: () => Promise.reject(new Error('Stream is not writeable')),
      set,
      del: () => Promise.reject(new Error('Stream is not writeable')),
    } as unknown as PermissionCacheRedis;
    const effective = await new PermissionsService(
      new PermissionCache(unavailable),
    ).effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(effective!, 'chat.view')?.branchIds).toEqual([t.b1]);
    expect(set).toHaveBeenCalledOnce(); // attempted, never awaited
    // With the real fail-fast client to a dead port the call costs no command timeout either.
    const dead = await deadRedis();
    try {
      const outage = new PermissionsService(new PermissionCache(dead.client));
      for (let i = 0; i < 3; i++) {
        const fromDb = await outage.effectivePermissions(t.tenantId, t.lan);
        expect(scopeOf(fromDb!, 'chat.view')).toBeDefined();
      }
      // The cache's commands are refused at once, so no call waited on a command timeout.
      await expect(dead.client.get('perm:probe')).rejects.toThrow(NOT_QUEUED);
    } finally {
      await dead.close();
    }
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
      await entryAt(t, await versionOf(t)); // warm
      await change(t); // committed; the cache entry is left in place
      check((await service.effectivePermissions(t.tenantId, t.lan))!);
      await entryAt(t, await versionOf(t));
    },
  );

  it('serves a matching entry at the version read once, then reloads after a revision change', async () => {
    const [a, b] = [await rbacTenant('Spa version A'), await rbacTenant('Spa version B')];
    const v1 = await service.rbacVersion(a.tenantId);
    expect(v1).toEqual(await versionOf(a));
    const beforeB = await service.rbacVersion(b.tenantId);
    expect(await cache.write(a.tenantId, a.lan, { ...v1, effective: PLANTED })).toBe(true);
    expect(await service.effectivePermissions(a.tenantId, a.lan, v1)).toEqual(PLANTED);
    await grantCustomerView(a);
    const v2 = await service.rbacVersion(a.tenantId);
    expect(v2.revision).toBeGreaterThan(v1.revision);
    expect(await service.rbacVersion(b.tenantId)).toEqual(beforeB); // another tenant's version is unchanged
    const effective = await service.effectivePermissions(a.tenantId, a.lan, v2);
    expect(scopeOf(effective!, 'customer.view')?.assigned).toBe(true);
    await entryAt(a, v2);
  });

  it('rejects the late write of an old loader that raced a committed change', async () => {
    const t = await rbacTenant();
    let release!: () => void;
    let parked!: () => void;
    let landed!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reachedSet = new Promise<void>((resolve) => (parked = resolve));
    const written = new Promise<void>((resolve) => (landed = resolve));
    const paused: PermissionCacheRedis = {
      get: (key: string) => redis.get(key),
      del: (...keys: string[]) => redis.del(...keys),
      set: (async (...args: Parameters<Redis['set']>) => {
        parked();
        await gate;
        const reply = await (redis.set as (...a: unknown[]) => Promise<unknown>)(...args);
        landed();
        return reply;
      }) as unknown as Redis['set'],
    } as PermissionCacheRedis;
    const oldLoader = new PermissionsService(new PermissionCache(paused));
    const old = await oldLoader.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(old!, 'customer.view')).toBeUndefined(); // valid at its time
    await reachedSet; // computed and tagged, not yet written
    const oldVersion = await versionOf(t);
    await grantCustomerView(t); // committed while the old loader's write is parked
    release();
    await written;
    expect(await parsedEntry(t)).toMatchObject(oldVersion); // the stale entry landed
    const fresh = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(fresh!, 'customer.view')?.assigned).toBe(true);
    await entryAt(t, await versionOf(t));
  });

  it('sees every change of concurrent committed RBAC transactions', async () => {
    const t = await rbacTenant();
    await service.effectivePermissions(t.tenantId, t.lan);
    await entryAt(t, await versionOf(t)); // warm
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
    await service.effectivePermissions(t.tenantId, t.lan);
    const oldVersion = await versionOf(t);
    await entryAt(t, oldVersion); // entry at the old revision
    const dead = await deadRedis();
    try {
      const duringOutage = new PermissionsService(new PermissionCache(dead.client));
      await grantCustomerView(t);
      expect(await new PermissionCache(dead.client).invalidate(t.tenantId, [t.lan])).toBe(false);
      const fromDb = await duringOutage.effectivePermissions(t.tenantId, t.lan);
      expect(scopeOf(fromDb!, 'customer.view')?.assigned).toBe(true);
    } finally {
      await dead.close();
    }
    // Redis is back with the stale entry still in it.
    expect(await parsedEntry(t)).toMatchObject(oldVersion);
    const recovered = await service.effectivePermissions(t.tenantId, t.lan);
    expect(scopeOf(recovered!, 'customer.view')?.assigned).toBe(true);
  });

  it('fails closed when the DB fails, even with a matching entry in Redis', async () => {
    const t = await rbacTenant();
    await cache.write(t.tenantId, t.lan, { ...(await versionOf(t)), effective: PLANTED });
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
    const nobody = uuidv7();
    expect(await service.effectivePermissions(a.tenantId, nobody)).toBeUndefined();
    expect(await service.effectivePermissions(a.tenantId, 'not-a-uuid')).toBeUndefined();
    await expect(service.effectivePermissions('demo', a.lan)).rejects.toMatchObject({
      code: 'TENANT_ID_INVALID',
    });
    expect(await redis.get(permissionCacheKey(b.tenantId, a.lan)!)).toBeNull();
    expect(await redis.get(permissionCacheKey(a.tenantId, nobody)!)).toBeNull();
  });
});
