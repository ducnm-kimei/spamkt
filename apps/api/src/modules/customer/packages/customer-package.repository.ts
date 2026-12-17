// S13-01b: scoped create, edit, cancel and read of customer packages (migration 0108). Runs in the
// caller's withTenant; raw SQL with explicit columns (spa_app column grants). Writes lock the
// package row first, then its items (ledger order). Scope failures throw, business refusals return
// { ok: false, code }. Texts are stored and returned raw: the service masks phones.
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { CUSTOMER_PACKAGE_UPDATED_FIELDS } from '../../audit/audit-entry.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import {
  type BillingWriteAccess,
  branchAvailable,
  requireWritable,
  resolveBillingCustomer,
} from '../billing/customer-billing.repository.js';
import { customerLineage } from '../customer-merge.repository.js';
import type { CustomerAccess } from '../customer-scope.js';
import { lockItems, usedSessionsSql } from './customer-package-ledger.repository.js';

const uuid = z.uuid();
const tenant = sql`current_setting('app.tenant_id')::uuid`;
const CODES = shared.CUSTOMER_PACKAGE_ERROR_CODES;

const list = async <T extends Record<string, unknown>>(tx: Tx, q: ReturnType<typeof sql>) =>
  (await tx.execute<T>(q)).rows;

type ItemInput = shared.CreateCustomerPackageBody['items'][number];
type UpdatedField = (typeof CUSTOMER_PACKAGE_UPDATED_FIELDS)[number];

export type PackageRefusal =
  | 'EXPIRES_ON_PAST'
  | 'BRANCH_UNAVAILABLE'
  | 'PACKAGE_SERVICE_UNAVAILABLE'
  | 'PACKAGE_NOT_ACTIVE'
  | 'VERSION_CONFLICT'
  | 'PACKAGE_IN_USE';
type Refused = { ok: false; code: PackageRefusal };
const refuse = (code: PackageRefusal): Refused => ({ ok: false, code });

async function isPastInVietnam(tx: Tx, date: string): Promise<boolean> {
  const [row] = await list<{ past: boolean }>(
    tx,
    sql`SELECT ${date}::date < (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS past`,
  );
  return row!.past;
}

/** Every service active and locked against archiving until commit. */
async function servicesAvailable(tx: Tx, items: readonly ItemInput[]): Promise<boolean> {
  const ids = items.map((item) => item.serviceId);
  const active = await list<{ id: string }>(
    tx,
    sql`SELECT id FROM services WHERE id = ANY (${sql.param(ids)}::uuid[])
      AND status = 'active' ORDER BY id FOR SHARE`,
  );
  return active.length === ids.length;
}

async function insertItems(tx: Tx, packageId: string, items: readonly ItemInput[]) {
  // Ids are minted in request order: items are read back ordered by (created_at, id).
  for (const item of items) {
    await tx.execute(sql`INSERT INTO customer_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${uuidv7()}, ${tenant}, ${packageId}, ${item.serviceId}, ${item.sessionsIncluded})`);
  }
}

export type InsertPackageResult = { ok: true; packageId: string; customerId: string } | Refused;

