// S3-10c; US-CUS-03; brainstorm §3 items 8-11; CLAUDE.md invariants 1, 2, 8. Tag catalogue,
// custom field definitions and tag assignment inside the caller's withTenant (RLS). Writes name
// only the granted columns (migration 0045). Limits are counted under a per-tenant advisory lock
// (khuôn quick-replies.repository.ts), never a lock on `tenants` (erd.md lock order).
import type { CustomerFieldType, CustomerTagDef, Scope } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { foundInScope, scopedNotFound, scopePredicate } from '../rbac/scope-sql.js';
import {
  CUSTOMER_RESOURCE,
  type CustomerAccess,
  customerScopeWhere,
  notMerged,
} from './customer-scope.js';

export type TagDefRow = CustomerTagDef;
export type FieldDefRow = {
  id: string;
  key: string;
  label: string;
  type: CustomerFieldType;
  options: string[] | null;
  sortOrder: number;
  archived: boolean;
  version: number;
};
export const TAG_NAME_KEY = 'customer_tag_defs_name_key';
export const FIELD_KEY_KEY = 'customer_field_defs_key';
const isUuid = (id: string) => z.uuid().safeParse(id).success;
const TAG_COLUMNS = sql`id::text AS "id", name, color, archived_at IS NOT NULL AS "archived",
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
const FIELD_COLUMNS = sql`id::text AS "id", key, label, type, options, sort_order AS "sortOrder",
  archived_at IS NOT NULL AS "archived", version`;
const rowsOf = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) =>
  (await tx.execute<T>(query)).rows;
/** archived true sets the mark (kept when already set), false clears it, undefined keeps it. */
const archivedAt = (archived: boolean | undefined) =>
  archived === undefined
    ? sql`archived_at`
    : archived
      ? sql`coalesce(archived_at, now())`
      : sql`NULL::timestamptz`;

/** True when `error` (or a driver cause, at most 5 levels) violates the unique `constraint`. */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as { code?: string; constraint?: string; cause?: unknown };
    if (x.code === '23505' && x.constraint === constraint) return true;
    e = x.cause;
  }
  return false;
}

const lockTenant = (tx: Tx, name: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(
    hashtextextended(${name} || current_setting('app.tenant_id'), 0))`);
/** Serializes tag creates of one tenant until commit. */
export const lockTenantCustomerTags = (tx: Tx) => lockTenant(tx, 'customer_tag_defs:');
/** Serializes field definition creates of one tenant until commit. */
export const lockTenantCustomerFields = (tx: Tx) => lockTenant(tx, 'customer_field_defs:');

const countOf = async (tx: Tx, query: SQL) => (await rowsOf<{ n: number }>(tx, query))[0]!.n;
export const countTagDefs = (tx: Tx) =>
  countOf(tx, sql`SELECT count(*)::int AS "n" FROM customer_tag_defs`);
export const countFieldDefs = (tx: Tx) =>
  countOf(tx, sql`SELECT count(*)::int AS "n" FROM customer_field_defs`);

export const listTagDefs = (tx: Tx) =>
  rowsOf<TagDefRow>(tx, sql`SELECT ${TAG_COLUMNS} FROM customer_tag_defs ORDER BY lower(name), id`);
export const listFieldDefs = (tx: Tx) =>
  rowsOf<FieldDefRow>(
    tx,
    sql`SELECT ${FIELD_COLUMNS} FROM customer_field_defs ORDER BY sort_order, key`,
  );

/** undefined: missing, another tenant's (RLS) or not a uuid. `lock`: 'update' (a PATCH must not
 * overwrite a concurrent one) or 'share' (an attach must not race an archive). */
export async function findTagDef(
  tx: Tx,
  id: string,
  lock?: 'update' | 'share',
): Promise<TagDefRow | undefined> {
  if (!isUuid(id)) return undefined;
  const suffix = lock === 'update' ? sql` FOR UPDATE` : lock === 'share' ? sql` FOR SHARE` : sql``;
  return (
    await rowsOf<TagDefRow>(
      tx,
      sql`SELECT ${TAG_COLUMNS} FROM customer_tag_defs WHERE id = ${id}::uuid${suffix}`,
    )
  )[0];
}
export async function findFieldDef(tx: Tx, id: string): Promise<FieldDefRow | undefined> {
  if (!isUuid(id)) return undefined;
  return (
    await rowsOf<FieldDefRow>(
      tx,
      sql`SELECT ${FIELD_COLUMNS} FROM customer_field_defs WHERE id = ${id}::uuid`,
    )
  )[0];
}

