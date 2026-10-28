// PermissionChanges (S1-08g; permissions.md §4.4, US-TEN-17; CLAUDE.md invariants 2, 3 and 8) on
// the Compose Postgres (spa_app, RLS) and Redis: the RBAC revision is locked before the mutation,
// affected users are read before removals (role holders at any branch or chain-wide, a branch's
// users plus every chain-wide user, a user target itself), the mutation and its mandatory audit
// entries commit or roll back together, cache entries are deleted only after COMMIT, a rollback
// deletes nothing, and a failed deletion never serves stale grants (revision-checked reads).
// Every test makes its own tenant and users (fresh UUID v7): no row or key of an earlier run matters.
import { and, eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  auditLogs,
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  createPermissionCacheRedis,
  PermissionCache,
  type PermissionCacheRedis,
  permissionCacheKey,
} from '../../src/modules/rbac/permission-cache.js';
import {
  affectedUsers,
  type PermissionChangeAudit,
  PermissionChangeError,
  PermissionChanges,
} from '../../src/modules/rbac/permission-change.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, sqlStateOf, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const redis: Redis = createPermissionCacheRedis(config.redis);
const writer = new AuditWriter();

beforeAll(async () => {
  await redis.connect();
});
afterAll(async () => {
  await redis.quit();
  await closeDatabase();
});

/**
 * Branches b1, b2; role R (chat.view at branch) held by lan at b1 and by mai chain-wide; role S
 * (report.view at branch) held by hoa at b2 and by an chain-wide; vy has no assignment.
 */
async function rbacTenant() {
  const tenantId = await createTestTenant('Spa permission change');
  const t = {
    tenantId,
    b1: uuidv7(),
    b2: uuidv7(),
    r: uuidv7(),
    s: uuidv7(),
    lan: uuidv7(),
    mai: uuidv7(),
    hoa: uuidv7(),
    an: uuidv7(),
    vy: uuidv7(),
  };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values([
      { id: t.b1, tenantId, name: 'CS1' },
      { id: t.b2, tenantId, name: 'CS2' },
    ]);
    await tx.insert(roles).values([
      { id: t.r, tenantId, name: 'Lễ tân' },
      { id: t.s, tenantId, name: 'Kế toán' },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId, roleId: t.r, permissionKey: 'chat.view', scope: 'branch' },
      { tenantId, roleId: t.s, permissionKey: 'report.view', scope: 'branch' },
    ]);
    await tx.insert(users).values(
      [t.lan, t.mai, t.hoa, t.an, t.vy].map((id) => ({
        id,
        tenantId,
        fullName: 'Nhân viên',
        email: `${id}@spa.vn`,
        status: 'active' as const,
      })),
    );
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: t.lan, branchId: t.b1, roleId: t.r },
      { tenantId, userId: t.mai, branchId: null, roleId: t.r },
      { tenantId, userId: t.hoa, branchId: t.b2, roleId: t.s },
      { tenantId, userId: t.an, branchId: null, roleId: t.s },
    ]);
  });
  return t;
}
type Fixture = Awaited<ReturnType<typeof rbacTenant>>;
const cachedUsers = (t: Fixture) => [t.lan, t.mai, t.hoa, t.an, t.vy];

/** Caches every user's current permissions (computed from committed state, as the service does). */
async function prime(t: Fixture) {
  const cache = new PermissionCache(redis);
  for (const user of cachedUsers(t)) {
    const loaded = await withTenant(t.tenantId, (tx) => loadEffectivePermissions(tx, user));
    expect(await cache.write(t.tenantId, user, loaded!)).toBe(true);
  }
}

/** The users of the fixture whose cache entry is gone. */
async function invalidated(t: Fixture): Promise<string[]> {
  const gone: string[] = [];
  for (const user of cachedUsers(t)) {
    if ((await redis.exists(permissionCacheKey(t.tenantId, user)!)) === 0) gone.push(user);
  }
  return gone.sort();
}

