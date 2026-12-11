import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  customerExportRequestSchema,
  effectivePermissionsOf,
  scopeOf,
  type Scope,
} from '@spamkt/shared';
import { z } from 'zod';
import { branches, customerExports, customers } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { loadPermissionInputs } from '../rbac/permissions.repository.js';
import { scopePredicate, scopedNotFound } from '../rbac/scope-sql.js';
import { CUSTOMER_RESOURCE, customerInBranches } from './customer-scope.js';

export type CustomerExportRecord = typeof customerExports.$inferSelect;
type CustomerExportSnapshot = Pick<
  CustomerExportRecord,
  'id' | 'tenantId' | 'filter' | 'branchIds'
>;
export interface CustomerExportAccess {
  readonly userId: string;
  readonly active: boolean;
  readonly view: Scope | undefined;
  readonly export: Scope | undefined;
}
export interface CustomerExportScopes {
  readonly userId: string;
  readonly view: Scope;
  readonly export: Scope;
}
export interface CustomerExportRow {
  readonly id: string;
  readonly name: string | null;
  readonly phone: string | null;
  readonly branchName: string | null;
  readonly tags: string[];
  readonly tier: string;
  readonly stage: string;
  readonly source: string;
  readonly createdAt: Date;
  readonly assignees: string[];
}

type CustomerExportRawRow = Omit<CustomerExportRow, 'createdAt'> & { readonly createdAt: string };

const denied = () => new AppException(403, 'PERMISSION_DENIED');
const coversBranches = (scope: Scope | undefined, ids: readonly string[]) =>
  scope !== undefined && (scope.all || ids.every((id) => scope.branchIds.includes(id)));

export async function currentCustomerExportAccess(
  tx: Tx,
  row: Pick<CustomerExportRecord, 'createdBy'>,
): Promise<CustomerExportAccess> {
  const inputs = await loadPermissionInputs(tx, row.createdBy);
  if (inputs === undefined)
    return { userId: row.createdBy, active: false, view: undefined, export: undefined };
  const effective = effectivePermissionsOf(inputs);
  return {
    userId: row.createdBy,
    active: inputs.userStatus === 'active',
    view: scopeOf(effective, 'customer.view'),
    export: scopeOf(effective, 'customer.export'),
  };
}

export function currentCustomerExportAccessCovers(
  row: Pick<CustomerExportRecord, 'branchIds'>,
  access: CustomerExportAccess,
): access is CustomerExportAccess & CustomerExportScopes {
  return (
    access.active &&
    coversBranches(access.view, row.branchIds) &&
    coversBranches(access.export, row.branchIds)
  );
}

export async function loadCustomerExport(
  tx: Tx,
  exportId: string,
  actorId: string,
): Promise<CustomerExportRecord> {
  if (!z.uuid().safeParse(exportId).success || !z.uuid().safeParse(actorId).success)
    throw scopedNotFound();
  const [row] = await tx
    .select()
    .from(customerExports)
    .where(and(eq(customerExports.id, exportId), eq(customerExports.createdBy, actorId)))
    .limit(1);
  if (row === undefined) throw scopedNotFound();
  const access = await currentCustomerExportAccess(tx, row);
  if (access.view === undefined || access.export === undefined || !access.active) throw denied();
  if (!currentCustomerExportAccessCovers(row, access)) throw scopedNotFound();
  return row;
}

export async function lockCustomerExport(tx: Tx, exportId: string) {
  const [row] = await tx
    .select()
    .from(customerExports)
    .where(eq(customerExports.id, exportId))
    .for('update');
  return row;
}

export async function resolveCustomerExportBranches(
  tx: Tx,
  branchIds: readonly string[],
  scopes: CustomerExportScopes,
) {
  if (branchIds.length === 0) return [];
  return tx
    .select({ id: branches.id, name: branches.name })
    .from(branches)
    .where(
      and(
        inArray(branches.id, [...branchIds]),
        scopePredicate({ branchId: branches.id }, { userId: scopes.userId, scope: scopes.view }),
        scopePredicate({ branchId: branches.id }, { userId: scopes.userId, scope: scopes.export }),
      ),
    )
    .orderBy(asc(branches.name), asc(branches.id));
}

