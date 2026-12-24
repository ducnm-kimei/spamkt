// S13-01b: scoped create, edit, cancel and read of customer packages (migration 0108). Runs in the
// caller's withTenant; raw SQL with explicit columns (spa_app column grants). Writes lock the
// package row first, then its items (ledger order). Scope failures throw, business refusals return
// { ok: false, code }. Texts are stored and returned raw: the service masks phones.
import * as shared from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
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
import {
  type BillingListQuery,
  encodeBillingCursor,
} from '../billing/customer-billing-read.repository.js';
import { customerLineage } from '../customer-merge.repository.js';
import type { CustomerAccess } from '../customer-scope.js';
import {
  convertedSessionsSql,
  expiredSessionsSql,
  lockItems,
  reverseUsage,
  type ReverseRefusal,
  type UseRefusal,
  useSession,
  usedSessionsSql,
} from './customer-package-ledger.repository.js';

const uuid = z.uuid();
const tenant = sql`current_setting('app.tenant_id')::uuid`;
const CODES = shared.CUSTOMER_PACKAGE_ERROR_CODES;

const list = async <T extends Record<string, unknown>>(tx: Tx, q: ReturnType<typeof sql>) =>
  (await tx.execute<T>(q)).rows;

type ItemInput = NonNullable<shared.CreateCustomerPackageBody['items']>[number];
type UpdatedField = (typeof CUSTOMER_PACKAGE_UPDATED_FIELDS)[number];

export type PackageRefusal =
  | 'EXPIRES_ON_PAST'
  | 'INVALID_INPUT'
  | 'BRANCH_UNAVAILABLE'
  | 'PACKAGE_SERVICE_UNAVAILABLE'
  | 'PACKAGE_NOT_ACTIVE'
  | 'VERSION_CONFLICT'
  | 'PACKAGE_IN_USE'
  | 'PACKAGE_PRICED';
type Refused = { ok: false; code: PackageRefusal };
const refuse = (code: PackageRefusal): Refused => ({ ok: false, code });

async function isPastInVietnam(tx: Tx, date: string): Promise<boolean> {
  const [row] = await list<{ past: boolean }>(
    tx,
    sql`SELECT ${date}::date < (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS past`,
  );
  return row!.past;
}

/** S31-03: last valid day of a package sold now: the sale date in Vietnam + `days`. */
export const saleExpirySql = (days: number | SQL, at: SQL = sql`clock_timestamp()`) =>
  sql`((${at} AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${days}::int)`;

async function saleExpiry(tx: Tx, days: number): Promise<string> {
  const [row] = await list<{ day: string }>(tx, sql`SELECT ${saleExpirySql(days)}::text AS day`);
  return row!.day;
}