const audit = (t: Fixture, objectId = t.r): PermissionChangeAudit => ({
  action: 'role.updated',
  actor: { kind: 'user', id: t.lan },
  objectId,
  after: { permissions: [{ permission: 'customer.view', scope: 'assigned' }] },
});

const grantCustomerView = (tx: Tx, t: Fixture) =>
  tx.insert(rolePermissions).values({
    tenantId: t.tenantId,
    roleId: t.r,
    permissionKey: 'customer.view',
    scope: 'assigned',
  });

const auditRows = (t: Fixture, objectId: string) =>
  withTenant(t.tenantId, (tx) =>
    tx
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.objectId, objectId), eq(auditLogs.objectType, 'role'))),
  );
const hasCustomerView = (t: Fixture) =>
  withTenant(t.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(rolePermissions)
      .where(
        and(eq(rolePermissions.roleId, t.r), eq(rolePermissions.permissionKey, 'customer.view')),
      );
    return rows.length > 0;
  });

/** A gate a test opens: the change waits on it inside its transaction. */
function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  return { open, arrived, wait: () => (reached(), opened) };
}

/** From a transaction of its own: can the tenant's RBAC revision row be locked right now? */
const revisionLockFree = (t: Fixture) =>
  withTenant(t.tenantId, (tx) =>
    tx.execute(sql`SELECT 1 FROM rbac_revisions
                    WHERE tenant_id = current_setting('app.tenant_id')::uuid FOR UPDATE NOWAIT`),
  ).then(
    () => true,
    (error: unknown) => {
      if (sqlStateOf(error) === '55P03') return false;
      throw error;
    },
  );

describe('affectedUsers', () => {
  it('derives role holders, branch users plus chain-wide users, and user targets', async () => {
    const t = await rbacTenant();
    const read = (targets: Parameters<typeof affectedUsers>[1]) =>
      withTenant(t.tenantId, (tx) => affectedUsers(tx, targets));
    expect(await read({ roleIds: [t.r] })).toEqual([t.lan, t.mai].sort());
    expect(await read({ branchIds: [t.b2] })).toEqual([t.mai, t.hoa, t.an].sort());
    expect(await read({ userIds: [t.vy] })).toEqual([t.vy]); // no assignment, still affected
    expect(await read({ roleIds: [t.s], userIds: [t.lan.toUpperCase()] })).toEqual(
      [t.lan, t.hoa, t.an].sort(),
    );
    // Another tenant's ids name nobody here (RLS + tenant filter).
    const other = await rbacTenant();
    expect(await read({ roleIds: [other.r], userIds: [other.vy], branchIds: [other.b1] })).toEqual(
      [t.mai, t.an].sort(), // only this tenant's chain-wide users (a branch target)
    );
    expect(await read({ roleIds: [other.r], userIds: [other.vy] })).toEqual([]);
  });

  it('rejects malformed and empty targets', async () => {
    const t = await rbacTenant();
    const read = (targets: object) =>
      withTenant(t.tenantId, (tx) => affectedUsers(tx, targets as never));
    await expect(read({})).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_NO_TARGET' });
    await expect(read({ userIds: ['*'] })).rejects.toMatchObject({
      code: 'PERMISSION_CHANGE_TARGET_INVALID',
    });
    await expect(read({ roleIds: [t.r], tenantIds: [t.tenantId] })).rejects.toBeInstanceOf(
      PermissionChangeError,
    );
  });
});

