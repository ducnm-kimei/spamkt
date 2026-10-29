// PermissionChanges (S1-08g; permissions.md §4.4, US-TEN-17; CLAUDE.md invariants 2, 3 and 8) on
// the Compose Postgres (spa_app, RLS) and Redis: the optional quota lock, then the RBAC revision,
// are locked before the mutation; affected users are read before removals (role holders at any
// branch or chain-wide, a branch's users plus every chain-wide user, a user target itself) and
// again with the targets the mutation created (merged lists still capped); the mutation and its
// mandatory audit entries (of the change's kind, every target audited) commit or roll back
// together; cache entries are deleted only after COMMIT, in concurrent chunks; a rollback deletes
// nothing; a failed deletion is logged (code and count only) and never serves stale grants
// (revision-checked reads); a quota-taking mutate needs lockQuota: true at compile time.
// Every test makes its own tenant and users (fresh UUID v7): no row or key of an earlier run matters.
import { and, eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  auditLogs,
  branches,
  plans,
  rolePermissions,
  roles,
  subscriptions,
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
  INVALIDATE_CHUNK,
  PERMISSION_CHANGE_MAX_TARGETS,
  type PermissionChangeAudit,
  PermissionChangeError,
  PermissionChanges,
} from '../../src/modules/rbac/permission-change.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  sqlStateOf,
  type Tx,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const redis: Redis = createPermissionCacheRedis(config.redis);
const writer = new AuditWriter();
const quiet = { warn: () => undefined };
const changesWith = (cache = new PermissionCache(redis)) =>
  new PermissionChanges(cache, writer, quiet);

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