/** S31-03: a line has a session count exactly when the package is not a 'time' package. */
const linesFit = (kind: shared.PackageKind, items: readonly ItemInput[]) =>
  items.every((item) => (item.sessionsIncluded === null) === (kind === 'time'));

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
      (id, tenant_id, package_id, service_id, sessions_included, price_vnd)
      VALUES (${uuidv7()}, ${tenant}, ${packageId}, ${item.serviceId}, ${item.sessionsIncluded},
        ${item.priceVnd ?? null}::bigint)`);
  }
}

export type InsertPackageResult =
  | {
      ok: true;
      packageId: string;
      customerId: string;
      itemCount: number;
      totalSessions: number;
      catalogPackageId: string | null;
      kind: shared.PackageKind;
      validDays: number | null;
    }
  | Refused;

type Template = {
  name: string;
  referencePriceVnd: number | null;
  kind: shared.PackageKind;
  validDays: number | null;
  items: ItemInput[];
};

/** An active catalogue package with its lines, locked against archiving until commit; null when
 * missing, archived, another tenant's (RLS) or not visible. */
async function readTemplate(tx: Tx, id: string): Promise<Template | null> {
  const [row] = await list<Omit<Template, 'items'>>(
    tx,
    sql`SELECT name, reference_price_vnd::float8 AS "referencePriceVnd", kind,
        valid_days AS "validDays"
      FROM service_packages WHERE id = ${id}::uuid AND status = 'active' FOR SHARE`,
  );
  if (row === undefined) return null;
  const items = await list<ItemInput>(
    tx,
    sql`SELECT i.service_id::text AS "serviceId", i.sessions_included AS "sessionsIncluded"
      FROM service_package_items i
      JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
      WHERE i.package_id = ${id}::uuid
      ORDER BY lower(s.name), s.id`,
  );
  return { ...row, items };
}

/** The picker: active templates with at least one line and no archived service, in catalogue
 * order. Names, sessions, kind and validity only: no description or image. */
export async function listTemplates(tx: Tx): Promise<shared.CustomerPackageTemplate[]> {
  return list<shared.CustomerPackageTemplate>(
    tx,
    sql`SELECT p.id::text AS "id", p.name, p.reference_price_vnd::float8 AS "referencePriceVnd",
        p.kind, p.valid_days AS "validDays",
        (SELECT json_agg(json_build_object('serviceId', s.id::text, 'serviceName', s.name,
            'sessionsIncluded', i.sessions_included) ORDER BY lower(s.name), s.id)
          FROM service_package_items i
          JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
          WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id) AS items
      FROM service_packages p
      WHERE p.status = 'active'
        AND EXISTS (SELECT 1 FROM service_package_items i
          WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM service_package_items i
          JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
          WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id AND s.status <> 'active')
      ORDER BY p.sort_order, lower(p.name), p.id
      LIMIT ${shared.CUSTOMER_PACKAGE_TEMPLATE_LIST_MAX}`,
  );
}

const serviceSet = (items: readonly ItemInput[]) =>
  items
    .map((item) => item.serviceId)
    .sort()
    .join();

export async function insertPackage(
  tx: Tx,
  access: BillingWriteAccess,
  customerId: string,
  input: shared.CreateCustomerPackageBody,
): Promise<InsertPackageResult> {
  const kept = await resolveBillingCustomer(tx, access.customer, customerId);
  const branchId = input.branchId ?? null;
  await requireWritable(tx, access, kept, branchId);
  // S25-07: a template is copied as a snapshot; the own title, price and sessions win over it.
  let title = input.title;
  let referencePriceVnd = input.referencePriceVnd ?? null;
  let items = input.items;
  let catalogPackageId: string | null = null;
  let kind: shared.PackageKind = input.kind ?? 'sessions';
  let validDays = input.validDays ?? null;
  if (input.catalogPackageId !== undefined) {
    const template = await readTemplate(tx, input.catalogPackageId);
    if (template === null) throw scopedNotFound();
    if (template.items.length === 0) return refuse(CODES.PACKAGE_SERVICE_UNAVAILABLE);
    if (input.items !== undefined && serviceSet(input.items) !== serviceSet(template.items))
      return refuse('INVALID_INPUT');
    catalogPackageId = input.catalogPackageId;
    title = input.title ?? template.name;
    referencePriceVnd =
      input.referencePriceVnd !== undefined ? input.referencePriceVnd : template.referencePriceVnd;
    items = input.items ?? template.items;
    kind = template.kind;
    validDays = template.validDays;
  }
  if (title === undefined || items === undefined) return refuse('INVALID_INPUT');
  // A time package always expires validDays after the sale; no typed date replaces that.
  if (!linesFit(kind, items) || (kind === 'time' && input.expiresOn != null))
    return refuse('INVALID_INPUT');
  if (branchId !== null && !(await branchAvailable(tx, branchId)))
    return refuse(CODES.BRANCH_UNAVAILABLE);
  if (!(await servicesAvailable(tx, items))) return refuse(CODES.PACKAGE_SERVICE_UNAVAILABLE);
  // A typed date wins over the validity; the web sends null for an empty field.
  const expiresOn = input.expiresOn ?? (validDays ? await saleExpiry(tx, validDays) : null);
  if (expiresOn !== null && (await isPastInVietnam(tx, expiresOn)))
    return refuse('EXPIRES_ON_PAST');
  const packageId = uuidv7();
  await tx.execute(sql`INSERT INTO customer_packages
    (id, tenant_id, customer_id, title, catalog_package_id, branch_id, expires_on,
      reference_price_vnd, internal_note, created_by, kind, valid_days)
    VALUES (${packageId}, ${tenant}, ${kept}, ${title}, ${catalogPackageId}::uuid,
      ${branchId}::uuid, ${expiresOn}::date, ${referencePriceVnd}::bigint,
      ${input.internalNote ?? null}::text, ${access.customer.userId}, ${kind},
      ${validDays}::int)`);
  await insertItems(tx, packageId, items);
  return {
    ok: true,
    packageId,
    customerId: kept,
    itemCount: items.length,
    totalSessions: items.reduce((sum, item) => sum + (item.sessionsIncluded ?? 0), 0),
    catalogPackageId,
    kind,
    validDays,
  };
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
  catalogPackageId: string | null;
  kind: shared.PackageKind;
};

/** The package of this customer (or of a profile merged into it), locked; else the scoped 404. */
export async function lockOwnPackage(tx: Tx, kept: string, packageId: string): Promise<LockedRow> {
  if (!uuid.safeParse(packageId).success) throw scopedNotFound();
  return foundInScope(
    await list<LockedRow>(
      tx,
      sql`SELECT id, title, branch_id AS "branchId", expires_on::text AS "expiresOn",
          reference_price_vnd::text AS "referencePriceVnd", internal_note AS "internalNote",
          status, version, catalog_package_id AS "catalogPackageId", kind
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
  if (current.catalogPackageId !== null && (input.items?.length ?? 0) > shared.PACKAGE_ITEMS_MAX)
    return refuse('INVALID_INPUT');
  // S31-04: an expired package is never reopened: no new expiry and no new lines.
  if (current.status === 'expired' && next.expiresOn !== current.expiresOn)
    return refuse(CODES.PACKAGE_NOT_ACTIVE);
  // S31-03: the expiry of a time package is fixed by the sale; lines follow the kind.
  if (current.kind === 'time' && next.expiresOn !== current.expiresOn)
    return refuse('INVALID_INPUT');
  if (input.items !== undefined && !linesFit(current.kind, input.items))
    return refuse('INVALID_INPUT');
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
  if (current.status === 'expired' && newItems) return refuse(CODES.PACKAGE_NOT_ACTIVE);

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
  if (changed.items || changed.reference_price_vnd) {
    // S31-01: a package sold by line prices keeps its lines and price.
    const priced = await list(
      tx,
      sql`SELECT 1 AS one FROM customer_package_items
        WHERE package_id = ${current.id} AND price_vnd IS NOT NULL LIMIT 1`,
    );
    if (priced.length > 0) return refuse(CODES.PACKAGE_PRICED);
  }
  if (newBranch && next.branchId !== null) {
    // S30-01b: away from the branch of an open walk-in, its chosen line could not be charged.
    const pinnedElsewhere = await list(
      tx,
      sql`SELECT 1 AS one FROM appointments a
        JOIN customer_package_items i
          ON i.tenant_id = a.tenant_id AND i.id = a.customer_package_item_id
        WHERE i.package_id = ${current.id} AND a.branch_id <> ${next.branchId}::uuid
          AND a.status IN ('confirmed', 'checked_in', 'in_progress') LIMIT 1`,
    );
    if (pinnedElsewhere.length > 0) return refuse(CODES.PACKAGE_IN_USE);
  }
  if (newItems) {
    // Any usage row, a reversed one included, freezes the lines (items_guard trigger).
    const used = await list(
      tx,
      sql`SELECT 1 AS one FROM customer_package_usages WHERE package_id = ${current.id} LIMIT 1`,
    );
    if (used.length > 0) return refuse(CODES.PACKAGE_IN_USE);
    // S30-01b: an open walk-in keeps the line it will be charged on.
    const pinned = await list(
      tx,
      sql`SELECT 1 AS one FROM appointments a
        JOIN customer_package_items i
          ON i.tenant_id = a.tenant_id AND i.id = a.customer_package_item_id
        WHERE i.package_id = ${current.id}
          AND a.status IN ('confirmed', 'checked_in', 'in_progress') LIMIT 1`,
    );
    if (pinned.length > 0) return refuse(CODES.PACKAGE_IN_USE);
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
  if (current.status === 'cancelled' || current.status === 'expired')
    return refuse(CODES.PACKAGE_NOT_ACTIVE);
  if (current.version !== input.version) return refuse(CODES.VERSION_CONFLICT);
  await tx.execute(sql`UPDATE customer_packages SET status = 'cancelled',
      cancel_reason = ${input.reason}, version = version + 1, updated_at = now()
    WHERE id = ${current.id}`);
  return { ok: true, packageId: current.id, customerId: kept };
}

