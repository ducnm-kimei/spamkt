import { scopeOf } from '@spamkt/shared';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  customerAssignees,
  customerExports,
  customerTagDefs,
  customerTags,
  customers,
  rolePermissions,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import {
  countCustomerExportRows,
  listCustomerExportRows,
  loadCustomerExport,
  resolveCustomerExportBranches,
} from '../../src/modules/customer/customer-export.repository.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createCustomerExportFixture, exportMembersAt } from './customer-export.fixture.js';

type CustomerFixtureInsert = Omit<typeof customers.$inferInsert, 'createdAt'> & {
  createdAt: Date | SQL;
};

afterAll(closeDatabase);

describe('loadCustomerExport authorization', () => {
  it('loads the creator export when both current permissions cover every snapshot branch', async () => {
    const fixture = await createCustomerExportFixture();

    const { row, resolvedBranches } = await withTenant(fixture.tenantId, async (tx) => {
      const row = await loadCustomerExport(tx, fixture.exportId, fixture.creatorId);
      const loaded = await loadEffectivePermissions(tx, fixture.creatorId);
      return {
        row,
        resolvedBranches: await resolveCustomerExportBranches(tx, row.branchIds, {
          userId: fixture.creatorId,
          view: scopeOf(loaded!.effective, 'customer.view')!,
          export: scopeOf(loaded!.effective, 'customer.export')!,
        }),
      };
    });

    expect(row).toMatchObject({
      id: fixture.exportId,
      tenantId: fixture.tenantId,
      createdBy: fixture.creatorId,
      branchIds: [fixture.branchIds[0]],
    });
    expect(resolvedBranches).toEqual([{ id: fixture.branchIds[0], name: 'Export branch 1' }]);
  });

  it('returns 403 when the creator no longer has customer.export', async () => {
    const fixture = await createCustomerExportFixture({ permissions: ['customer.view'] });

    await expect(
      withTenant(fixture.tenantId, (tx) =>
        loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'PERMISSION_DENIED' });
  });

  it('returns 403 when the creator no longer has customer.view', async () => {
    const fixture = await createCustomerExportFixture({ permissions: ['customer.export'] });

    await expect(
      withTenant(fixture.tenantId, (tx) =>
        loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'PERMISSION_DENIED' });
  });

  it('returns 403 when the export creator is no longer active', async () => {
    const fixture = await createCustomerExportFixture();
    await withTenant(fixture.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      await tx
        .update(users)
        .set({ status: 'disabled', disabledAt: sql`now()` })
        .where(eq(users.id, fixture.creatorId));
    });

    await expect(
      withTenant(fixture.tenantId, (tx) =>
        loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'PERMISSION_DENIED' });
  });

  it('returns 404 when either permission does not cover every stored branch', async () => {
    const fixture = await createCustomerExportFixture({
      branchCount: 2,
      assignedBranchIndexes: [0],
      exportBranchIndexes: [0, 1],
    });

    await expect(
      withTenant(fixture.tenantId, (tx) =>
        loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
      ),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it.each([
    { view: 'all', export: 'branch', missing: 'customer.export' },
    { view: 'branch', export: 'all', missing: 'customer.view' },
  ] as const)(
    'returns 404 when $missing does not cover every stored branch',
    async ({ view, export: exportScope }) => {
      const fixture = await createCustomerExportFixture({
        branchCount: 2,
        assignedBranchIndexes: [0],
        exportBranchIndexes: [0, 1],
        permissionScopes: { 'customer.view': view, 'customer.export': exportScope },
      });

      await expect(
        withTenant(fixture.tenantId, (tx) =>
          loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
        ),
      ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    },
  );

  it('does not treat assigned-only customer.view as whole-branch coverage', async () => {
    const fixture = await createCustomerExportFixture({
      permissionScopes: { 'customer.view': 'assigned' },
    });

    await expect(
      withTenant(fixture.tenantId, (tx) =>
        loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
      ),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('reads current grants again after customer.export is revoked', async () => {
    const fixture = await createCustomerExportFixture();
    await expect(
      withTenant(fixture.tenantId, (tx) =>
        loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
      ),
    ).resolves.toMatchObject({ id: fixture.exportId });
    await withTenant(fixture.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      await tx
        .delete(rolePermissions)
        .where(
          and(
            eq(rolePermissions.tenantId, fixture.tenantId),
            eq(rolePermissions.permissionKey, 'customer.export'),
          ),
        );
    });

    await expect(
      withTenant(fixture.tenantId, (tx) =>
        loadCustomerExport(tx, fixture.exportId, fixture.creatorId),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'PERMISSION_DENIED' });
  });

  it('returns 404 for an export owned by another tenant', async () => {
    const owner = await createCustomerExportFixture();
    const other = await createCustomerExportFixture();

    await expect(
      withTenant(other.tenantId, (tx) => loadCustomerExport(tx, owner.exportId, other.creatorId)),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await expect(
      withTenant(other.tenantId, (tx) => loadCustomerExport(tx, owner.exportId, owner.creatorId)),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('returns 404 when another user in the same tenant requests the creator export', async () => {
    const fixture = await createCustomerExportFixture();
    const otherUserId = uuidv7();
    await withTenant(fixture.tenantId, async (tx) => {
      await lockRbacRevision(tx);
      await tx.insert(users).values({
        id: otherUserId,
        tenantId: fixture.tenantId,
        fullName: 'Other staff member',
        email: `${otherUserId}@spa.vn`,
        status: 'active',
      });
      const [assignment] = await tx
        .select({ roleId: userBranchRoles.roleId, branchId: userBranchRoles.branchId })
        .from(userBranchRoles)
        .where(eq(userBranchRoles.userId, fixture.creatorId));
      await tx.insert(userBranchRoles).values({
        tenantId: fixture.tenantId,
        userId: otherUserId,
        roleId: assignment!.roleId,
        branchId: assignment!.branchId,
      });
      const loaded = await loadEffectivePermissions(tx, otherUserId);
      expect(scopeOf(loaded!.effective, 'customer.view')?.branchIds).toEqual(fixture.branchIds);
      expect(scopeOf(loaded!.effective, 'customer.export')?.branchIds).toEqual(fixture.branchIds);
    });

    await expect(
      withTenant(fixture.tenantId, (tx) => loadCustomerExport(tx, fixture.exportId, otherUserId)),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it.each([
    { view: 'branch', export: 'all', indexes: [0, 1] },
    { view: 'all', export: 'branch', indexes: [0, 1] },
    { view: 'all', export: 'all', indexes: [0, 1, 2] },
    { view: 'assigned', export: 'all', indexes: [] },
  ] as const)(
    'resolves requested branches with view=$view and export=$export',
    async ({ view, export: exportScope, indexes }) => {
      const fixture = await createCustomerExportFixture({
        branchCount: 3,
        assignedBranchIndexes: [0, 1],
        permissionScopes: { 'customer.view': view, 'customer.export': exportScope },
      });

      const resolved = await withTenant(fixture.tenantId, async (tx) => {
        const loaded = await loadEffectivePermissions(tx, fixture.creatorId);
        return resolveCustomerExportBranches(tx, [...fixture.branchIds].reverse(), {
          userId: fixture.creatorId,
          view: scopeOf(loaded!.effective, 'customer.view')!,
          export: scopeOf(loaded!.effective, 'customer.export')!,
        });
      });

      expect(resolved).toEqual(
        indexes.map((index) => ({
          id: fixture.branchIds[index],
          name: `Export branch ${index + 1}`,
        })),
      );
    },
  );

  it('resolves no unrequested, missing or foreign-tenant branches even with all scopes', async () => {
    const fixture = await createCustomerExportFixture({
      branchCount: 2,
      permissionScopes: { 'customer.view': 'all', 'customer.export': 'all' },
    });
    const other = await createCustomerExportFixture();

    await withTenant(fixture.tenantId, async (tx) => {
      const loaded = await loadEffectivePermissions(tx, fixture.creatorId);
      const scopes = {
        userId: fixture.creatorId,
        view: scopeOf(loaded!.effective, 'customer.view')!,
        export: scopeOf(loaded!.effective, 'customer.export')!,
      };

      expect(
        await resolveCustomerExportBranches(
          tx,
          [fixture.branchIds[0]!, other.branchIds[0]!, uuidv7()],
          scopes,
        ),
      ).toEqual([{ id: fixture.branchIds[0], name: 'Export branch 1' }]);
      expect(await resolveCustomerExportBranches(tx, [], scopes)).toEqual([]);
    });
  });

  it.each([
    { view: 'assigned', export: 'all', expectedIndexes: [0, 3] },
    { view: 'branch', export: 'all', expectedIndexes: [0, 1] },
    { view: 'all', export: 'branch', expectedIndexes: [0, 1] },
  ] as const)(
    'counts both resource scopes and bounds reads with view=$view and export=$export',
    async ({ view, export: exportScope, expectedIndexes }) => {
      const customerIds = Array.from({ length: 5 }, () => uuidv7());
      const fixture = await createCustomerExportFixture({
        branchCount: 2,
        exportBranchIndexes: [0, 1],
        permissionScopes: { 'customer.view': view, 'customer.export': exportScope },
        rowCount: 1,
        beforeExport: async (tx, context) => {
          await tx.insert(customers).values(
            customerIds.map<CustomerFixtureInsert>((id, index) => ({
              id,
              tenantId: context.tenantId,
              primaryBranchId: context.branchIds[index < 3 ? 0 : 1]!,
              source: 'manual',
              displayName: `Scoped customer ${index}`,
              createdAt: sql`date_trunc('milliseconds', now())`,
            })),
          );
          await exportMembersAt(
            tx,
            context,
            customerIds.map((id, index) => [id, context.branchIds[index < 3 ? 0 : 1]!] as const),
          );
          await tx.insert(customerAssignees).values(
            [0, 3, 4].map((index) => ({
              tenantId: context.tenantId,
              customerId: customerIds[index]!,
              userId: context.creatorId,
              kind: 'sale' as const,
            })),
          );
        },
      });

      await withTenant(fixture.tenantId, async (tx) => {
        const [row] = await tx
          .select()
          .from(customerExports)
          .where(eq(customerExports.id, fixture.exportId));
        const loaded = await loadEffectivePermissions(tx, fixture.creatorId);
        const scopes = {
          userId: fixture.creatorId,
          view: scopeOf(loaded!.effective, 'customer.view')!,
          export: scopeOf(loaded!.effective, 'customer.export')!,
        };

        expect(await countCustomerExportRows(tx, row!, scopes)).toBe(3);
        const result = await listCustomerExportRows(tx, row!, scopes, row!.rowCount + 1);
        expect(result.map(({ id }) => id)).toEqual(
          expectedIndexes.map((index) => customerIds[index]),
        );
        await expect(listCustomerExportRows(tx, row!, scopes, row!.rowCount + 2)).rejects.toThrow(
          RangeError,
        );
        const [stored] = await tx
          .select({ rowCount: customerExports.rowCount })
          .from(customerExports)
          .where(eq(customerExports.id, fixture.exportId));
        expect(stored?.rowCount).toBe(1);
      });
    },
  );

  it('counts and lists the exact filtered, unmerged, in-snapshot customer set once', async () => {
    const tagA = uuidv7();
    const tagB = uuidv7();
    const tagOther = uuidv7();
    const ids = Object.fromEntries(
      [
        'matched',
        'anyTag',
        'source',
        'tier',
        'stage',
        'tag',
        'assignee',
        'branch',
        'merged',
        'kept',
      ].map((name) => [name, uuidv7()]),
    ) as Record<
      | 'matched'
      | 'anyTag'
      | 'source'
      | 'tier'
      | 'stage'
      | 'tag'
      | 'assignee'
      | 'branch'
      | 'merged'
      | 'kept',
      string
    >;
    const fixture = await createCustomerExportFixture({
      branchCount: 2,
      assignedBranchIndexes: [0],
      exportBranchIndexes: [0],
      rowCount: 2,
      filter: (context) => ({
        source: 'manual',
        tier: 'vip',
        stage: 'dormant',
        tagId: [tagA, tagB],
        assigneeUserId: context.creatorId,
      }),
      beforeExport: async (tx, context) => {
        await tx.insert(customerTagDefs).values([
          { id: tagA, tenantId: context.tenantId, name: 'Alpha', color: 'rose' },
          { id: tagB, tenantId: context.tenantId, name: 'Beta', color: 'sky' },
          { id: tagOther, tenantId: context.tenantId, name: 'Other', color: 'teal' },
        ]);
        await tx.insert(customers).values(
          Object.entries(ids).map(([name, id]): CustomerFixtureInsert => ({
            id,
            tenantId: context.tenantId,
            primaryBranchId: name === 'branch' ? context.branchIds[1]! : context.branchIds[0]!,
            source: name === 'source' ? 'booking' : 'manual',
            fullName: name === 'matched' ? '=HYPERLINK("https://example.test","Lan")' : name,
            tier: name === 'tier' ? 'new' : 'vip',
            stage: name === 'stage' ? 'consulting' : 'dormant',
            // Match the loaded export Date exactly, including the <= boundary.
            createdAt: sql`date_trunc('milliseconds', now())`,
          })),
        );
        await tx.insert(customerTags).values([
          ...Object.entries(ids)
            .filter(([name]) => name !== 'kept')
            .map(([name, customerId]) => ({
              tenantId: context.tenantId,
              customerId,
              tagId: name === 'tag' ? tagOther : name === 'anyTag' ? tagB : tagA,
              createdBy: context.creatorId,
            })),
          {
            tenantId: context.tenantId,
            customerId: ids.matched,
            tagId: tagB,
            createdBy: context.creatorId,
          },
        ]);
        await tx.insert(customerAssignees).values(
          Object.entries(ids)
            .filter(([name]) => name !== 'assignee' && name !== 'kept')
            .map(([, customerId]) => ({
              tenantId: context.tenantId,
              customerId,
              userId: context.creatorId,
              kind: 'sale' as const,
            })),
        );
        await exportMembersAt(
          tx,
          context,
          Object.entries(ids).map(
            ([name, id]) =>
              [id, name === 'branch' ? context.branchIds[1]! : context.branchIds[0]!] as const,
          ),
        );
        await tx.execute(
          sql`UPDATE customers SET merged_into_id=${ids.kept}, merged_at=now() WHERE id=${ids.merged}`,
        );
      },
    });
    const lateCustomerId = uuidv7();
    await withTenant(fixture.tenantId, async (tx) => {
      await tx.insert(customers).values({
        id: lateCustomerId,
        tenantId: fixture.tenantId,
        primaryBranchId: fixture.branchIds[0]!,
        source: 'manual',
        fullName: 'After snapshot',
        tier: 'vip',
        stage: 'dormant',
      });
      await tx.insert(customerTags).values([
        {
          tenantId: fixture.tenantId,
          customerId: lateCustomerId,
          tagId: tagA,
          createdBy: fixture.creatorId,
        },
        {
          tenantId: fixture.tenantId,
          customerId: lateCustomerId,
          tagId: tagB,
          createdBy: fixture.creatorId,
        },
      ]);
      await tx.insert(customerAssignees).values({
        tenantId: fixture.tenantId,
        customerId: lateCustomerId,
        userId: fixture.creatorId,
        kind: 'sale',
      });
      await exportMembersAt(tx, fixture, [[lateCustomerId, fixture.branchIds[0]!]]);
    });
    await withTenant(fixture.tenantId, async (tx) => {
      const row = (
        await tx.select().from(customerExports).where(eq(customerExports.id, fixture.exportId))
      )[0]!;
      const loaded = await loadEffectivePermissions(tx, fixture.creatorId);
      const scopes = {
        userId: fixture.creatorId,
        view: scopeOf(loaded!.effective, 'customer.view')!,
        export: scopeOf(loaded!.effective, 'customer.export')!,
      };

      expect(await countCustomerExportRows(tx, row, scopes)).toBe(2);
      const result = await listCustomerExportRows(tx, row, scopes, row.rowCount + 1);
      expect(result.map(({ id }) => id)).toEqual([ids.matched, ids.anyTag]);
      expect(result[0]).toMatchObject({
        id: ids.matched,
        name: '=HYPERLINK("https://example.test","Lan")',
        tier: 'vip',
        stage: 'dormant',
        source: 'manual',
        tags: ['Alpha', 'Beta'],
        assignees: ['Export creator'],
      });
      expect(result[0]?.id).not.toBe(lateCustomerId);
    });
  });

  it('counts and lists customers before and equal to the PostgreSQL cutoff at microsecond precision', async () => {
    const fixture = await createCustomerExportFixture();
    const exportId = uuidv7();
    const beforeId = uuidv7();
    const equalId = uuidv7();
    const afterId = uuidv7();

    await withTenant(fixture.tenantId, async (tx) => {
      await tx.insert(customerExports).values({
        id: exportId,
        tenantId: fixture.tenantId,
        createdBy: fixture.creatorId,
        format: 'xlsx',
        filter: {},
        branchIds: fixture.branchIds,
        rowCount: 2,
        createdAt: sql`timestamptz '2026-11-27 21:38:33.337020+00'`,
      });
      await tx.insert(customers).values([
        {
          id: beforeId,
          tenantId: fixture.tenantId,
          primaryBranchId: fixture.branchIds[0]!,
          source: 'manual',
          displayName: 'One microsecond before cutoff',
          createdAt: sql`timestamptz '2026-11-27 21:38:33.337019+00'`,
        },
        {
          id: equalId,
          tenantId: fixture.tenantId,
          primaryBranchId: fixture.branchIds[0]!,
          source: 'manual',
          displayName: 'Exactly at cutoff',
          createdAt: sql`timestamptz '2026-11-27 21:38:33.337020+00'`,
        },
        {
          id: afterId,
          tenantId: fixture.tenantId,
          primaryBranchId: fixture.branchIds[0]!,
          source: 'manual',
          displayName: 'One microsecond after cutoff',
          createdAt: sql`timestamptz '2026-11-27 21:38:33.337021+00'`,
        },
      ]);
      await exportMembersAt(
        tx,
        fixture,
        [beforeId, equalId, afterId].map((id) => [id, fixture.branchIds[0]!] as const),
      );
      const row = await loadCustomerExport(tx, exportId, fixture.creatorId);
      const loaded = await loadEffectivePermissions(tx, fixture.creatorId);
      const scopes = {
        userId: fixture.creatorId,
        view: scopeOf(loaded!.effective, 'customer.view')!,
        export: scopeOf(loaded!.effective, 'customer.export')!,
      };

      const count = await countCustomerExportRows(tx, row, scopes);
      const result = await listCustomerExportRows(tx, row, scopes, row.rowCount + 1);

      expect({ count, ids: result.map(({ id }) => id) }).toEqual({
        count: 2,
        ids: [beforeId, equalId],
      });
    });
  });

  it('returns a runtime Date with a usable ISO value for customer createdAt', async () => {
    const fixture = await createCustomerExportFixture();
    const exportId = uuidv7();
    const customerId = uuidv7();

    await withTenant(fixture.tenantId, async (tx) => {
      await tx.insert(customerExports).values({
        id: exportId,
        tenantId: fixture.tenantId,
        createdBy: fixture.creatorId,
        format: 'xlsx',
        filter: {},
        branchIds: fixture.branchIds,
        rowCount: 1,
        createdAt: sql`timestamptz '2026-11-27 21:38:33.337020+00'`,
      });
      await tx.insert(customers).values({
        id: customerId,
        tenantId: fixture.tenantId,
        primaryBranchId: fixture.branchIds[0]!,
        source: 'manual',
        displayName: 'Customer from before the cutoff day',
        createdAt: sql`timestamptz '2026-11-26 21:38:33.123456+00'`,
      });
      await exportMembersAt(tx, fixture, [[customerId, fixture.branchIds[0]!]]);
      const row = await loadCustomerExport(tx, exportId, fixture.creatorId);
      const loaded = await loadEffectivePermissions(tx, fixture.creatorId);
      const scopes = {
        userId: fixture.creatorId,
        view: scopeOf(loaded!.effective, 'customer.view')!,
        export: scopeOf(loaded!.effective, 'customer.export')!,
      };

      const result = await listCustomerExportRows(tx, row, scopes, row.rowCount + 1);

      expect(result.map(({ id }) => id)).toEqual([customerId]);
      expect(result[0]!.createdAt).toBeInstanceOf(Date);
      expect(result[0]!.createdAt.toISOString()).toBe('2026-11-26T21:38:33.123Z');
    });
  });
});

// S15-06b, ADR 0003 M6: the export filters by branch membership, never by primary_branch_id.
describe('customer export M6 membership', () => {
  const scopesOf = async (tx: Tx, creatorId: string) => {
    const loaded = await loadEffectivePermissions(tx, creatorId);
    return {
      userId: creatorId,
      view: scopeOf(loaded!.effective, 'customer.view')!,
      export: scopeOf(loaded!.effective, 'customer.export')!,
    };
  };

  it('custom view+export `branch` B exports members of B only, whatever their primary branch', async () => {
    const [member, primaryOnly] = [uuidv7(), uuidv7()];
    const fixture = await createCustomerExportFixture({
      branchCount: 2,
      assignedBranchIndexes: [0],
      exportBranchIndexes: [0],
      rowCount: 1,
      beforeExport: async (tx, context) => {
        await tx.insert(customers).values([
          {
            id: member,
            tenantId: context.tenantId,
            primaryBranchId: context.branchIds[1]!,
            source: 'manual',
            displayName: 'Member of B',
            createdAt: sql`date_trunc('milliseconds', now())`,
          } satisfies CustomerFixtureInsert,
          {
            id: primaryOnly,
            tenantId: context.tenantId,
            primaryBranchId: context.branchIds[0]!,
            source: 'manual',
            displayName: 'Primary B only',
            createdAt: sql`date_trunc('milliseconds', now())`,
          } satisfies CustomerFixtureInsert,
        ]);
        await exportMembersAt(tx, context, [[member, context.branchIds[0]!]]);
      },
    });
    await withTenant(fixture.tenantId, async (tx) => {
      const row = await loadCustomerExport(tx, fixture.exportId, fixture.creatorId);
      const scopes = await scopesOf(tx, fixture.creatorId);
      expect(await countCustomerExportRows(tx, row, scopes)).toBe(1);
      const result = await listCustomerExportRows(tx, row, scopes, row.rowCount + 1);
      expect(result.map(({ id }) => id)).toEqual([member]);
      expect(result[0]).not.toHaveProperty('branchName');
    });
  });

  it('view+export `all` exports a customer without any branch and omits branchName', async () => {
    const orphan = uuidv7();
    const fixture = await createCustomerExportFixture({
      permissionScopes: { 'customer.view': 'all', 'customer.export': 'all' },
      rowCount: 1,
      beforeExport: async (tx, context) => {
        await tx.insert(customers).values({
          id: orphan,
          tenantId: context.tenantId,
          primaryBranchId: context.branchIds[0]!,
          source: 'manual',
          displayName: 'No branch',
          createdAt: sql`date_trunc('milliseconds', now())`,
        } satisfies CustomerFixtureInsert);
        // S15-06a: primary_branch_id is nullable; this customer belongs to no branch at all.
        await tx.execute(sql`UPDATE customers SET primary_branch_id = NULL WHERE id = ${orphan}`);
      },
    });
    await withTenant(fixture.tenantId, async (tx) => {
      const row = await loadCustomerExport(tx, fixture.exportId, fixture.creatorId);
      const scopes = await scopesOf(tx, fixture.creatorId);
      expect(await countCustomerExportRows(tx, row, scopes)).toBe(1);
      const result = await listCustomerExportRows(tx, row, scopes, row.rowCount + 1);
      expect(result.map(({ id }) => id)).toEqual([orphan]);
      expect(result[0]).not.toHaveProperty('branchName');
    });
  });

  it.each(['all', 'branch'] as const)(
    'exports a customer with appointments at two branches once with %s scopes',
    async (scope) => {
      const customerId = uuidv7();
      const fixture = await createCustomerExportFixture({
        branchCount: 2,
        assignedBranchIndexes: [0, 1],
        exportBranchIndexes: [0, 1],
        permissionScopes: { 'customer.view': scope, 'customer.export': scope },
        filter: ({ branchIds }) => ({ branchIds }),
        rowCount: 1,
        beforeExport: async (tx, context) => {
          await tx.insert(customers).values({
            id: customerId,
            tenantId: context.tenantId,
            source: 'manual',
            fullName: 'Customer at two branches',
            createdAt: sql`date_trunc('milliseconds', now())`,
          } satisfies CustomerFixtureInsert);
          await exportMembersAt(
            tx,
            context,
            context.branchIds.map((branchId) => [customerId, branchId] as const),
          );
        },
      });

      await withTenant(fixture.tenantId, async (tx) => {
        const row = await loadCustomerExport(tx, fixture.exportId, fixture.creatorId);
        const scopes = await scopesOf(tx, fixture.creatorId);
        expect(await countCustomerExportRows(tx, row, scopes)).toBe(1);
        expect(await listCustomerExportRows(tx, row, scopes, row.rowCount + 1)).toEqual([
          {
            id: customerId,
            name: 'Customer at two branches',
            phone: null,
            tags: [],
            tier: 'new',
            stage: 'consulting',
            source: 'manual',
            createdAt: expect.any(Date),
            assignees: [],
          },
        ]);
      });
    },
  );
});
