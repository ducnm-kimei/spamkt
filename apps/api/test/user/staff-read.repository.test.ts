// Scoped staff reads (S1-13b) against the real schema as spa_app under RLS: the four authorization
// cases, partial visibility, hidden-membership boolean, filter/total consistency, cursor stability
// and hidden role filters.
import { scopeOf, type StaffListQuery } from '@spamkt/shared';
import { eq, notInArray } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { branches, userBranchRoles, users } from '../../src/db/schema/index.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { findStaff, listStaff } from '../../src/modules/user/staff-read.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

afterAll(closeDatabase);

async function fixture() {
  const tenantId = await createProvisionedTenantId('Spa staff read');
  const [b1, b2, b3] = [uuidv7(), uuidv7(), uuidv7()].sort() as [string, string, string];
  const ids = Object.fromEntries(
    ['mgr', 'a', 'both', 'bOnly', 'chain', 'none', 'owner', 'arch', 'noPerm'].map((k) => [
      k,
      uuidv7(),
    ]),
  ) as Record<string, string>;
  const sys = await withTenant(tenantId, async (tx) => {
    const s = await seedSystemRoles(tx, tenantId); // idempotent: returns the provisioned system roles
    await tx
      .insert(branches)
      .values([b1, b2, b3].map((id, i) => ({ id, tenantId, name: `CS${i + 1}` })));
    await tx.insert(users).values(
      Object.entries(ids).map(([k, id]) => ({
        id,
        tenantId,
        fullName: k === 'a' ? 'Nguyen 100%_x' : `Nhan vien ${k}`,
        email: `${k.toLowerCase()}@spa.vn`,
        status: 'active' as const,
        createdAt: new Date('2026-01-01T00:00:00Z'), // all tied: ordering falls to the id
        phoneE164: k === 'a' ? '+84900000001' : null,
      })),
    );
    const assign = [
      ['mgr', b1, s.manager],
      ['a', b1, s.sale],
      ['both', b1, s.sale],
      ['both', b2, s.manager],
      ['bOnly', b2, s.sale],
      ['chain', null, s.sale],
      ['owner', null, s.owner],
      ['arch', b3, s.sale],
      ['arch', b1, s.technician],
      ['noPerm', b1, s.sale],
    ] as const;
    await tx
      .insert(userBranchRoles)
      .values(
        assign.map(([k, branchId, roleId]) => ({ tenantId, userId: ids[k]!, branchId, roleId })),
      );
    await tx
      .update(branches)
      .set({ status: 'archived', archivedAt: new Date() })
      .where(eq(branches.id, b3));
    // The provisioned tenant already holds its invited owner (provision_tenant): not part of `ids`.
    const [provisioned] = await tx
      .select({ id: users.id })
      .from(users)
      .where(notInArray(users.id, Object.values(ids)));
    return { roles: s, provisionedOwnerId: provisioned!.id };
  });
  return { tenantId, b1, b2, ids, sys: sys.roles, provisionedOwnerId: sys.provisionedOwnerId };
}

const query = (q: Partial<StaffListQuery> = {}): StaffListQuery => ({ limit: 50, ...q });
const read = <T>(
  tenantId: string,
  actorId: string,
  fn: (
    tx: Parameters<Parameters<typeof withTenant>[1]>[0],
    access: { userId: string; scope: ReturnType<typeof scopeOf> },
  ) => Promise<T>,
) =>
  withTenant(tenantId, async (tx) => {
    const loaded = await loadEffectivePermissions(tx, actorId);
    return fn(tx, { userId: actorId, scope: scopeOf(loaded!.effective, 'user.manage') });
  });
const list = (f: Awaited<ReturnType<typeof fixture>>, actor: string, q?: Partial<StaffListQuery>) =>
  read(f.tenantId, actor, (tx, access) => listStaff(tx, access, query(q)));
const idsOf = (page: { items: { id: string }[] }) => page.items.map((i) => i.id).sort();