describe('PermissionChanges.apply', () => {
  it('commits a role change with its audit entry, then invalidates every holder', async () => {
    const t = await rbacTenant();
    await prime(t);
    const changes = new PermissionChanges(new PermissionCache(redis), writer);
    const result = await changes.apply(t.tenantId, {
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await grantCustomerView(tx, t);
        return { result: 'done', audit: [audit(t)] };
      },
    });
    expect(result).toBe('done');
    expect(await invalidated(t)).toEqual([t.lan, t.mai].sort()); // chain-wide holder included
    expect(await auditRows(t, t.r)).toEqual([{ action: 'role.updated' }]);
    const service = new PermissionsService(new PermissionCache(redis));
    const lan = await service.effectivePermissions(t.tenantId, t.lan);
    expect(lan?.permissions['customer.view']).toBeDefined();
  });

  it('collects holders before the mutation removes their assignments', async () => {
    const t = await rbacTenant();
    await prime(t);
    const changes = new PermissionChanges(new PermissionCache(redis), writer);
    await changes.apply(t.tenantId, {
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await tx.delete(userBranchRoles).where(eq(userBranchRoles.roleId, t.r));
        return { result: undefined, audit: [audit(t)] };
      },
    });
    // After COMMIT the role has no holder left: only the earlier read could name lan and mai.
    expect(await withTenant(t.tenantId, (tx) => affectedUsers(tx, { roleIds: [t.r] }))).toEqual([]);
    expect(await invalidated(t)).toEqual([t.lan, t.mai].sort());
  });

  it('also invalidates users the mutation newly assigns to a targeted role', async () => {
    const t = await rbacTenant();
    await prime(t);
    await new PermissionChanges(new PermissionCache(redis), writer).apply(t.tenantId, {
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: t.tenantId, userId: t.vy, branchId: t.b2, roleId: t.r });
        return { result: undefined, audit: [audit(t)] };
      },
    });
    expect(await invalidated(t)).toEqual([t.lan, t.mai, t.vy].sort());
  });

  it('archiving a branch invalidates its users and every chain-wide user', async () => {
    const t = await rbacTenant();
    await prime(t);
    await new PermissionChanges(new PermissionCache(redis), writer).apply(t.tenantId, {
      targets: { branchIds: [t.b1] },
      mutate: async (tx) => {
        await tx
          .update(branches)
          .set({ status: 'archived', archivedAt: new Date() })
          .where(eq(branches.id, t.b1));
        return { result: undefined, audit: [audit(t)] };
      },
    });
    expect(await invalidated(t)).toEqual([t.lan, t.mai, t.an].sort()); // hoa (b2 only) kept
  });

  it('disabling a user invalidates that user only and the next read sees no grant', async () => {
    const t = await rbacTenant();
    await prime(t);
    await new PermissionChanges(new PermissionCache(redis), writer).apply(t.tenantId, {
      targets: { userIds: [t.hoa] },
      mutate: async (tx) => {
        await tx
          .update(users)
          .set({ status: 'disabled', disabledAt: new Date() })
          .where(eq(users.id, t.hoa));
        return { result: undefined, audit: [audit(t)] };
      },
    });
    expect(await invalidated(t)).toEqual([t.hoa]);
    const service = new PermissionsService(new PermissionCache(redis));
    const hoa = await service.effectivePermissions(t.tenantId, t.hoa);
    expect(hoa?.permissions['report.view']).toBeUndefined();
  });

  it('deletes cache entries only after COMMIT', async () => {
    const t = await rbacTenant();
    await prime(t);
    const cache = new PermissionCache(redis);
    const seen: boolean[] = [];
    const real = cache.invalidate.bind(cache);
    vi.spyOn(cache, 'invalidate').mockImplementation(async (tenantId, ids) => {
      seen.push(await hasCustomerView(t)); // a separate transaction: committed state only
      return real(tenantId, ids);
    });
    await new PermissionChanges(cache, writer).apply(t.tenantId, {
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await grantCustomerView(tx, t);
        return { result: undefined, audit: [audit(t)] };
      },
    });
    expect(seen).toEqual([true]);
  });

  it('a throwing mutation rolls back and invalidates nothing', async () => {
    const t = await rbacTenant();
    await prime(t);
    const cache = new PermissionCache(redis);
    const invalidate = vi.spyOn(cache, 'invalidate');
    const failure = new Error('business rule');
    await expect(
      new PermissionChanges(cache, writer).apply(t.tenantId, {
        targets: { roleIds: [t.r] },
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(invalidate).not.toHaveBeenCalled();
    expect(await invalidated(t)).toEqual([]);
    expect(await hasCustomerView(t)).toBe(false);
  });

  it('a failing audit entry rolls back the mutation and earlier audit entries together', async () => {
    const t = await rbacTenant();
    await prime(t);
    const cache = new PermissionCache(redis);
    const invalidate = vi.spyOn(cache, 'invalidate');
    const bad = { ...audit(t), actor: { kind: 'anonymous' } } as unknown as PermissionChangeAudit;
    await expect(
      new PermissionChanges(cache, writer).apply(t.tenantId, {
        targets: { roleIds: [t.r] },
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          return { result: undefined, audit: [audit(t), bad] };
        },
      }),
    ).rejects.toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
    expect(invalidate).not.toHaveBeenCalled();
    expect(await hasCustomerView(t)).toBe(false);
    expect(await auditRows(t, t.r)).toEqual([]);
  });

  it('refuses an unaudited change (rolled back) and bad targets before any database access', async () => {
    const t = await rbacTenant();
    await prime(t);
    const cache = new PermissionCache(redis);
    const invalidate = vi.spyOn(cache, 'invalidate');
    await expect(
      new PermissionChanges(cache, writer).apply(t.tenantId, {
        targets: { roleIds: [t.r] },
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          return { result: undefined, audit: [] };
        },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_UNAUDITED' });
    expect(await hasCustomerView(t)).toBe(false);

    const db = vi.fn();
    const noDb = new PermissionChanges(cache, writer, db as never);
    const mutate = vi.fn();
    await expect(noDb.apply(t.tenantId, { targets: {}, mutate })).rejects.toMatchObject({
      code: 'PERMISSION_CHANGE_NO_TARGET',
    });
    await expect(
      noDb.apply(t.tenantId, { targets: { roleIds: ['not-a-uuid'] }, mutate }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_TARGET_INVALID' });
    expect(db).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('a failed deletion still returns, and the stale entry is never served', async () => {
    const t = await rbacTenant();
    await prime(t);
    const failingDel = {
      get: (key: string) => redis.get(key),
      set: (...args: unknown[]) => (redis.set as (...a: unknown[]) => unknown)(...args),
      del: () => Promise.reject(new Error('redis down')),
    } as unknown as PermissionCacheRedis;
    const result = await new PermissionChanges(new PermissionCache(failingDel), writer).apply(
      t.tenantId,
      {
        targets: { roleIds: [t.r] },
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          return { result: 'committed', audit: [audit(t)] };
        },
      },
    );
    expect(result).toBe('committed');
    expect(await invalidated(t)).toEqual([]); // the old entries are still in Redis
    const service = new PermissionsService(new PermissionCache(redis));
    for (const user of [t.lan, t.mai]) {
      const effective = await service.effectivePermissions(t.tenantId, user);
      expect(effective?.permissions['customer.view']).toBeDefined();
    }
  });

  it('holds the RBAC revision lock from before the mutation until COMMIT, after beforeLock', async () => {
    const t = await rbacTenant();
    const inBeforeLock = gate();
    const inMutate = gate();
    const order: string[] = [];
    const running = new PermissionChanges(new PermissionCache(redis), writer).apply(t.tenantId, {
      targets: { roleIds: [t.r] },
      beforeLock: async () => {
        order.push('beforeLock');
        await inBeforeLock.wait();
      },
      mutate: async (tx) => {
        order.push('mutate');
        await inMutate.wait();
        await grantCustomerView(tx, t);
        return { result: undefined, audit: [audit(t)] };
      },
    });
    await inBeforeLock.arrived;
    expect(await revisionLockFree(t)).toBe(true); // the quota-lock step runs before the RBAC lock
    inBeforeLock.open();
    await inMutate.arrived;
    expect(await revisionLockFree(t)).toBe(false); // locked before the mutation's first statement
    inMutate.open();
    await running;
    expect(order).toEqual(['beforeLock', 'mutate']);
    expect(await revisionLockFree(t)).toBe(true); // released at COMMIT
  });
});