function exportWhere(row: CustomerExportSnapshot, scopes: CustomerExportScopes, cutoff?: SQL) {
  const filter = customerExportRequestSchema.parse(row.filter);
  const createdAt =
    cutoff ??
    sql`(SELECT ${customerExports.createdAt}
    FROM ${customerExports}
    WHERE ${customerExports.tenantId} = ${row.tenantId}::uuid
      AND ${customerExports.id} = ${row.id}::uuid)`;
  return and(
    isNull(customers.mergedIntoId),
    // ADR 0003 M6: branch membership, never primary_branch_id. A chain-wide export (view and
    // export both `all`) has no branch condition: customers without any branch are exported too.
    scopes.view.all && scopes.export.all
      ? undefined
      : customerInBranches(customers.id, row.branchIds),
    filter.branchIds === undefined ? undefined : customerInBranches(customers.id, filter.branchIds),
    sql`${customers.createdAt} <= ${createdAt}`,
    filter.source === undefined ? undefined : eq(customers.source, filter.source),
    filter.tier === undefined ? undefined : eq(customers.tier, filter.tier),
    filter.stage === undefined ? undefined : eq(customers.stage, filter.stage),
    filter.tagId === undefined
      ? undefined
      : sql`EXISTS (
          SELECT 1 FROM customer_tags t
          WHERE t.tenant_id = customers.tenant_id AND t.customer_id = customers.id
            AND t.tag_id = ANY(${sql.param(filter.tagId)}::uuid[]))`,
    filter.assigneeUserId === undefined
      ? undefined
      : sql`EXISTS (
          SELECT 1 FROM customer_assignees a
          WHERE a.tenant_id = customers.tenant_id AND a.customer_id = customers.id
            AND a.user_id = ${filter.assigneeUserId}::uuid)`,
    scopePredicate(CUSTOMER_RESOURCE, { userId: scopes.userId, scope: scopes.view }),
    scopePredicate(CUSTOMER_RESOURCE, { userId: scopes.userId, scope: scopes.export }),
  );
}

export async function countCustomerExportRows(
  tx: Tx,
  row: CustomerExportSnapshot,
  scopes: CustomerExportScopes,
  cutoff?: SQL,
): Promise<number> {
  const { rows } = await tx.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM (
      SELECT 1 FROM customers WHERE ${exportWhere(row, scopes, cutoff)}
      ${cutoff === undefined ? sql`` : sql`LIMIT 20001`}
    ) AS export_rows`);
  return rows[0]!.count;
}

export async function listCustomerExportRows(
  tx: Tx,
  row: CustomerExportRecord,
  scopes: CustomerExportScopes,
  limit: number,
): Promise<CustomerExportRow[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > row.rowCount + 1)
    throw new RangeError('Customer export row limit is invalid');
  const { rows } = await tx.execute<CustomerExportRawRow>(sql`
    SELECT customers.id, coalesce(customers.full_name, customers.display_name) AS name,
      (SELECT i.value FROM customer_identities i
        WHERE i.tenant_id = customers.tenant_id AND i.customer_id = customers.id
          AND i.kind = 'phone' ORDER BY i.created_at, i.id LIMIT 1) AS phone,
      b.name AS "branchName", customers.tier, customers.stage, customers.source,
      customers.created_at AS "createdAt",
      coalesce((SELECT array_agg(d.name ORDER BY d.name, d.id)
        FROM customer_tags t JOIN customer_tag_defs d
          ON d.tenant_id = t.tenant_id AND d.id = t.tag_id
        WHERE t.tenant_id = customers.tenant_id AND t.customer_id = customers.id), ARRAY[]::text[]) AS tags,
      coalesce((SELECT array_agg(u.full_name ORDER BY u.full_name, u.id)
        FROM customer_assignees a JOIN users u
          ON u.tenant_id = a.tenant_id AND u.id = a.user_id
        WHERE a.tenant_id = customers.tenant_id AND a.customer_id = customers.id), ARRAY[]::text[]) AS assignees
    FROM customers LEFT JOIN branches b
      ON b.tenant_id = customers.tenant_id AND b.id = customers.primary_branch_id
    WHERE ${exportWhere(row, scopes)}
    ORDER BY customers.created_at, customers.id LIMIT ${limit}`);
  return rows.map((result) => ({ ...result, createdAt: new Date(result.createdAt) }));
}

export async function claimCustomerExport(
  tx: Tx,
  row: CustomerExportRecord,
  fileKey: string,
  fileExpiresAt: Date,
): Promise<number | undefined> {
  const [claimed] = await tx
    .update(customerExports)
    .set({
      status: 'running',
      fileKey,
      fileExpiresAt,
      version: sql`${customerExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(customerExports.id, row.id),
        eq(customerExports.version, row.version),
        eq(customerExports.status, row.status),
      ),
    )
    .returning({ version: customerExports.version });
  return claimed?.version;
}