describe('listStaff / findStaff', () => {
  it('all scope sees everyone, including chain-wide and unassigned', async () => {
    const f = await fixture();
    const page = await list(f, f.ids.owner!);
    expect(page.total).toBe(10); // the nine fixture users + the provisioned invited owner
    expect(idsOf(page)).toEqual([...Object.values(f.ids), f.provisionedOwnerId].sort());
    expect(page.items.find((i) => i.id === f.ids.both)!.hasHiddenMemberships).toBe(false);
    expect(page.items.find((i) => i.id === f.ids.none)!.memberships).toEqual([]);
  });

  it('branch scope sees users with a covered active assignment, once each, with partial visibility', async () => {
    const f = await fixture();
    const page = await list(f, f.ids.mgr!);
    expect(idsOf(page)).toEqual([f.ids.mgr, f.ids.a, f.ids.both, f.ids.arch, f.ids.noPerm].sort());
    expect(page.total).toBe(5);
    const both = page.items.find((i) => i.id === f.ids.both)!;
    expect(both.memberships).toEqual([
      { branch: { id: f.b1, name: 'CS1' }, role: expect.objectContaining({ systemKey: 'sale' }) },
    ]);
    expect(both.hasHiddenMemberships).toBe(true);
    // The archived-branch assignment is hidden; the covered active one keeps the user visible.
    const arch = page.items.find((i) => i.id === f.ids.arch)!;
    expect(arch.memberships).toHaveLength(1);
    expect(arch.hasHiddenMemberships).toBe(true);
    expect(JSON.stringify(page)).not.toContain(f.b2);
  });

  it('a reader without the permission, or with a scope the resource cannot express, sees nothing', async () => {
    const f = await fixture();
    const none = await list(f, f.ids.noPerm!);
    expect(none).toEqual({ items: [], nextCursor: null, total: 0 });
    const own = await read(f.tenantId, f.ids.mgr!, (tx) =>
      listStaff(
        tx,
        { userId: f.ids.mgr!, scope: { all: false, branchIds: [], assigned: true, own: true } },
        query(),
      ),
    );
    expect(own.total).toBe(0);
    expect(own.items).toEqual([]);
  });

  it('detail follows the same visibility; hidden, missing and foreign ids are undefined', async () => {
    const f = await fixture();
    const other = await fixture();
    const get = (id: string, actor = f.ids.mgr!) =>
      read(f.tenantId, actor, (tx, access) => findStaff(tx, access, id));
    expect((await get(f.ids.both!))!.hasHiddenMemberships).toBe(true);
    expect(await get(f.ids.bOnly!)).toBeUndefined();
    expect(await get(f.ids.chain!)).toBeUndefined();
    expect(await get(f.ids.none!)).toBeUndefined();
    expect(await get(other.ids.owner!)).toBeUndefined();
    expect(await get('not-a-uuid')).toBeUndefined();
    expect((await get(f.ids.none!, f.ids.owner!))!.memberships).toEqual([]);
    expect((await get(f.ids.a!))!.phone).toBe('+84900000001');
    expect(JSON.stringify(await get(f.ids.a!))).not.toMatch(/password|token|session/i);
  });

  it('branchFilter only narrows list rows; detail and memberships follow the scope alone', async () => {
    const f = await fixture();
    const withFilter = (actor: string, filter: string[]) =>
      read(f.tenantId, actor, async (tx, a) => ({
        list: await listStaff(tx, { ...a, branchFilter: filter }, query()),
        get: Object.fromEntries(
          await Promise.all(
            Object.values(f.ids).map(
              async (id) => [id, await findStaff(tx, { ...a, branchFilter: filter }, id)] as const,
            ),
          ),
        ),
      }));
    const r = await withFilter(f.ids.owner!, [f.b1]);
    expect(r.list.total).toBe(r.list.items.length);
    expect(idsOf(r.list)).toEqual(
      [f.ids.mgr, f.ids.a, f.ids.both, f.ids.arch, f.ids.noPerm].sort(),
    );
    const bOnly = r.get[f.ids.bOnly!];
    expect(bOnly!.memberships).toHaveLength(1);
    expect(bOnly!.hasHiddenMemberships).toBe(false);
    const chain = r.get[f.ids.chain!];
    expect(chain!.memberships).toEqual([
      { branch: null, role: expect.objectContaining({ systemKey: 'sale' }) },
    ]);
    const both = r.get[f.ids.both!];
    expect(both!.memberships).toHaveLength(2);
    expect(both!.hasHiddenMemberships).toBe(false);
    expect((await list(f, f.ids.owner!)).total).toBe(10);
    // A branch-scope reader still cannot see out-of-scope memberships, selector or not.
    const m = await withFilter(f.ids.mgr!, [f.b1]);
    expect(m.list.total).toBe(m.list.items.length);
    expect(m.get[f.ids.both!]!.hasHiddenMemberships).toBe(true);
    expect(m.get[f.ids.both!]!.memberships).toHaveLength(1);
    expect(m.get[f.ids.bOnly!]).toBeUndefined();
    const wide = await withFilter(f.ids.mgr!, [f.b1, f.b2]);
    expect(wide.get[f.ids.bOnly!]).toBeUndefined();
    expect(wide.list.total).toBe(5);
  });

  it('an unknown system_key maps to null instead of failing the page', async () => {
    const id = uuidv7();
    const answers = [
      [{ n: 1 }],
      [
        {
          id,
          fullName: 'X',
          phone: null,
          email: null,
          status: 'active',
          lastLoginAt: null,
          createdAt: new Date(),
        },
      ],
      [
        {
          userId: id,
          visible: true,
          branchId: null,
          branchName: null,
          roleId: uuidv7(),
          roleName: 'R',
          systemKey: 'future_key',
        },
      ],
    ];
    const tx = { execute: async () => ({ rows: answers.shift() }) } as never;
    const page = await listStaff(
      tx,
      { userId: uuidv7(), scope: { all: true, branchIds: [], assigned: false, own: false } },
      query(),
    );
    expect(page.items[0]!.memberships[0]!.role.systemKey).toBeNull();
  });

  it('q finds a user by phone in any typed form', async () => {
    const f = await fixture();
    for (const q of ['0900000001', '090 000 0001', '+84900000001']) {
      expect(idsOf(await list(f, f.ids.owner!, { q }))).toEqual([f.ids.a]);
    }
  });

  it('isolates tenants: the same reader id elsewhere lists only its own tenant', async () => {
    const f = await fixture();
    const g = await fixture();
    const page = await list(g, g.ids.owner!);
    expect(idsOf(page).some((id) => Object.values(f.ids).includes(id))).toBe(false);
  });

  it('filters and total agree with the rows', async () => {
    const f = await fixture();
    const byStatus = await list(f, f.ids.owner!, { status: 'invited' });
    expect(idsOf(byStatus)).toEqual([f.provisionedOwnerId]); // only the provisioned owner is invited
    expect(byStatus.total).toBe(1);
    const q = await list(f, f.ids.owner!, { q: '100%_' });
    expect(idsOf(q)).toEqual([f.ids.a]);
    expect(q.total).toBe(1);
    expect((await list(f, f.ids.owner!, { q: '_%' })).total).toBe(0); // LIKE metacharacters are literal
    const bySale = await list(f, f.ids.mgr!, { roleId: f.sys.sale, branchId: f.b1 });
    // `arch` holds sale only at the archived branch: not a visible match.
    expect(idsOf(bySale)).toEqual([f.ids.a, f.ids.both, f.ids.noPerm].sort());
    expect(bySale.total).toBe(bySale.items.length);
  });

  it('role and branch filters cannot reveal hidden assignments', async () => {
    const f = await fixture();
    // `both` holds manager at B2 (hidden) and sale at B1: manager is NOT a match for mgr's reader
    // except mgr itself; B2 as a filter matches nothing.
    const mgrRole = await list(f, f.ids.mgr!, { roleId: f.sys.manager });
    expect(idsOf(mgrRole)).toEqual([f.ids.mgr]);
    const b2 = await list(f, f.ids.mgr!, { branchId: f.b2 });
    expect(b2).toEqual({ items: [], nextCursor: null, total: 0 });
    // Same assignment: sale at B2 does not match (sale, B1) via two different assignments.
    const mixed = await list(f, f.ids.mgr!, { roleId: f.sys.manager, branchId: f.b1 });
    expect(idsOf(mixed)).toEqual([f.ids.mgr]);
  });

  it('cursor pages are stable, disjoint and complete, with created_at ties', async () => {
    const f = await fixture();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await list(f, f.ids.owner!, { limit: 4, ...(cursor ? { cursor } : {}) });
      expect(page.total).toBe(10);
      seen.push(...page.items.map((x) => x.id));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([...Object.values(f.ids), f.provisionedOwnerId].sort().reverse());
    const bad = await list(f, f.ids.owner!, { cursor: 'x'.repeat(10) });
    expect(bad.items).toEqual([]);
    expect(bad.total).toBe(10);
  });
});
