// S3-10d; US-CUS-02/03; brainstorm §3 items 12-13; CLAUDE.md invariants 1, 2, 3, 6, 7. Profile
// edit and manual creation inside the caller's withTenant (RLS underneath, never opens one).
// Explicit SQL naming only granted columns (customers UPDATE: migration 0044; customer_assignees
// INSERT and customer_assignee_events INSERT columns: 0042). The primary branch is written only on
// INSERT, never changed here; one customer at a time (no list import).
import type { Scope } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import type { CUSTOMER_UPDATED_FIELDS } from '../audit/audit-entry.js';
import { writeCustomerCreatedEvent } from './customer-events.js';

type Column = (typeof CUSTOMER_UPDATED_FIELDS)[number];
type Gender = 'male' | 'female' | 'other' | 'unknown';
/** The editable values of a locked customer row (custom_fields as stored). */
export interface EditableRow {
  version: number;
  full_name: string | null;
  customer_code: string | null;
  birth_date: string | null;
  gender: Gender;
  address: string | null;
  tier: 'new' | 'loyal' | 'vip';
  stage: 'consulting' | 'booked' | 'in_treatment' | 'dormant';
  custom_fields: Record<string, unknown>;
}
/** Only the columns that change; custom_fields as keys to set and keys to remove. */
export type CustomerPatch = Partial<Omit<EditableRow, 'version' | 'custom_fields'>> & {
  custom_fields?: { set: Record<string, string | number | boolean>; unset: string[] };
};

/** True when `error` (or a driver cause, at most 5 levels) has SQLSTATE `code` on `constraint`. */
function violates(error: unknown, code: string, constraint: string): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as { code?: string; constraint?: string; cause?: unknown };
    if (x.code === code && x.constraint === constraint) return true;
    e = x.cause;
  }
  return false;
}
/** The phone already belongs to a customer of this tenant (unique blind index). */
export const isPhoneTaken = (error: unknown) =>
  violates(error, '23505', 'customer_identities_phone_key');
/** The merged custom_fields are over the 16 KB CHECK. */
export const isCustomFieldsTooLarge = (error: unknown) =>
  violates(error, '23514', 'customers_custom_fields_size');

/** The editable values of `id`; the caller has locked the row (findEditableCustomer). */
export async function findEditableRow(tx: Tx, id: string): Promise<EditableRow | undefined> {
  const { rows } = await tx.execute<EditableRow & Record<string, unknown>>(sql`SELECT version,
      full_name, customer_code, to_char(birth_date, 'YYYY-MM-DD') AS birth_date, gender, address, tier, stage,
      custom_fields
    FROM customers WHERE id = ${id}::uuid`);
  return rows[0];
}

/** false: `version` is no longer the stored one (nothing written). */
export async function updateCustomer(
  tx: Tx,
  id: string,
  version: number,
  patch: CustomerPatch,
  options: { keepProvisional?: boolean } = {},
): Promise<boolean> {
  const sets: SQL[] = [];
  const plain: Exclude<Column, 'custom_fields' | 'birth_date'>[] = [
    'full_name',
    'customer_code',
    'gender',
    'address',
    'tier',
    'stage',
  ];
  for (const column of plain)
    if (patch[column] !== undefined) sets.push(sql`${sql.identifier(column)} = ${patch[column]}`);
  if (patch.birth_date !== undefined) sets.push(sql`birth_date = ${patch.birth_date}::date`);
  if (patch.custom_fields !== undefined) {
    const { set, unset } = patch.custom_fields;
    sets.push(sql`custom_fields = (custom_fields || ${JSON.stringify(set)}::jsonb)
      - ${sql.param(unset)}::text[]`);
  }
  // S15-14 (A17): a staff edit makes an ingest-created provisional profile a real one.
  // A list import keeps it: a filled profile is no new customer for campaigns.
  if (options.keepProvisional !== true) sets.push(sql`provisional = false`);
  sets.push(sql`version = version + 1`, sql`updated_at = now()`);
  const { rows } = await tx.execute(sql`UPDATE customers SET ${sql.join(sets, sql`, `)}
    WHERE id = ${id}::uuid AND version = ${version} RETURNING id`);
  return rows.length === 1;
}

/**
 * The branch is active (RLS: of this tenant) and the caller's customer.edit covers it: `all`, a
 * branch of the scope, or `assigned` with a role at that branch or chain-wide.
 */
export async function branchCoveredForCreate(
  tx: Tx,
  userId: string,
  edit: Scope,
  branchId: string,
): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM branches b
    WHERE b.id = ${branchId}::uuid AND b.status = 'active' AND (${edit.all}::boolean
      OR b.id = ANY(${sql.param([...edit.branchIds])}::uuid[])
      OR (${edit.assigned}::boolean AND EXISTS (SELECT 1 FROM user_branch_roles r
        WHERE r.tenant_id = b.tenant_id AND r.user_id = ${userId}::uuid
          AND (r.branch_id = b.id OR r.branch_id IS NULL))))`);
  return rows.length > 0;
}

/** A manual customer (display_name null: it is the Zalo name); returns its id. */
export async function insertManualCustomer(
  tx: Tx,
  row: {
    fullName: string;
    customerCode?: string | null;
    gender: Gender | undefined;
    birthDate: string | null | undefined;
    address: string | null | undefined;
  },
): Promise<string> {
  const id = uuidv7();
  // S15-06 (ADR 0003 M19): customers have no branch; the column was dropped in S15-07f.
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name, customer_code, gender, birth_date,
      address)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, 'manual', ${row.fullName}, ${row.customerCode ?? null}, ${row.gender ?? 'unknown'}, ${row.birthDate ?? null}::date,
      ${row.address ?? null})`);
  await writeCustomerCreatedEvent(tx, { customerId: id, source: 'manual' });
  return id;
}

/** The customer's phone identity: E.164 value and its 32-byte blind index. */
export async function insertPhoneIdentity(
  tx: Tx,
  input: { customerId: string; e164: string; bidx: Buffer },
): Promise<void> {
  await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value,
      value_bidx)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${input.customerId}::uuid,
      'phone', ${input.e164}, ${input.bidx})`);
}