export async function insertPackage(
  tx: Tx,
  access: BillingWriteAccess,
  customerId: string,
  input: shared.CreateCustomerPackageBody,
): Promise<InsertPackageResult> {
  const kept = await resolveBillingCustomer(tx, access.customer, customerId);
  const branchId = input.branchId ?? null;
  const expiresOn = input.expiresOn ?? null;
  await requireWritable(tx, access, kept, branchId);
  if (branchId !== null && !(await branchAvailable(tx, branchId)))
    return refuse(CODES.BRANCH_UNAVAILABLE);
  if (!(await servicesAvailable(tx, input.items))) return refuse(CODES.PACKAGE_SERVICE_UNAVAILABLE);
  if (expiresOn !== null && (await isPastInVietnam(tx, expiresOn)))
    return refuse('EXPIRES_ON_PAST');
  const packageId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_packages
    (id, tenant_id, customer_id, title, branch_id, expires_on, reference_price_vnd, internal_note,
      created_by)
    VALUES (${packageId}, ${tenant}, ${kept}, ${input.title}, ${branchId}::uuid,
      ${expiresOn}::date, ${input.referencePriceVnd ?? null}::bigint,
      ${input.internalNote ?? null}::text, ${access.customer.userId})`);
  await insertItems(tx, packageId, input.items);
  return { ok: true, packageId, customerId: kept };
}

type LockedRow = {
  id: string;
  title: string;
  branchId: string | null;
  expiresOn: string | null;
  referencePriceVnd: string | null;
  internalNote: string | null;
  status: shared.CustomerPackageStatus;
  version: number;
};

/** The package of this customer (or of a profile merged into it), locked; else the scoped 404. */
async function lockOwnPackage(tx: Tx, kept: string, packageId: string): Promise<LockedRow> {
  if (!uuid.safeParse(packageId).success) throw scopedNotFound();
  return foundInScope(
    await list<LockedRow>(
      tx,
      sql`SELECT id, title, branch_id AS "branchId", expires_on::text AS "expiresOn",
          reference_price_vnd::text AS "referencePriceVnd", internal_note AS "internalNote",
          status, version
        FROM customer_packages WHERE id = ${packageId}
          AND customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) FOR UPDATE`,
    ),
  );
}

const itemKeys = (items: readonly ItemInput[]) =>
  items
    .map((item) => `${item.serviceId}:${item.sessionsIncluded}`)
    .sort()
    .join();

export type UpdatePackageResult =
  { ok: true; packageId: string; customerId: string; fields: UpdatedField[] } | Refused;

/** `fields` lists what really changed; when empty nothing was written. */
export async function updatePackage(
  tx: Tx,
  access: BillingWriteAccess,
  customerId: string,
  packageId: string,
  input: shared.UpdateCustomerPackageBody,
): Promise<UpdatePackageResult> {
  const kept = await resolveBillingCustomer(tx, access.customer, customerId);
  const current = await lockOwnPackage(tx, kept, packageId);
  const price =
    current.referencePriceVnd === null ? null : shared.vndFromText(current.referencePriceVnd);
  const next = {
    title: input.title ?? current.title,
    branchId: input.branchId === undefined ? current.branchId : input.branchId,
    expiresOn: input.expiresOn === undefined ? current.expiresOn : input.expiresOn,
    referencePriceVnd: input.referencePriceVnd === undefined ? price : input.referencePriceVnd,
    internalNote: input.internalNote === undefined ? current.internalNote : input.internalNote,
  };
  const newBranch = next.branchId !== current.branchId;
  await requireWritable(tx, access, kept, current.branchId);
  if (newBranch) await requireWritable(tx, access, kept, next.branchId);
  if (current.status === 'cancelled') return refuse(CODES.PACKAGE_NOT_ACTIVE);
  if (current.version !== input.version) return refuse(CODES.VERSION_CONFLICT);
  if (newBranch && next.branchId !== null && !(await branchAvailable(tx, next.branchId)))
    return refuse(CODES.BRANCH_UNAVAILABLE);
  if (input.items !== undefined && !(await servicesAvailable(tx, input.items)))
    return refuse(CODES.PACKAGE_SERVICE_UNAVAILABLE);
  const newExpiry = next.expiresOn !== current.expiresOn;
  if (newExpiry && next.expiresOn !== null && (await isPastInVietnam(tx, next.expiresOn)))
    return refuse('EXPIRES_ON_PAST');
  const newItems =
    input.items !== undefined &&
    itemKeys(input.items) !== itemKeys(await lockItems(tx, current.id));

  const changed: Record<UpdatedField, boolean> = {
    title: next.title !== current.title,
    branch_id: newBranch,
    expires_on: newExpiry,
    reference_price_vnd: next.referencePriceVnd !== price,
    internal_note: next.internalNote !== current.internalNote,
    items: newItems,
  };
  const fields = CUSTOMER_PACKAGE_UPDATED_FIELDS.filter((field) => changed[field]);
  const done = { ok: true as const, packageId: current.id, customerId: kept, fields };
  if (fields.length === 0) return done;
  if (newItems) {
    // Any usage row, a reversed one included, freezes the lines (items_guard trigger).
    const used = await list(
      tx,
      sql`SELECT 1 AS one FROM customer_package_usages WHERE package_id = ${current.id} LIMIT 1`,
    );
    if (used.length > 0) return refuse(CODES.PACKAGE_IN_USE);
    await tx.execute(sql`DELETE FROM customer_package_items WHERE package_id = ${current.id}`);
    await insertItems(tx, current.id, input.items!);
  }
  await tx.execute(sql`UPDATE customer_packages SET title = ${next.title},
      branch_id = ${next.branchId}::uuid, expires_on = ${next.expiresOn}::date,
      reference_price_vnd = ${next.referencePriceVnd}::bigint,
      internal_note = ${next.internalNote}::text, version = version + 1, updated_at = now()
    WHERE id = ${current.id}`);
  return done;
}

export type CancelPackageResult = { ok: true; packageId: string; customerId: string } | Refused;

export async function cancelPackage(
  tx: Tx,
  access: BillingWriteAccess,
  customerId: string,
  packageId: string,
  input: { reason: string; version: number },
): Promise<CancelPackageResult> {
  const kept = await resolveBillingCustomer(tx, access.customer, customerId);
  const current = await lockOwnPackage(tx, kept, packageId);
  await requireWritable(tx, access, kept, current.branchId);
  if (current.status === 'cancelled') return refuse(CODES.PACKAGE_NOT_ACTIVE);
  if (current.version !== input.version) return refuse(CODES.VERSION_CONFLICT);
  await tx.execute(sql`UPDATE customer_packages SET status = 'cancelled',
      cancel_reason = ${input.reason}, version = version + 1, updated_at = now()
    WHERE id = ${current.id}`);
  return { ok: true, packageId: current.id, customerId: kept };
}

type ReadRow = Omit<LockedRow, 'referencePriceVnd'> & {
  referencePriceVnd: string | null;
  branchName: string | null;
  cancelReason: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  vnToday: string;
  items: Omit<shared.CustomerPackageItem, 'remaining'>[];
};

/** One package of a customer already resolved in `customer.view`. One statement, so the header and
 * the lines come from the same snapshot. No package-branch check (permissions.md §7.12). */
async function loadPackage(
  tx: Tx,
  kept: string,
  packageId: string,
): Promise<shared.CustomerPackage> {
  if (!uuid.safeParse(packageId).success) throw scopedNotFound();
  const row = foundInScope(
    await list<ReadRow>(
      tx,
      sql`SELECT p.id, p.title, p.branch_id AS "branchId", b.name AS "branchName",
          p.expires_on::text AS "expiresOn",
          p.reference_price_vnd::text AS "referencePriceVnd", p.internal_note AS "internalNote",
          p.status, p.cancel_reason AS "cancelReason", p.version, p.created_by AS "createdBy",
          author.full_name AS "createdByName",
          to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
          (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS "vnToday",
          (SELECT coalesce(json_agg(json_build_object('id', i.id, 'serviceId', i.service_id,
              'serviceName', s.name, 'sessionsIncluded', i.sessions_included,
              'used', ${usedSessionsSql(sql`i.id`)}) ORDER BY i.created_at, i.id), '[]'::json)
            FROM customer_package_items i
            JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
            WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id) AS items
        FROM customer_packages p
        LEFT JOIN branches b ON b.tenant_id = p.tenant_id AND b.id = p.branch_id
        LEFT JOIN users author ON author.tenant_id = p.tenant_id AND author.id = p.created_by
        WHERE p.id = ${packageId}
          AND p.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})`,
    ),
  );
  const { vnToday, items, referencePriceVnd, ...header } = row;
  return {
    ...header,
    referencePriceVnd: referencePriceVnd === null ? null : shared.vndFromText(referencePriceVnd),
    ...shared.summarizeCustomerPackage({
      status: header.status,
      expiresOn: header.expiresOn,
      vnToday,
      items,
    }),
    items: items.map((item) => ({ ...item, remaining: item.sessionsIncluded - item.used })),
  };
}

export async function readPackage(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
  packageId: string,
): Promise<shared.CustomerPackage> {
  const kept = await resolveBillingCustomer(tx, access, customerId);
  return loadPackage(tx, kept, packageId);
}
