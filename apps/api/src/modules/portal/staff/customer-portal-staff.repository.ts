// S11-06a: staff portal administration for one customer (CLAUDE.md invariants 1, 2, 7, 8). Raw SQL
// in the caller's withTenant transaction; every statement filters the tenant of that transaction as
// well as RLS. Reads return ids, timing and stored bindings only: never a decrypted phone.
import type { Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../../../platform/db/index.js';
import { isUuid } from '../../booking/booking-access.js';
import {
  CUSTOMER_RESOURCE,
  type CustomerAccess,
  customerScopeWhere,
  notMerged,
} from '../../customer/customer-scope.js';
import { scopePredicate, scopedNotFound } from '../../rbac/scope-sql.js';

const TENANT = sql`current_setting('app.tenant_id')::uuid`;

export type CustomerPhoneRow = {
  readonly identityId: string;
  readonly e164: string;
  readonly bidx: Buffer;
};

export type CustomerAccountRow = {
  readonly id: string;
  readonly customerId: string;
};

export type CustomerPortalStatusRow = {
  readonly hasAccount: boolean;
  readonly last: Date | null;
  readonly live: number;
};

export type RecentCounterCodes = {
  readonly byUser: number;
  readonly byCustomer: number;
  readonly secUser: number | null;
  readonly secCustomer: number | null;
};

/**
 * The customer `id` inside customer.view (and, for a staff POST, inside the invite scope as well):
 * a malformed id, a missing/merged row, another tenant and an out-of-scope row are one 404.
 */
export async function assertInScope(
  tx: Tx,
  access: CustomerAccess,
  invite: Scope | undefined,
  id: string,
): Promise<string> {
  if (!isUuid(id)) throw scopedNotFound();
  const invited =
    invite === undefined
      ? sql``
      : sql`AND ${scopePredicate(CUSTOMER_RESOURCE, { userId: access.userId, scope: invite })}`;
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT customers.id FROM customers
    WHERE customers.tenant_id = ${TENANT}
      AND customers.id = ${id}::uuid
      AND ${notMerged}
      AND ${customerScopeWhere(access)}
      ${invited}`);
  const row = rows[0];
  if (row === undefined) throw scopedNotFound();
  return row.id;
}

export async function phonesOf(tx: Tx, id: string): Promise<CustomerPhoneRow[]> {
  const { rows } = await tx.execute<CustomerPhoneRow>(sql`
    SELECT i.id AS "identityId", i.value AS e164, i.value_bidx AS bidx
    FROM customer_identities i
    WHERE i.tenant_id = ${TENANT} AND i.customer_id = ${id}::uuid AND i.kind = 'phone'
    ORDER BY i.created_at, i.id LIMIT 20`);
  return rows;
}

export async function accountOfPhone(
  tx: Tx,
  bidx: Buffer,
): Promise<CustomerAccountRow | undefined> {
  const { rows } = await tx.execute<CustomerAccountRow>(sql`
    SELECT id, customer_id AS "customerId" FROM customer_accounts
    WHERE tenant_id = ${TENANT} AND phone_bidx = ${bidx}
    LIMIT 1`);
  return rows[0];
}

export async function statusOf(tx: Tx, id: string): Promise<CustomerPortalStatusRow> {
  const { rows } = await tx.execute<{
    hasAccount: boolean;
    last: Date | string | null;
    live: number;
  }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM customer_accounts a
        WHERE a.tenant_id = ${TENANT} AND a.customer_id = ${id}::uuid) AS "hasAccount",
      max(s.created_at) AS last,
      (count(*) FILTER (WHERE s.revoked_at IS NULL AND s.expires_at > now()))::int AS live
    FROM customer_sessions s
    JOIN customer_accounts a ON a.tenant_id = s.tenant_id AND a.id = s.customer_account_id
    WHERE s.tenant_id = ${TENANT} AND a.customer_id = ${id}::uuid`);
  const row = rows[0];
  return {
    hasAccount: row?.hasAccount === true,
    last: row?.last === null || row?.last === undefined ? null : new Date(row.last),
    live: row?.live ?? 0,
  };
}

/** Serialises issuing per staff user, then per customer, until the transaction ends. */
export async function lockIssuers(
  tx: Tx,
  tenantId: string,
  userId: string,
  customerId: string,
): Promise<void> {
  for (const key of [
    `portal_code_user:${tenantId}:${userId}`,
    `portal_code_customer:${tenantId}:${customerId}`,
  ]) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

export async function recentCounterCodes(
  tx: Tx,
  userId: string,
  customerId: string,
): Promise<RecentCounterCodes> {
  const { rows } = await tx.execute<RecentCounterCodes>(sql`
    SELECT
      (count(*) FILTER (WHERE issued_by = ${userId}::uuid))::int AS "byUser",
      (count(*) FILTER (WHERE customer_id = ${customerId}::uuid))::int AS "byCustomer",
      ceil(extract(epoch FROM (
        min(created_at) FILTER (WHERE issued_by = ${userId}::uuid) + interval '1 hour' - now()
      )))::int AS "secUser",
      ceil(extract(epoch FROM (
        min(created_at) FILTER (WHERE customer_id = ${customerId}::uuid) + interval '1 hour' - now()
      )))::int AS "secCustomer"
    FROM customer_verification_codes
    WHERE tenant_id = ${TENANT} AND source = 'counter'
      AND created_at > now() - interval '1 hour'
      AND (issued_by = ${userId}::uuid OR customer_id = ${customerId}::uuid)`);
  return rows[0] ?? { byUser: 0, byCustomer: 0, secUser: null, secCustomer: null };
}

export async function codeExpiry(tx: Tx, codeId: string): Promise<Date | undefined> {
  const { rows } = await tx.execute<{ expiresAt: Date | string }>(sql`
    SELECT expires_at AS "expiresAt" FROM customer_verification_codes
    WHERE tenant_id = ${TENANT} AND id = ${codeId}::uuid`);
  const value = rows[0]?.expiresAt;
  return value === null || value === undefined ? undefined : new Date(value);
}
