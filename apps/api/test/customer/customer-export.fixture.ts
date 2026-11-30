import { v7 as uuidv7 } from 'uuid';
import {
  branches,
  customerExports,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type ExportPermission = 'customer.view' | 'customer.export' | 'customer.phone.full';
type FixtureContext = { tenantId: string; creatorId: string; branchIds: string[] };

export async function createCustomerExportFixture(
  options: {
    readonly permissions?: readonly ExportPermission[];
    readonly permissionScopes?: Partial<
      Record<ExportPermission, 'branch' | 'all' | 'assigned' | 'own'>
    >;
    readonly branchCount?: number;
    readonly assignedBranchIndexes?: readonly number[];
    readonly exportBranchIndexes?: readonly number[];
    readonly filter?:
      Record<string, unknown> | ((context: FixtureContext) => Record<string, unknown>);
    readonly rowCount?: number;
    readonly createExport?: boolean;
    readonly beforeExport?: (tx: Tx, context: FixtureContext) => Promise<void>;
  } = {},
) {
  const tenantId = await createTestTenant();
  const creatorId = uuidv7();
  const roleId = uuidv7();
  const branchIds = Array.from({ length: options.branchCount ?? 1 }, () => uuidv7());
  const assignedBranchIndexes = options.assignedBranchIndexes ?? [0];
  const exportBranchIndexes = options.exportBranchIndexes ?? [0];
  const exportId = uuidv7();
  const permissions = options.permissions ?? ['customer.view', 'customer.export'];

  await withTenant(tenantId, async (tx) => {
    await tx
      .insert(branches)
      .values(branchIds.map((id, index) => ({ id, tenantId, name: `Export branch ${index + 1}` })));
    await tx.insert(users).values({
      id: creatorId,
      tenantId,
      fullName: 'Export creator',
      email: `${creatorId}@spa.vn`,
      status: 'active',
    });
    await tx.insert(roles).values({ id: roleId, tenantId, name: `Export role ${roleId}` });
    if (permissions.length > 0)
      await tx.insert(rolePermissions).values(
        permissions.map((permissionKey) => ({
          tenantId,
          roleId,
          permissionKey,
          scope: options.permissionScopes?.[permissionKey] ?? 'branch',
        })),
      );
    await tx.insert(userBranchRoles).values(
      assignedBranchIndexes.map((index) => ({
        tenantId,
        userId: creatorId,
        branchId: branchIds[index]!,
        roleId,
      })),
    );
    await options.beforeExport?.(tx, { tenantId, creatorId, branchIds });
    if (options.createExport !== false)
      await tx.insert(customerExports).values({
        id: exportId,
        tenantId,
        createdBy: creatorId,
        status: 'pending',
        format: 'xlsx',
        filter:
          typeof options.filter === 'function'
            ? options.filter({ tenantId, creatorId, branchIds })
            : (options.filter ?? {}),
        branchIds: exportBranchIndexes.map((index) => branchIds[index]!),
        fullPhone: false,
        rowCount: options.rowCount ?? 0,
      });
  });

  return { tenantId, creatorId, branchIds, exportId };
}
