// Employee disable / enable and login unlock (S1-09c) as spa_app under RLS: session revocation,
// the final-owner rule under a real two-connection race, distinct ACTIVE owner counting, stable
// 409s, unlock without status change, four permission cases per operation, ROLE_ESCALATION and
// cache invalidation only after COMMIT.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  branches,
  plans,
  rolePermissions,
  roles,
  subscriptions,
  userBranchRoles,
  userCredentials,
  users,
  userSessions,
} from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { createSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { type StatusActor, UserStatusService } from '../../src/modules/auth/user-status.service.js';
import type { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionChanges } from '../../src/modules/rbac/permission-change.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import {
  closeDatabase,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { createBareTenant } from '../support/bare-tenant-fixture.js';

afterAll(closeDatabase);

const LIFETIMES = { idleSeconds: 3600, absoluteSeconds: 86_400 };
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const writer = new AuditWriter();
const invalidate = vi.fn(async () => true);
const cache = { invalidate } as unknown as PermissionCache;
const service = new UserStatusService(
  new PermissionChanges(cache, writer, { warn: () => undefined }),
  writer,
);
const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

const KEYS = [
  'invOwner',
  'disOwner',
  'branchOwner',
  'ownerA',
  'ownerB',
  'mgr',
  'sale',
  'plain',
  'far',
  'strong',
  'invited',
  'dup',
];
async function fixture() {
  const tenantId = await createBareTenant('Spa user status');
  const [b1, b2] = [uuidv7(), uuidv7()];
  const ids = Object.fromEntries(KEYS.map((k) => [k, uuidv7()])) as Record<string, string>;
  const sessions: Record<string, string[]> = {};
  await withTenant(tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, tenantId);
    await tx.insert(branches).values([
      { id: b1, tenantId, name: 'CS1' },
      { id: b2, tenantId, name: 'CS2' },
    ]);
    const strongRole = uuidv7();
    await tx.insert(roles).values({ id: strongRole, tenantId, name: 'Mạnh' });
    await tx
      .insert(rolePermissions)
      .values({ tenantId, roleId: strongRole, permissionKey: 'chat.view', scope: 'all' });
    for (const [k, id] of Object.entries(ids)) {
      await tx.insert(users).values({
        id,
        tenantId,
        fullName: k,
        // `dup` (disabled) shares sale's email: enabling it must conflict.
        email: k === 'dup' ? `${ids.sale}@spa.vn` : `${id}@spa.vn`,
        status:
          k === 'invited' || k === 'invOwner'
            ? 'invited'
            : k === 'dup' || k === 'disOwner'
              ? 'disabled'
              : 'active',
        ...(k === 'dup' || k === 'disOwner' ? { disabledAt: new Date() } : {}),
      });
    }
    await tx.insert(userBranchRoles).values([
      { tenantId, userId: ids.ownerA!, branchId: null, roleId: sys.owner },
      { tenantId, userId: ids.ownerB!, branchId: null, roleId: sys.owner },
      { tenantId, userId: ids.invOwner!, branchId: null, roleId: sys.owner },
      { tenantId, userId: ids.disOwner!, branchId: null, roleId: sys.owner },
      { tenantId, userId: ids.mgr!, branchId: b1, roleId: sys.manager },
      { tenantId, userId: ids.sale!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.dup!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.plain!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.invited!, branchId: b1, roleId: sys.sale },
      { tenantId, userId: ids.far!, branchId: b2, roleId: sys.sale },
      { tenantId, userId: ids.strong!, branchId: b1, roleId: strongRole },
    ]);
    for (const k of ['ownerA', 'sale', 'far', 'strong']) {
      sessions[k] = [
        (
          await createSession(
            tx,
            { userId: ids[k]!, refreshTokenDigest: generateRefreshToken().digest },
            LIFETIMES,
          )
        ).sessionId,
      ];
    }
    await tx.insert(userCredentials).values(
      ['sale', 'far', 'strong'].map((k) => ({
        tenantId,
        userId: ids[k]!,
        passwordHash: HASH,
        failedCount: 3,
        lockedUntil: new Date(Date.now() + 3_600_000),
        lockoutLevel: 2,
      })),
    );
  });
  const [trial] = await withPlatform((tx) =>
    tx.select({ id: plans.id }).from(plans).where(eq(plans.code, 'trial')),
  );
  await withPlatformTenant(tenantId, (tx) =>
    tx.insert(subscriptions).values({
      tenantId,
      planId: trial!.id,
      branchQuota: 3,
      userQuota: 20,
      usedUsers: 10,
    }),
  );
  const actor = (k: string): StatusActor => ({ tenantId, userId: ids[k]! });
  return { tenantId, ids, sessions, actor };
}