export async function insertTagDef(tx: Tx, input: { name: string; color: string }) {
  return (
    await rowsOf<TagDefRow>(
      tx,
      sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${input.name}, ${input.color})
    RETURNING ${TAG_COLUMNS}`,
    )
  )[0]!;
}
export async function updateTagDef(
  tx: Tx,
  id: string,
  next: { name: string; color: string; archived?: boolean },
): Promise<TagDefRow | undefined> {
  return (
    await rowsOf<TagDefRow>(
      tx,
      sql`UPDATE customer_tag_defs SET name = ${next.name}, color = ${next.color},
      archived_at = ${archivedAt(next.archived)}, updated_at = now()
    WHERE id = ${id}::uuid RETURNING ${TAG_COLUMNS}`,
    )
  )[0];
}

export async function insertFieldDef(
  tx: Tx,
  input: { key: string; label: string; type: string; options: string[] | null; sortOrder: number },
) {
  const options = input.options === null ? null : JSON.stringify(input.options);
  return (
    await rowsOf<FieldDefRow>(
      tx,
      sql`INSERT INTO customer_field_defs (id, tenant_id, key, label, type, options, sort_order)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${input.key},
      ${input.label}, ${input.type}, ${options}::jsonb, ${input.sortOrder})
    RETURNING ${FIELD_COLUMNS}`,
    )
  )[0]!;
}
/** undefined: `version` is no longer the stored one (or the row is gone). */
export async function updateFieldDef(
  tx: Tx,
  id: string,
  version: number,
  next: { label: string; options: string[] | null; sortOrder: number; archived?: boolean },
): Promise<FieldDefRow | undefined> {
  const options = next.options === null ? null : JSON.stringify(next.options);
  return (
    await rowsOf<FieldDefRow>(
      tx,
      sql`UPDATE customer_field_defs SET label = ${next.label}, options = ${options}::jsonb,
      sort_order = ${next.sortOrder}, archived_at = ${archivedAt(next.archived)},
      version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid AND version = ${version} RETURNING ${FIELD_COLUMNS}`,
    )
  )[0];
}

/** The customer, in customer.view AND customer.edit and not merged, locked like a profile edit
 * (FOR NO KEY UPDATE: no conflict with the FK KEY SHARE of ingest). Any miss: 404. */
export async function findEditableCustomer(
  tx: Tx,
  access: CustomerAccess,
  edit: Scope,
  id: string,
): Promise<string> {
  if (!isUuid(id)) throw scopedNotFound();
  const editable = scopePredicate(CUSTOMER_RESOURCE, { userId: access.userId, scope: edit });
  const rows = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT customers.id::text AS "id" FROM customers WHERE customers.id = ${id}::uuid
      AND ${notMerged} AND ${customerScopeWhere(access)} AND ${editable} FOR NO KEY UPDATE`,
  );
  return foundInScope(rows).id;
}

/** True when the tag was not attached yet (idempotent). */
export async function attachTag(tx: Tx, customerId: string, tagId: string, userId: string) {
  const rows = await rowsOf(
    tx,
    sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    VALUES (current_setting('app.tenant_id')::uuid, ${customerId}::uuid, ${tagId}::uuid,
      ${userId}::uuid)
    ON CONFLICT DO NOTHING RETURNING 1 AS "one"`,
  );
  return rows.length > 0;
}
/** True when the tag was attached. */
export async function detachTag(tx: Tx, customerId: string, tagId: string) {
  const rows = await rowsOf(
    tx,
    sql`DELETE FROM customer_tags WHERE customer_id = ${customerId}::uuid AND tag_id = ${tagId}::uuid
    RETURNING 1 AS "one"`,
  );
  return rows.length > 0;
}
