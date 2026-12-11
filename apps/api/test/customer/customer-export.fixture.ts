import { sql } from 'drizzle-orm';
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

/** A bookable service at `branchIds` (appointments_service_fk needs branch_services). */
async function serviceAt(tx: Tx, tenantId: string, branchIds: Iterable<string>) {
  const service = uuidv7();
  await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
    VALUES (${service}, ${tenantId}, ${`Treatment ${service}`}, 30, 0)`);
  for (const branchId of new Set(branchIds))
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenantId}, ${branchId}, ${service})`);
  return service;
}

/**
 * S15-06b (ADR 0003 M6): makes each customer a member of its branch through a cancelled
 * appointment there (no performer needed); the customer scope never reads primary_branch_id.
 */
export async function exportMembersAt(
  tx: Tx,
  context: Pick<FixtureContext, 'tenantId' | 'creatorId'>,
  members: readonly (readonly [customerId: string, branchId: string])[],
) {
  const service = await serviceAt(
    tx,
    context.tenantId,
    members.map(([, branchId]) => branchId),
  );
  for (const [customerId, branchId] of members)
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
        service_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${uuidv7()}, ${context.tenantId}, ${customerId}, ${branchId}, ${service},
        now() + interval '1 day', now() + interval '1 day 30 minutes',
        now() + interval '1 day 30 minutes', 'cancelled', 'staff', ${context.creatorId})`);
}

/** exportMembersAt for every customer of the tenant at its primary branch (batched). */
export async function exportMembersAtPrimary(tx: Tx, context: FixtureContext) {
  const service = await serviceAt(tx, context.tenantId, context.branchIds);
  // One statement over 20001 customers (~1 ms a row, FK + 15 indexes) ran past the 15 s
  // statement_timeout (S15-18): insert in batches of 2000 customers, each its own statement.
  const ids = await tx.execute<{ id: string }>(sql`SELECT id FROM customers
    WHERE primary_branch_id IS NOT NULL ORDER BY id`);
  const all = ids.rows.map((row) => row.id);
  for (let i = 0; i < all.length; i += 2000) {
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id,
        service_id, starts_at, ends_at, blocked_until, status, source, created_by)
      SELECT gen_random_uuid(), c.tenant_id, c.id, c.primary_branch_id, ${service},
        now() + interval '1 day', now() + interval '1 day 30 minutes',
        now() + interval '1 day 30 minutes', 'cancelled', 'staff', ${context.creatorId}
        FROM customers c WHERE c.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(all.slice(i, i + 2000))}::jsonb))`);
  }
}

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