const actor = (t: Fixture) => ({ kind: 'user' as const, id: t.lan });
const roleAudit = (t: Fixture, objectId = t.r): PermissionChangeAudit<'role'> => ({
  action: 'role.updated',
  actor: actor(t),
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

const auditActions = (t: Fixture, objectId: string) =>
  withTenant(t.tenantId, async (tx) =>
    (
      await tx
        .select({ action: auditLogs.action })
        .from(auditLogs)
        .where(eq(auditLogs.objectId, objectId))
    ).map((row) => row.action),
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

/** From a transaction of its own: can the tenant's row of `table` be locked right now? */
const lockFree = (t: Fixture, table: 'rbac_revisions' | 'subscriptions') =>
  withTenant(t.tenantId, (tx) =>
    tx.execute(sql`SELECT 1 FROM ${sql.identifier(table)}
                    WHERE tenant_id = current_setting('app.tenant_id')::uuid FOR UPDATE NOWAIT`),
  ).then(
    () => true,
    (error: unknown) => {
      if (sqlStateOf(error) === '55P03') return false;
      throw error;
    },
  );

/** Gives the fixture's tenant a trial subscription (quotas 3 / 20), as spa_platform does. */
async function subscribe(t: Fixture) {
  const [trial] = await withPlatform((tx) =>
    tx.select({ id: plans.id }).from(plans).where(eq(plans.code, 'trial')),
  );
  await withPlatformTenant(t.tenantId, (tx) =>
    tx.insert(subscriptions).values({
      tenantId: t.tenantId,
      planId: trial!.id,
      branchQuota: 3,
      userQuota: 20,
    }),
  );
}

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

  it('rejects malformed, oversized and empty targets', async () => {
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
    const many = Array.from({ length: PERMISSION_CHANGE_MAX_TARGETS + 1 }, () => uuidv7());
    await expect(read({ userIds: many })).rejects.toMatchObject({
      code: 'PERMISSION_CHANGE_TOO_MANY_TARGETS',
    });
  });
});

describe('PermissionChanges.apply', () => {
  it('commits a role change with its audit entry, then invalidates every holder', async () => {
    const t = await rbacTenant();
    await prime(t);
    const result = await changesWith().apply(t.tenantId, {
      kind: 'role',
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await grantCustomerView(tx, t);
        return { result: 'done', audit: [roleAudit(t)] };
      },
    });
    expect(result).toBe('done');
    expect(await invalidated(t)).toEqual([t.lan, t.mai].sort()); // chain-wide holder included
    expect(await auditActions(t, t.r)).toEqual(['role.updated']);
    const service = new PermissionsService(new PermissionCache(redis));
    const lan = await service.effectivePermissions(t.tenantId, t.lan);
    expect(lan?.permissions['customer.view']).toBeDefined();
  });

  it('collects holders before the mutation removes their assignments', async () => {
    const t = await rbacTenant();
    await prime(t);
    await changesWith().apply(t.tenantId, {
      kind: 'role',
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await tx.delete(userBranchRoles).where(eq(userBranchRoles.roleId, t.r));
        return { result: undefined, audit: [roleAudit(t)] };
      },
    });
    // After COMMIT the role has no holder left: only the earlier read could name lan and mai.
    expect(await withTenant(t.tenantId, (tx) => affectedUsers(tx, { roleIds: [t.r] }))).toEqual([]);
    expect(await invalidated(t)).toEqual([t.lan, t.mai].sort());
  });

  it('assignment changes: invalidates the assigned user, audited as user_role.*', async () => {
    const t = await rbacTenant();
    await prime(t);
    await changesWith().apply(t.tenantId, {
      kind: 'assignment',
      targets: { userIds: [t.vy] },
      mutate: async (tx) => {
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: t.tenantId, userId: t.vy, branchId: t.b2, roleId: t.r });
        return {
          result: undefined,
          audit: [
            {
              action: 'user_role.assigned',
              actor: actor(t),
              objectId: t.vy,
              after: { roleId: t.r, branchId: t.b2 },
            },
          ],
        };
      },
    });
    expect(await invalidated(t)).toEqual([t.vy]);
    expect(await auditActions(t, t.vy)).toEqual(['user_role.assigned']);
  });

  it('archiving a branch invalidates its users and every chain-wide user', async () => {
    const t = await rbacTenant();
    await prime(t);
    await changesWith().apply(t.tenantId, {
      kind: 'branch_status',
      targets: { branchIds: [t.b1] },
      mutate: async (tx) => {
        await tx
          .update(branches)
          .set({ status: 'archived', archivedAt: new Date() })
          .where(eq(branches.id, t.b1));
        return {
          result: undefined,
          audit: [{ action: 'branch.archived', actor: actor(t), objectId: t.b1 }],
        };
      },
    });
    expect(await invalidated(t)).toEqual([t.lan, t.mai, t.an].sort()); // hoa (b2 only) kept
    expect(await auditActions(t, t.b1)).toEqual(['branch.archived']);
  });

  it('a branch created inside mutate, named by its returned targets, invalidates chain-wide users', async () => {
    const t = await rbacTenant();
    await prime(t);
    const created = await changesWith().apply(t.tenantId, {
      kind: 'branch_status',
      targets: {}, // the caller has no id yet: the mutation creates it
      mutate: async (tx) => {
        const [row] = await tx
          .insert(branches)
          .values({ tenantId: t.tenantId, name: 'CS3' })
          .returning({ id: branches.id });
        const id = row!.id;
        return {
          result: id,
          audit: [{ action: 'branch.created', actor: actor(t), objectId: id }],
          targets: { branchIds: [id] },
        };
      },
    });
    expect(await invalidated(t)).toEqual([t.mai, t.an].sort());
    expect(await auditActions(t, created)).toEqual(['branch.created']);
  });

  it('disabling a user invalidates that user only and the next read sees no grant', async () => {
    const t = await rbacTenant();
    await prime(t);
    await changesWith().apply(t.tenantId, {
      kind: 'user_status',
      targets: { userIds: [t.hoa] },
      mutate: async (tx) => {
        await tx
          .update(users)
          .set({ status: 'disabled', disabledAt: new Date() })
          .where(eq(users.id, t.hoa));
        return {
          result: undefined,
          audit: [{ action: 'user.disabled', actor: actor(t), objectId: t.hoa }],
        };
      },
    });
    expect(await invalidated(t)).toEqual([t.hoa]);
    expect(await auditActions(t, t.hoa)).toEqual(['user.disabled']);
    const service = new PermissionsService(new PermissionCache(redis));
    const hoa = await service.effectivePermissions(t.tenantId, t.hoa);
    expect(hoa?.permissions['report.view']).toBeUndefined();
  });

  it('user_password_set: invalidates the user and accepts user.password_set only (S1-10a)', async () => {
    const t = await rbacTenant();
    await prime(t);
    const activate = (audit: PermissionChangeAudit<'user_password_set'>[]) =>
      changesWith().apply(t.tenantId, {
        kind: 'user_password_set',
        targets: { userIds: [t.hoa] },
        mutate: async () => ({ result: undefined, audit }),
      });
    const set = {
      action: 'user.password_set' as const,
      actor: { kind: 'anonymous' as const },
      objectId: t.hoa,
      after: { password: 'changed' as const, purpose: 'activation' as const },
    };
    // Activation is not "enabled", and a status change is not a password being set.
    await expect(
      activate([{ action: 'user.enabled', actor: actor(t), objectId: t.hoa } as never]),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_UNAUDITED' });
    await expect(
      changesWith().apply(t.tenantId, {
        kind: 'user_status',
        targets: { userIds: [t.hoa] },
        mutate: async () => ({ result: undefined, audit: [set as never] }),
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_UNAUDITED' });
    await expect(activate([set, { ...set, objectId: t.vy }])).rejects.toMatchObject({
      code: 'PERMISSION_CHANGE_UNAUDITED',
    });
    expect(await invalidated(t)).toEqual([]);
    await activate([set]);
    expect(await invalidated(t)).toEqual([t.hoa]);
    expect(await auditActions(t, t.hoa)).toEqual(['user.password_set']);
  });

  it('deletes cache entries only after COMMIT, in chunks', async () => {
    const t = await rbacTenant();
    await prime(t);
    // INVALIDATE_CHUNK more holders of R at b2: R has CHUNK + 2 holders, so two DEL commands.
    const extra = Array.from({ length: INVALIDATE_CHUNK }, () => uuidv7());
    await withTenant(t.tenantId, async (tx) => {
      await tx
        .insert(users)
        .values(
          extra.map((id) => ({ id, tenantId: t.tenantId, fullName: 'NV', email: `${id}@spa.vn` })),
        );
      await tx
        .insert(userBranchRoles)
        .values(
          extra.map((userId) => ({ tenantId: t.tenantId, userId, branchId: t.b2, roleId: t.r })),
        );
    });
    const cache = new PermissionCache(redis);
    const seen: { committed: boolean; size: number }[] = [];
    const real = cache.invalidate.bind(cache);
    vi.spyOn(cache, 'invalidate').mockImplementation(async (tenantId, ids) => {
      // A separate transaction: sees committed state only.
      seen.push({ committed: await hasCustomerView(t), size: ids.length });
      return real(tenantId, ids);
    });
    await changesWith(cache).apply(t.tenantId, {
      kind: 'role',
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await grantCustomerView(tx, t);
        return { result: undefined, audit: [roleAudit(t)] };
      },
    });
    // Two chunks, sent concurrently (order of arrival not fixed).
    expect(seen.sort((a, b) => a.size - b.size)).toEqual([
      { committed: true, size: 2 },
      { committed: true, size: INVALIDATE_CHUNK },
    ]);
    expect(await invalidated(t)).toEqual([t.lan, t.mai].sort());
  });

  it('a throwing mutation rolls back and invalidates nothing', async () => {
    const t = await rbacTenant();
    await prime(t);
    const cache = new PermissionCache(redis);
    const invalidate = vi.spyOn(cache, 'invalidate');
    const failure = new Error('business rule');
    await expect(
      changesWith(cache).apply(t.tenantId, {
        kind: 'role',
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
    // Valid for the kind (role.updated about R) but refused by the audit contract (actor).
    const bad = {
      ...roleAudit(t),
      actor: { kind: 'system' },
    } as unknown as PermissionChangeAudit<'role'>;
    await expect(
      changesWith(cache).apply(t.tenantId, {
        kind: 'role',
        targets: { roleIds: [t.r] },
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          return { result: undefined, audit: [roleAudit(t), bad] };
        },
      }),
    ).rejects.toMatchObject({ code: 'AUDIT_ENTRY_INVALID' });
    expect(invalidate).not.toHaveBeenCalled();
    expect(await hasCustomerView(t)).toBe(false);
    expect(await auditActions(t, t.r)).toEqual([]);
  });

  it.each([
    ['no entry', () => []],
    [
      'an action of another kind',
      (t: Fixture) => [{ action: 'user.disabled', actor: actor(t), objectId: t.lan }],
    ],
    [
      'an unrelated action',
      (t: Fixture) => [{ action: 'customer.phone_viewed', actor: actor(t), objectId: t.r }],
    ],
    ['a role outside the targets', (t: Fixture) => [roleAudit(t, t.s)]],
    [
      'one matching entry next to an unrelated one',
      (t: Fixture) => [
        roleAudit(t),
        { action: 'branch.archived', actor: actor(t), objectId: t.b1 },
      ],
    ],
  ])('refuses a role change audited with %s (rolled back)', async (_name, entries) => {
    const t = await rbacTenant();
    await prime(t);
    const cache = new PermissionCache(redis);
    const invalidate = vi.spyOn(cache, 'invalidate');
    await expect(
      changesWith(cache).apply(t.tenantId, {
        kind: 'role',
        targets: { roleIds: [t.r] },
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          return { result: undefined, audit: entries(t) as PermissionChangeAudit<'role'>[] };
        },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_UNAUDITED' });
    expect(await hasCustomerView(t)).toBe(false);
    expect(await auditActions(t, t.r)).toEqual([]);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('refuses bad targets before any database access, and a change that names none', async () => {
    const t = await rbacTenant();
    const cache = new PermissionCache(redis);
    const invalidate = vi.spyOn(cache, 'invalidate');
    const db = vi.fn();
    const noDb = new PermissionChanges(cache, writer, quiet, db as never);
    const mutate = vi.fn();
    await expect(
      noDb.apply(t.tenantId, { kind: 'role', targets: { roleIds: ['not-a-uuid'] }, mutate }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_TARGET_INVALID' });
    const many = Array.from({ length: PERMISSION_CHANGE_MAX_TARGETS + 1 }, () => uuidv7());
    await expect(
      noDb.apply(t.tenantId, { kind: 'user_status', targets: { userIds: many }, mutate }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_TOO_MANY_TARGETS' });
    expect(db).not.toHaveBeenCalled();
    // No target before or after the mutation: refused, rolled back.
    await expect(
      changesWith(cache).apply(t.tenantId, {
        kind: 'role',
        targets: {},
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          return { result: undefined, audit: [roleAudit(t)] };
        },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_NO_TARGET' });
    expect(await hasCustomerView(t)).toBe(false);
    expect(mutate).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('a failed deletion still returns, is logged without ids, and stale entries are never served', async () => {
    const t = await rbacTenant();
    await prime(t);
    const failingDel = {
      get: (key: string) => redis.get(key),
      set: (...args: unknown[]) => (redis.set as (...a: unknown[]) => unknown)(...args),
      del: () => Promise.reject(new Error('redis down')),
    } as unknown as PermissionCacheRedis;
    const logger = { warn: vi.fn() };
    const changes = new PermissionChanges(new PermissionCache(failingDel), writer, logger);
    const result = await changes.apply(t.tenantId, {
      kind: 'role',
      targets: { roleIds: [t.r] },
      mutate: async (tx) => {
        await grantCustomerView(tx, t);
        return { result: 'committed', audit: [roleAudit(t)] };
      },
    });
    expect(result).toBe('committed');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('permission cache degraded', {
      code: 'PERMISSION_CACHE_INVALIDATION_FAILED',
      count: 2,
    });
    expect(await invalidated(t)).toEqual([]); // the old entries are still in Redis
    const service = new PermissionsService(new PermissionCache(redis));
    for (const user of [t.lan, t.mai]) {
      const effective = await service.effectivePermissions(t.tenantId, user);
      expect(effective?.permissions['customer.view']).toBeDefined();
    }
  });

  it('locks the quota row, then the RBAC revision, before the mutation and until COMMIT', async () => {
    const t = await rbacTenant();
    await subscribe(t);
    const inMutate = gate();
    let quota: unknown;
    const running = changesWith().apply(t.tenantId, {
      kind: 'role',
      targets: { roleIds: [t.r] },
      lockQuota: true,
      mutate: async (tx, locked) => {
        quota = locked;
        await inMutate.wait();
        await grantCustomerView(tx, t);
        return { result: undefined, audit: [roleAudit(t)] };
      },
    });
    await inMutate.arrived;
    expect(await lockFree(t, 'subscriptions')).toBe(false);
    expect(await lockFree(t, 'rbac_revisions')).toBe(false);
    inMutate.open();
    await running;
    expect(quota).toEqual({ branchQuota: 3, userQuota: 20, usedBranches: 0, usedUsers: 0 });
    expect(await lockFree(t, 'subscriptions')).toBe(true); // released at COMMIT
    expect(await lockFree(t, 'rbac_revisions')).toBe(true);
  });

  it('without lockQuota leaves the quota row alone; with it and no subscription, quota is null', async () => {
    const t = await rbacTenant();
    await subscribe(t);
    const inMutate = gate();
    const seen: unknown[] = [];
    const running = changesWith().apply(t.tenantId, {
      kind: 'role',
      targets: { roleIds: [t.r] },
      mutate: async (tx, ...rest: unknown[]) => {
        seen.push(rest.length); // called with the transaction only
        await inMutate.wait();
        await grantCustomerView(tx, t);
        return { result: undefined, audit: [roleAudit(t)] };
      },
    });
    await inMutate.arrived;
    expect(await lockFree(t, 'subscriptions')).toBe(true);
    expect(await lockFree(t, 'rbac_revisions')).toBe(false);
    inMutate.open();
    await running;

    const bare = await rbacTenant();
    await changesWith().apply(bare.tenantId, {
      kind: 'role',
      targets: { roleIds: [bare.r] },
      lockQuota: true,
      mutate: async (_tx, locked) => {
        seen.push(locked);
        return { result: undefined, audit: [roleAudit(bare)] };
      },
    });
    expect(seen).toEqual([0, null]);
  });

  it('a mutate that expects a quota does not compile without lockQuota: true', () => {
    const t = { tenantId: uuidv7(), r: uuidv7() };
    const mutate = async (_tx: Tx, quota: { branchQuota: number } | null) => ({
      result: quota,
      audit: [] as PermissionChangeAudit<'role'>[],
    });
    const change = { kind: 'role' as const, targets: { roleIds: [t.r] }, mutate };
    // @ts-expect-error: a mutate taking a quota needs lockQuota: true
    const call = () => changesWith().apply(t.tenantId, change);
    // The same change with the flag compiles: the error above is the missing flag alone.
    const flagged = () => changesWith().apply(t.tenantId, { ...change, lockQuota: true });
    expect([call, flagged]).toHaveLength(2); // type checks only: never run
  });

  it('refuses a partially audited change: every target of the kind needs an entry', async () => {
    const t = await rbacTenant();
    await prime(t);
    const assigned = (userId: string) => ({
      action: 'user_role.assigned' as const,
      actor: actor(t),
      objectId: userId,
      after: { roleId: t.r, branchId: t.b2 },
    });
    const assignBoth = (audit: PermissionChangeAudit<'assignment'>[]) =>
      changesWith().apply(t.tenantId, {
        kind: 'assignment',
        targets: { userIds: [t.vy, t.hoa] },
        mutate: async (tx) => {
          await tx.insert(userBranchRoles).values([
            { tenantId: t.tenantId, userId: t.vy, branchId: t.b1, roleId: t.r },
            { tenantId: t.tenantId, userId: t.hoa, branchId: t.b1, roleId: t.r },
          ]);
          return { result: undefined, audit };
        },
      });
    await expect(assignBoth([assigned(t.vy)])).rejects.toMatchObject({
      code: 'PERMISSION_CHANGE_UNAUDITED',
    });
    expect(await auditActions(t, t.vy)).toEqual([]);
    expect(await invalidated(t)).toEqual([]);
    await assignBoth([assigned(t.vy), assigned(t.hoa)]);
    expect(await invalidated(t)).toEqual([t.hoa, t.vy].sort());
  });

  it('holds the merged targets to the cap (rolled back before the after-read)', async () => {
    const t = await rbacTenant();
    const many = Array.from({ length: PERMISSION_CHANGE_MAX_TARGETS }, () => uuidv7());
    await expect(
      changesWith().apply(t.tenantId, {
        kind: 'role',
        targets: { roleIds: [t.r], userIds: many },
        mutate: async (tx) => {
          await grantCustomerView(tx, t);
          // Within the cap alone; one id over it once merged (a repeated id is not counted twice).
          return {
            result: undefined,
            audit: [roleAudit(t)],
            targets: { userIds: [many[0]!, uuidv7()] },
          };
        },
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_CHANGE_TOO_MANY_TARGETS' });
    expect(await hasCustomerView(t)).toBe(false);
  });
});
