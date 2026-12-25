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
import { conversationNotBlockedSql } from '../../channel/blocked-contacts.js';
import { CONVERSATION_VIEW } from '../../chat/conversation-scope.js';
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

export type ConversationForCode = {
  readonly customerId: string | null;
  readonly threadType: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly kind: string;
  readonly lifecycle: string;
  readonly desiredState: string;
  readonly sessionState: string;
};

/**
 * The conversation `id` inside the caller's chat.send scope (S24-03a3): a malformed id, another
 * tenant and an out-of-scope conversation are one `undefined`/404. Carries the delivery account.
 */
export async function conversationForCode(
  tx: Tx,
  userId: string,
  send: Scope,
  id: string,
): Promise<ConversationForCode | undefined> {
  if (!isUuid(id)) throw scopedNotFound();
  const { rows } = await tx.execute<ConversationForCode>(sql`
    SELECT conversations.customer_id::text AS "customerId",
      conversations.thread_type AS "threadType", conversations.thread_id AS "threadId",
      conversations.channel_account_id::text AS "accountId", a.kind,
      a.lifecycle, a.desired_state AS "desiredState", a.session_state AS "sessionState"
    FROM conversations
    JOIN channel_accounts a
      ON a.tenant_id = conversations.tenant_id AND a.id = conversations.channel_account_id
    WHERE conversations.tenant_id = ${TENANT}
      AND conversations.id = ${id}::uuid
      AND ${scopePredicate(CONVERSATION_VIEW, { userId, scope: send })}
      AND ${conversationNotBlockedSql()}`);
  return rows[0];
}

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

/** Serialises counter-code issuing of one tenant (the tenant-wide hourly limit) until commit. */
export async function lockTenantIssuers(tx: Tx, tenantId: string): Promise<void> {
  const key = `portal_code_tenant:${tenantId}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Counter codes of the tenant in the last hour; `sec` = seconds until the oldest passes 1 hour. */
export async function tenantCounterCodes(
  tx: Tx,
): Promise<{ readonly n: number; readonly sec: number | null }> {
  const { rows } = await tx.execute<{ n: number; sec: number | null }>(sql`
    SELECT count(*)::int AS n,
      ceil(extract(epoch FROM (min(created_at) + interval '1 hour' - now())))::int AS sec
    FROM customer_verification_codes
    WHERE tenant_id = ${TENANT} AND source = 'counter'
      AND created_at > now() - interval '1 hour'`);
  return rows[0] ?? { n: 0, sec: null };
}

/** Seconds until the customer may be sent a new counter code (live codes' `resend_after`), or null. */
export async function resendWaitSeconds(tx: Tx, customerId: string): Promise<number | null> {
  const { rows } = await tx.execute<{ sec: number | null }>(sql`
    SELECT ceil(extract(epoch FROM (max(resend_after) - now())))::int AS sec
    FROM customer_verification_codes
    WHERE tenant_id = ${TENANT} AND source = 'counter' AND customer_id = ${customerId}::uuid
      AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()
      AND resend_after > now()`);
  const sec = rows[0]?.sec;
  return sec === null || sec === undefined ? null : sec;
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