type ReadRow = Omit<LockedRow, 'referencePriceVnd' | 'catalogPackageId'> & {
  validDays: number | null;
  referencePriceVnd: string | null;
  branchName: string | null;
  cancelReason: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  vnToday: string;
  items: (Omit<shared.CustomerPackageItem, 'remaining'> & { expired: number; converted: number })[];
};

export type ManualUsageResult =
  | { ok: true; packageId: string; customerId: string; usageId: string; itemId: string }
  | { ok: false; code: UseRefusal | ReverseRefusal };

/** Packages of a customer already resolved in `customer.view`, newest first. One statement, so
 * the header and the lines come from the same snapshot. `filter` narrows after the lineage
 * condition. No package-branch check (permissions.md §7.12). */
async function selectPackages(
  tx: Tx,
  kept: string,
  filter: SQL,
  limit: number,
): Promise<shared.CustomerPackage[]> {
  const rows = await list<ReadRow>(
    tx,
    sql`SELECT p.id, p.title, p.kind, p.valid_days AS "validDays",
        p.branch_id AS "branchId", b.name AS "branchName",
        p.expires_on::text AS "expiresOn",
        p.reference_price_vnd::text AS "referencePriceVnd", p.internal_note AS "internalNote",
        p.status, p.cancel_reason AS "cancelReason", p.version, p.created_by AS "createdBy",
        author.full_name AS "createdByName",
        to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
        (clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS "vnToday",
        (SELECT coalesce(json_agg(json_build_object('id', i.id, 'serviceId', i.service_id,
            'serviceName', s.name, 'sessionsIncluded', i.sessions_included,
            'used', ${usedSessionsSql(sql`i.id`)}, 'expired', ${expiredSessionsSql(sql`i.id`)},
            'converted', ${convertedSessionsSql(sql`i.id`)}, 'priceVnd', i.price_vnd) ORDER BY i.created_at, i.id), '[]'::json)
          FROM customer_package_items i
          JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
          WHERE i.tenant_id = p.tenant_id AND i.package_id = p.id) AS items
      FROM customer_packages p
      LEFT JOIN branches b ON b.tenant_id = p.tenant_id AND b.id = p.branch_id
      LEFT JOIN users author ON author.tenant_id = p.tenant_id AND author.id = p.created_by
      WHERE p.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})
        AND (${filter})
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT ${limit}`,
  );
  return rows.map((row) => {
    const { vnToday, items, referencePriceVnd, ...header } = row;
    return {
      ...header,
      referencePriceVnd: referencePriceVnd === null ? null : shared.vndFromText(referencePriceVnd),
      ...shared.summarizeCustomerPackage({
        kind: header.kind,
        status: header.status,
        expiresOn: header.expiresOn,
        vnToday,
        items,
      }),
      items: items.map(({ expired, converted, ...item }) => ({
        ...item,
        remaining:
          item.sessionsIncluded === null
            ? null
            : item.sessionsIncluded - item.used - expired - converted,
      })),
    };
  });
}