export async function completeCustomerExport(tx: Tx, id: string, version: number, fileKey: string) {
  const [ready] = await tx
    .update(customerExports)
    .set({
      status: 'ready',
      completedAt: sql`date_trunc('milliseconds', now())`,
      fileExpiresAt: sql`date_trunc('milliseconds', now()) + interval '24 hours'`,
      version: sql`${customerExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(customerExports.id, id),
        eq(customerExports.status, 'running'),
        eq(customerExports.version, version),
        eq(customerExports.fileKey, fileKey),
      ),
    )
    .returning({ fileExpiresAt: customerExports.fileExpiresAt });
  return ready?.fileExpiresAt;
}

export async function failCustomerExport(
  tx: Tx,
  row: CustomerExportRecord,
  failureCode: string,
): Promise<number | undefined> {
  const [failed] = await tx
    .update(customerExports)
    .set({
      status: 'failed',
      failureCode,
      completedAt: sql`now()`,
      version: sql`${customerExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(customerExports.id, row.id),
        eq(customerExports.status, row.status),
        eq(customerExports.version, row.version),
      ),
    )
    .returning({ version: customerExports.version });
  return failed?.version;
}

export async function failExpiredRunningCustomerExport(
  tx: Tx,
  row: CustomerExportRecord,
): Promise<number | undefined> {
  const [failed] = await tx
    .update(customerExports)
    .set({
      status: 'failed',
      failureCode: 'file_expired',
      completedAt: sql`now()`,
      version: sql`${customerExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(customerExports.id, row.id),
        eq(customerExports.status, 'running'),
        eq(customerExports.version, row.version),
        eq(customerExports.fileKey, row.fileKey!),
        sql`${customerExports.fileExpiresAt} <= now()`,
      ),
    )
    .returning({ version: customerExports.version });
  return failed?.version;
}

export async function expireReadyCustomerExport(
  tx: Tx,
  id: string,
  version: number,
  fileKey: string,
): Promise<boolean> {
  const result = await tx
    .update(customerExports)
    .set({
      status: 'expired',
      fileDeletedAt: sql`now()`,
      version: sql`${customerExports.version} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(customerExports.id, id),
        eq(customerExports.status, 'ready'),
        eq(customerExports.version, version),
        eq(customerExports.fileKey, fileKey),
        sql`${customerExports.fileExpiresAt} <= now()`,
      ),
    )
    .returning({ id: customerExports.id });
  return result.length === 1;
}

export async function markFailedCustomerExportDeleted(
  tx: Tx,
  id: string,
  version: number,
  fileKey: string,
): Promise<boolean> {
  const result = await tx
    .update(customerExports)
    .set({ fileDeletedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(customerExports.id, id),
        eq(customerExports.status, 'failed'),
        eq(customerExports.version, version),
        eq(customerExports.fileKey, fileKey),
        isNull(customerExports.fileDeletedAt),
      ),
    )
    .returning({ id: customerExports.id });
  return result.length === 1;
}