const userStatus = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const [r] = await tx.select({ s: users.status }).from(users).where(eq(users.id, id));
    return r?.s;
  });
const liveSessions = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const rows = await tx
      .select({ id: userSessions.id, at: userSessions.revokedAt, r: userSessions.revokeReason })
      .from(userSessions)
      .where(eq(userSessions.userId, id));
    return { live: rows.filter((r) => r.at === null).length, reasons: rows.map((r) => r.r) };
  });
const auditCount = (tenantId: string, action: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM audit_logs WHERE action = ${action}`,
    );
    return rows[0]!.n;
  });
const usage = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const [r] = await tx.select({ used: subscriptions.usedUsers }).from(subscriptions);
    return r?.used;
  });
const setQuota = (tenantId: string, userQuota: number, usedUsers: number) =>
  withPlatformTenant(tenantId, (tx) =>
    tx.update(subscriptions).set({ userQuota, updatedAt: new Date() }),
  ).then(() =>
    withTenant(tenantId, (tx) =>
      tx.execute(sql`UPDATE subscriptions SET used_users = ${usedUsers}`),
    ),
  );
const lockout = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const [r] = await tx
      .select({
        c: userCredentials.failedCount,
        l: userCredentials.lockedUntil,
        v: userCredentials.lockoutLevel,
      })
      .from(userCredentials)
      .where(eq(userCredentials.userId, id));
    return r;
  });

describe('disable / enable', () => {
  it('disables, revokes every session in the same transaction, audits, and invalidates the cache after commit', async () => {
    const f = await fixture();
    invalidate.mockClear();
    const out = await service.disable(f.actor('mgr'), f.ids.sale!);
    expect(out).toMatchObject({ status: 'disabled', revokedSessionIds: f.sessions.sale });
    expect(await userStatus(f.tenantId, f.ids.sale!)).toBe('disabled');
    expect(await liveSessions(f.tenantId, f.ids.sale!)).toEqual({
      live: 0,
      reasons: ['user_disabled'],
    });
    expect(await auditCount(f.tenantId, 'user.disabled')).toBe(1);
    expect(await auditCount(f.tenantId, 'auth.session_revoked')).toBe(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(await status(service.disable(f.actor('mgr'), f.ids.sale!))).toBe('409 STATUS_UNCHANGED');
    expect(await auditCount(f.tenantId, 'user.disabled')).toBe(1);
  });

  it('enables without restoring sessions; repeat and invited targets are stable 409', async () => {
    const f = await fixture();
    await service.disable(f.actor('mgr'), f.ids.sale!);
    expect(await service.enable(f.actor('mgr'), f.ids.sale!)).toMatchObject({ status: 'active' });
    expect(await userStatus(f.tenantId, f.ids.sale!)).toBe('active');
    expect((await liveSessions(f.tenantId, f.ids.sale!)).live).toBe(0);
    expect(await auditCount(f.tenantId, 'user.enabled')).toBe(1);
    expect(await status(service.enable(f.actor('mgr'), f.ids.sale!))).toBe('409 STATUS_UNCHANGED');
    expect(await status(service.enable(f.actor('mgr'), f.ids.invited!))).toBe(
      '409 USER_NOT_ACTIVATED',
    );
    expect(await status(service.disable(f.actor('mgr'), f.ids.invited!))).toBe(
      '409 USER_NOT_ACTIVATED',
    );
    expect(await userStatus(f.tenantId, f.ids.invited!)).toBe('invited');
    expect(await auditCount(f.tenantId, 'user.enabled')).toBe(1);
  });

  it('enable colliding with an active identifier is a stable 409 without SQL', async () => {
    const f = await fixture();
    const err = await service.enable(f.actor('mgr'), f.ids.dup!).catch((e: unknown) => e);
    expect(await status(Promise.reject(err))).toBe('409 IDENTIFIER_IN_USE');
    expect(await userStatus(f.tenantId, f.ids.dup!)).toBe('disabled');
  });

  it('a malformed target id is 404', async () => {
    const f = await fixture();
    expect(await status(service.disable(f.actor('mgr'), 'nope'))).toBe('404 NOT_FOUND');
  });
});

describe('quota', () => {
  it('disable decrements used_users, enable increments it', async () => {
    const f = await fixture();
    await service.disable(f.actor('mgr'), f.ids.sale!);
    expect(await usage(f.tenantId)).toBe(9);
    await service.enable(f.actor('mgr'), f.ids.sale!);
    expect(await usage(f.tenantId)).toBe(10);
  });

  it('enable with no room is 409 USER_QUOTA_EXCEEDED and changes nothing', async () => {
    const f = await fixture();
    await service.disable(f.actor('mgr'), f.ids.sale!);
    await setQuota(f.tenantId, 9, 9);
    expect(await status(service.enable(f.actor('mgr'), f.ids.sale!))).toBe(
      '409 USER_QUOTA_EXCEEDED',
    );
    expect(await userStatus(f.tenantId, f.ids.sale!)).toBe('disabled');
    expect(await usage(f.tenantId)).toBe(9);
    expect(await auditCount(f.tenantId, 'user.enabled')).toBe(0);
  });

  it('concurrent enables never exceed the quota', async () => {
    const f = await fixture();
    await service.disable(f.actor('mgr'), f.ids.sale!);
    await service.disable(f.actor('mgr'), f.ids.plain!);
    await setQuota(f.tenantId, 9, 8); // room for exactly one
    const results = await Promise.all([
      status(service.enable(f.actor('mgr'), f.ids.sale!)),
      status(service.enable(f.actor('mgr'), f.ids.plain!)),
    ]);
    expect(results.filter((r) => r === 200)).toHaveLength(1);
    expect(results.filter((r) => r === '409 USER_QUOTA_EXCEEDED')).toHaveLength(1);
    expect(await usage(f.tenantId)).toBe(9);
  });
});

describe('final owner', () => {
  it('invited and disabled owners are not active owners (a branch-level owner is impossible: trigger)', async () => {
    const f = await fixture(); // fixture already holds both next to ownerA and ownerB
    await service.disable(f.actor('ownerA'), f.ids.ownerB!);
    expect(await status(service.disable(f.actor('ownerA'), f.ids.ownerA!))).toBe('409 LAST_OWNER');
    expect(await userStatus(f.tenantId, f.ids.ownerA!)).toBe('active');
  });

  it('counts distinct ACTIVE owners: the last one cannot be disabled, rollback keeps everything', async () => {
    const f = await fixture();
    invalidate.mockClear();
    await service.disable(f.actor('ownerA'), f.ids.ownerB!);
    expect(await status(service.disable(f.actor('ownerA'), f.ids.ownerA!))).toBe('409 LAST_OWNER');
    expect(await userStatus(f.tenantId, f.ids.ownerA!)).toBe('active');
    expect((await liveSessions(f.tenantId, f.ids.ownerA!)).live).toBe(1);
    expect(await auditCount(f.tenantId, 'user.disabled')).toBe(1);
    expect(invalidate).toHaveBeenCalledTimes(1); // only the committed change
  });

  it('two owners disabling themselves concurrently: exactly one succeeds, the loser is LAST_OWNER', async () => {
    const f = await fixture();
    const results = await Promise.all([
      status(service.disable(f.actor('ownerA'), f.ids.ownerA!)),
      status(service.disable(f.actor('ownerB'), f.ids.ownerB!)),
    ]);
    expect(results.filter((r) => r === 200)).toHaveLength(1);
    expect(results.filter((r) => r === '409 LAST_OWNER')).toHaveLength(1);
    const states = [
      await userStatus(f.tenantId, f.ids.ownerA!),
      await userStatus(f.tenantId, f.ids.ownerB!),
    ];
    expect(states.sort()).toEqual(['active', 'disabled']);
  });

  it('two owners disabling each other concurrently: exactly one succeeds, an owner stays active', async () => {
    const f = await fixture();
    const results = await Promise.all([
      status(service.disable(f.actor('ownerA'), f.ids.ownerB!)),
      status(service.disable(f.actor('ownerB'), f.ids.ownerA!)),
    ]);
    expect(results.filter((r) => r === 200)).toHaveLength(1);
    // The loser is re-checked after the revision lock: already disabled, so refused (403) or LAST_OWNER.
    expect(results.find((r) => r !== 200)).toMatch(/^(403 PERMISSION_DENIED|409 LAST_OWNER)$/);
    const states = [
      await userStatus(f.tenantId, f.ids.ownerA!),
      await userStatus(f.tenantId, f.ids.ownerB!),
    ];
    expect(states.sort()).toEqual(['active', 'disabled']);
  });
});

describe.each([
  ['disable', (a: StatusActor, id: string) => service.disable(a, id)],
  ['enable', (a: StatusActor, id: string) => service.enable(a, id)],
  ['unlock', (a: StatusActor, id: string) => service.unlock(a, id)],
] as const)('%s permissions', (name, run) => {
  const target = (f: Awaited<ReturnType<typeof fixture>>) =>
    name === 'enable' ? f.ids.dup! : f.ids.sale!;
  it('case 1: a manager in scope succeeds', async () => {
    const f = await fixture();
    if (name === 'enable') {
      await withTenant(f.tenantId, (tx) =>
        tx.update(users).set({ email: 'free@spa.vn' }).where(eq(users.id, f.ids.sale!)),
      );
      await withTenant(f.tenantId, (tx) =>
        tx.update(users).set({ email: 'free2@spa.vn' }).where(eq(users.id, f.ids.dup!)),
      );
    }
    expect(await status(run(f.actor('mgr'), target(f)))).toBe(200);
  });
  it('case 2: without user.manage it is 403 PERMISSION_DENIED', async () => {
    const f = await fixture();
    expect(await status(run(f.actor('plain'), target(f)))).toBe('403 PERMISSION_DENIED');
    expect(await userStatus(f.tenantId, f.ids.sale!)).toBe('active');
  });
  it('case 3: a target outside the scope is 404', async () => {
    const f = await fixture();
    expect(await status(run(f.actor('mgr'), f.ids.far!))).toBe('404 NOT_FOUND');
  });
  it('case 4: a user of another tenant is 404', async () => {
    const [a, b] = [await fixture(), await fixture()];
    expect(await status(run(a.actor('mgr'), b.ids.sale!))).toBe('404 NOT_FOUND');
    expect(await userStatus(b.tenantId, b.ids.sale!)).toBe('active');
  });
  it('a covered but stronger target is 403 ROLE_ESCALATION', async () => {
    const f = await fixture();
    expect(await status(run(f.actor('mgr'), f.ids.strong!))).toBe('403 ROLE_ESCALATION');
    expect(await userStatus(f.tenantId, f.ids.strong!)).toBe('active');
  });
});

describe('unlock', () => {
  it('resets the counters, audits the previous level, and changes neither status nor sessions', async () => {
    const f = await fixture();
    expect(await service.unlock(f.actor('mgr'), f.ids.sale!)).toMatchObject({ changed: true });
    expect(await lockout(f.tenantId, f.ids.sale!)).toEqual({ c: 0, l: null, v: 0 });
    expect(await userStatus(f.tenantId, f.ids.sale!)).toBe('active');
    expect((await liveSessions(f.tenantId, f.ids.sale!)).live).toBe(1);
    const rows = await withTenant(f.tenantId, (tx) =>
      tx.execute<{ level: string }>(
        sql`SELECT after ->> 'lockoutLevel' AS level FROM audit_logs WHERE action = 'auth.lockout_cleared'`,
      ),
    );
    expect(rows.rows).toEqual([{ level: '2' }]);
    expect(await service.unlock(f.actor('mgr'), f.ids.sale!)).toMatchObject({ changed: false });
    expect(await auditCount(f.tenantId, 'auth.lockout_cleared')).toBe(1);
  });

  it('does not activate a disabled user', async () => {
    const f = await fixture();
    await service.disable(f.actor('mgr'), f.ids.sale!);
    await service.unlock(f.actor('mgr'), f.ids.sale!);
    expect(await userStatus(f.tenantId, f.ids.sale!)).toBe('disabled');
    expect((await liveSessions(f.tenantId, f.ids.sale!)).live).toBe(0);
  });
});