async function loadPackage(
  tx: Tx,
  kept: string,
  packageId: string,
): Promise<shared.CustomerPackage> {
  if (!uuid.safeParse(packageId).success) throw scopedNotFound();
  return foundInScope(await selectPackages(tx, kept, sql`p.id = ${packageId}`, 1));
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

const afterCursor = (column: SQL, idColumn: SQL, after: BillingListQuery['after']) =>
  after ? sql`AND (${column}, ${idColumn}) < (${after.at}::timestamptz, ${after.id}::uuid)` : sql``;

/** Newest first, cancelled included; a merged id is followed one step. */
export async function listPackages(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
  query: BillingListQuery,
): Promise<{ items: shared.CustomerPackage[]; nextCursor: string | null }> {
  const kept = await resolveBillingCustomer(tx, access, customerId);
  const rows = await selectPackages(
    tx,
    kept,
    sql`true ${afterCursor(sql`p.created_at`, sql`p.id`, query.after)}`,
    query.limit + 1,
  );
  const items = rows.slice(0, query.limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}

type UsageRow = Omit<shared.CustomerPackageUsage, 'balanceVnd'> & { balanceVnd: string | null };

/** Usages of one package of the customer, newest first (uses, reversals, expiry and conversion rows). */
export async function listUsages(
  tx: Tx,
  access: CustomerAccess,
  customerId: string,
  packageId: string,
  query: BillingListQuery,
): Promise<{ items: shared.CustomerPackageUsage[]; nextCursor: string | null }> {
  const kept = await resolveBillingCustomer(tx, access, customerId);
  if (!uuid.safeParse(packageId).success) throw scopedNotFound();
  foundInScope(
    await list<{ id: string }>(
      tx,
      sql`SELECT id FROM customer_packages WHERE id = ${packageId}
        AND customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})`,
    ),
  );
  const rows = await list<UsageRow>(
    tx,
    sql`SELECT u.id, u.package_item_id AS "itemId", s.name AS "serviceName", u.kind,
        u.sessions,
        CASE WHEN u.kind = 'conversion' THEN coalesce(g.amount_vnd, 0)::text END AS "balanceVnd",
        u.appointment_id AS "appointmentId",
        u.reverses_usage_id AS "reversesUsageId",
        EXISTS (SELECT 1 FROM customer_package_usages r
          WHERE r.tenant_id = u.tenant_id AND r.reverses_usage_id = u.id) AS "reversed",
        u.reason, u.actor_user_id AS "actorUserId", actor.full_name AS "actorName",
        to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
      FROM customer_package_usages u
      JOIN customer_package_items i ON i.tenant_id = u.tenant_id AND i.id = u.package_item_id
      JOIN services s ON s.tenant_id = i.tenant_id AND s.id = i.service_id
      LEFT JOIN users actor ON actor.tenant_id = u.tenant_id AND actor.id = u.actor_user_id
      LEFT JOIN customer_payments g ON g.tenant_id = u.tenant_id AND g.id = u.grant_id
      WHERE u.tenant_id = ${tenant} AND u.package_id = ${packageId}
        ${afterCursor(sql`u.created_at`, sql`u.id`, query.after)}
      ORDER BY u.created_at DESC, u.id DESC
      LIMIT ${query.limit + 1}`,
  );
  const items = rows.slice(0, query.limit).map((row) => ({
    ...row,
    balanceVnd: row.balanceVnd === null ? null : shared.vndFromText(row.balanceVnd),
  }));
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      rows.length > query.limit && last ? encodeBillingCursor(last.createdAt, last.id) : null,
  };
}

/** One manual session of a line of the package. */
export async function useManual(
  tx: Tx,
  access: BillingWriteAccess,
  customerId: string,
  packageId: string,
  input: { itemId: string; reason: string },
): Promise<ManualUsageResult> {
  const kept = await resolveBillingCustomer(tx, access.customer, customerId);
  const current = await lockOwnPackage(tx, kept, packageId);
  await requireWritable(tx, access, kept, current.branchId);
  const result = await useSession(tx, {
    packageId: current.id,
    itemId: input.itemId,
    reason: input.reason,
    actorUserId: access.customer.userId,
  });
  return result.ok
    ? {
        ok: true,
        packageId: current.id,
        customerId: kept,
        usageId: result.usageId,
        itemId: result.itemId,
      }
    : result;
}

/** Gives back the session of one usage with a reversal row. */
export async function reverseManual(
  tx: Tx,
  access: BillingWriteAccess,
  customerId: string,
  packageId: string,
  usageId: string,
  input: { reason: string },
): Promise<ManualUsageResult> {
  const kept = await resolveBillingCustomer(tx, access.customer, customerId);
  const current = await lockOwnPackage(tx, kept, packageId);
  await requireWritable(tx, access, kept, current.branchId);
  const result = await reverseUsage(tx, {
    packageId: current.id,
    usageId,
    reason: input.reason,
    actorUserId: access.customer.userId,
  });
  return result.ok
    ? {
        ok: true,
        packageId: current.id,
        customerId: kept,
        usageId: result.usageId,
        itemId: result.itemId,
      }
    : result;
}
