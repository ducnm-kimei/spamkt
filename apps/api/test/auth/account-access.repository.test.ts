// Complete-account authorization (S1-09a): the four permission cases, partially visible
// multi-branch targets, chain-wide / unassigned targets, archived assignments, owner protection for
// a disabled owner and role escalation, against the real schema as spa_app under RLS.
import { type EffectivePermissions, scopeOf } from '@spamkt/shared';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { authorizeAccountAccess } from '../../src/modules/auth/account-access.repository.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

type Status = 'active' | 'disabled';
const user = (tx: Tx, tenantId: string, id: string, status: Status = 'active') =>
  tx.insert(users).values({
    id,
    tenantId,
    fullName: 'Nhân viên',
    email: `${id}@spa.vn`,
    status,
    disabledAt: status === 'disabled' ? new Date() : null,
  });

async function fixture() {
  const tenantId = await createTestTenant('Spa account access');
  const [b1, b2, b3] = [uuidv7(), uuidv7(), uuidv7()].sort() as [string, string, string];
  const ids = Object.fromEntries(
    [
      'mgr',
      'sale',
      'both',
      'chain',
      'none',
      'owner',
      'dOwner',
      'archived',
      'strong',
      'noPerm',
      'admin',
    ].map((k) => [k, uuidv7()]),
  ) as Record<string, string>;
  const strongRole = uuidv7();
  const adminRole = uuidv7();
  await withTenant(tenantId, async (tx) => {
    const sys = await seedSystemRoles(tx, tenantId);
    await tx
      .insert(branches)
      .values([b1, b2, b3].map((id, i) => ({ id, tenantId, name: `CS${i + 1}` })));
    await tx.insert(roles).values([
      { id: strongRole, tenantId, name: 'Mạnh' },
      { id: adminRole, tenantId, name: 'Quản trị' },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId, roleId: strongRole, permissionKey: 'chat.view', scope: 'all' },
      { tenantId, roleId: adminRole, permissionKey: 'user.manage', scope: 'all' },
    ]);
    const assign = [
      ['mgr', b1, sys.manager],
      ['sale', b1, sys.sale],
      ['noPerm', b1, sys.sale],
      ['both', b1, sys.sale],
      ['both', b2, sys.sale],
      ['chain', null, sys.sale],
      ['owner', null, sys.owner],
      ['dOwner', null, sys.owner],
      ['admin', null, adminRole],
      ['archived', b1, sys.sale],
      ['archived', b3, sys.sale],
      ['strong', b1, strongRole],
    ] as const;
    for (const [k, id] of Object.entries(ids)) {
      await user(tx, tenantId, id, k === 'dOwner' ? 'disabled' : 'active');
    }
    await tx
      .insert(userBranchRoles)
      .values(
        assign.map(([k, branchId, roleId]) => ({ tenantId, userId: ids[k]!, branchId, roleId })),
      );
    await tx
      .update(branches)
      .set({ status: 'archived', archivedAt: new Date() })
      .where(eq(branches.id, b3));
  });
  return { tenantId, b1, b2, ids };
}

const check = (tenantId: string, actorId: string, targetId: string) =>
  withTenant(tenantId, async (tx) => {
    const loaded = await loadEffectivePermissions(tx, actorId);
    const actor: EffectivePermissions = loaded!.effective;
    return authorizeAccountAccess(
      tx,
      { userId: actorId, scope: scopeOf(actor, 'user.manage') },
      actor,
      targetId,
    );
  });
const status = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

describe('authorizeAccountAccess', () => {
  it('case 1: a target completely inside the scope is allowed', async () => {
    const f = await fixture();
    await expect(check(f.tenantId, f.ids.mgr!, f.ids.sale!)).resolves.toMatchObject({
      userId: f.ids.sale,
      isOwner: false,
    });
  });

  it('returns the stored, canonical user id whatever the caller spelling', async () => {
    const f = await fixture();
    const target = await check(f.tenantId, f.ids.mgr!, f.ids.sale!.toUpperCase());
    expect(target.userId).toBe(f.ids.sale);
  });

  it('case 2: lacking the functional permission is 403 PERMISSION_DENIED', async () => {
    const f = await fixture();
    expect(await status(check(f.tenantId, f.ids.noPerm!, f.ids.sale!))).toBe(
      '403 PERMISSION_DENIED',
    );
  });

  it('case 3: a target outside the scope, or only partly inside it, is 404', async () => {
    const f = await fixture();
    expect(await status(check(f.tenantId, f.ids.mgr!, f.ids.both!))).toBe('404 NOT_FOUND');
    expect(await status(check(f.tenantId, f.ids.mgr!, f.ids.chain!))).toBe('404 NOT_FOUND');
    expect(await status(check(f.tenantId, f.ids.mgr!, f.ids.none!))).toBe('404 NOT_FOUND');
    expect(await status(check(f.tenantId, f.ids.mgr!, uuidv7()))).toBe('404 NOT_FOUND');
    expect(await status(check(f.tenantId, f.ids.mgr!, 'not-a-uuid'))).toBe('404 NOT_FOUND');
  });

  it('case 4: a user of another tenant reads as missing', async () => {
    const f = await fixture();
    const other = await fixture();
    expect(await status(check(f.tenantId, f.ids.owner!, other.ids.sale!))).toBe('404 NOT_FOUND');
  });

  it('tenant-wide management covers multi-branch, chain-wide and unassigned targets', async () => {
    const f = await fixture();
    for (const key of ['both', 'chain', 'none', 'sale']) {
      expect(await status(check(f.tenantId, f.ids.owner!, f.ids[key]!))).toBe(200);
    }
  });

  it('an archived assignment does not widen access, and needs tenant-wide management', async () => {
    const f = await fixture();
    expect(await status(check(f.tenantId, f.ids.mgr!, f.ids.archived!))).toBe('404 NOT_FOUND');
    expect(await status(check(f.tenantId, f.ids.owner!, f.ids.archived!))).toBe(200);
  });

  it('a disabled owner is still an owner: only an owner acts on it', async () => {
    const f = await fixture();
    // Tenant-wide user.manage without the owner role: covered, but still not an owner.
    expect(await status(check(f.tenantId, f.ids.admin!, f.ids.dOwner!))).toBe(
      '403 ROLE_ESCALATION',
    );
    expect(await status(check(f.tenantId, f.ids.mgr!, f.ids.dOwner!))).toBe('404 NOT_FOUND');
    await expect(check(f.tenantId, f.ids.owner!, f.ids.dOwner!)).resolves.toMatchObject({
      isOwner: true,
      status: 'disabled',
    });
  });

  it('a fully covered target with stronger permissions is 403 ROLE_ESCALATION', async () => {
    const f = await fixture();
    expect(await status(check(f.tenantId, f.ids.mgr!, f.ids.strong!))).toBe('403 ROLE_ESCALATION');
  });
});
