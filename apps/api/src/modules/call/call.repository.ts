// S36-02b: calls, read and written under withTenant (RLS). Staff reads always carry callScopeWhere;
// customer reads always carry the customer's lineage (a merge leaves calls on the old profile). Every
// change is a conditional UPDATE on the current status, so two staff answering at once end with
// exactly one winner. `calls` and `customers` are never aliased: the scope helpers name them.
import {
  CALL_RING_SECONDS,
  type CallDirection,
  type CallStatus,
  type CustomerCall,
  customerCallSchema,
  customerListName,
  type EffectivePermissions,
  maskPhonesInText,
  type Scope,
  scopeOf,
  type StaffCall,
  staffCallSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { enqueue } from '../../platform/queue/index.js';
import { type SendAccess, sendScopeWhere } from '../chat/conversation-scope.js';
import { customerLineage } from '../customer/customer-merge.repository.js';
import { customerAccessOf, customerScopeWhere } from '../customer/customer-scope.js';
import { scopePredicate } from '../rbac/scope-sql.js';
import { writeCallChanged } from './call-events.js';
import { callScopeWhere } from './call-scope.js';

/** An answered call older than this counts as left open by two closed browsers. Nothing ends it on
 * time: it is ended only when that customer next gets a new call (expireCustomerCalls). */
const ACTIVE_MAX_MINUTES = 60;
/** Still within the ring time; a ringing call past it is missed, whether or not the job ran yet. */
const FRESH = sql`calls.created_at > now() - make_interval(secs => ${CALL_RING_SECONDS})`;

const isUuid = (id: string) => z.uuid().safeParse(id).success;
const utc = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const columns = sql`calls.id::text AS "id", calls.branch_id::text AS "branchId", calls.direction,
  calls.status, ${utc(sql`calls.created_at`)} AS "createdAt",
  ${utc(sql`calls.answered_at`)} AS "answeredAt"`;
const ofCustomer = (customerId: string) =>
  sql`calls.customer_id = ANY(${customerLineage(sql`${customerId}::uuid`)})`;

type StaffRow = CustomerCall & {
  staffUserId: string | null;
  customerId: string;
  fullName: string | null;
  displayName: string | null;
  nickname: string | null;
  customerCode: string | null;
  canView: boolean;
};

/** The name is always masked; the id and the code only inside the reader's customer.view. */
function toStaffCall(row: StaffRow): StaffCall {
  const showCode = row.canView && !row.nickname?.trim();
  return staffCallSchema.parse({
    id: row.id,
    branchId: row.branchId,
    direction: row.direction,
    status: row.status,
    createdAt: row.createdAt,
    answeredAt: row.answeredAt,
    staffUserId: row.staffUserId,
    customerId: row.canView ? row.customerId : null,
    customerName: customerListName(row, maskPhonesInText).baseName,
    customerCode: showCode ? row.customerCode : null,
  });
}

async function selectStaffCalls(
  tx: Tx,
  effective: EffectivePermissions,
  userId: string,
  where: SQL,
): Promise<StaffCall[]> {
  const canView =
    scopeOf(effective, 'customer.view') === undefined
      ? sql`false`
      : customerScopeWhere(customerAccessOf(effective, userId));
  const { rows } = await tx.execute<StaffRow>(sql`SELECT ${columns},
      calls.staff_user_id::text AS "staffUserId", customers.id::text AS "customerId",
      customers.full_name AS "fullName", customers.display_name AS "displayName",
      customers.nickname, customers.customer_code AS "customerCode", ${canView} AS "canView"
    FROM calls
    JOIN customers o ON o.id = calls.customer_id
    JOIN customers ON customers.id = COALESCE(o.merged_into_id, o.id)
    WHERE (${where}) AND ${callScopeWhere(effective, userId)}
    ORDER BY calls.created_at, calls.id LIMIT 50`);
  return rows.map(toStaffCall);
}

/** What rings for the user now, and the call they placed or answered. */
export const listStaffCalls = (tx: Tx, effective: EffectivePermissions, userId: string) =>
  selectStaffCalls(
    tx,
    effective,
    userId,
    sql`(calls.status = 'ringing' AND calls.direction = 'inbound' AND ${FRESH})
      OR (calls.staff_user_id = ${userId}::uuid
        AND (calls.status = 'active' OR (calls.status = 'ringing' AND ${FRESH})))`,
  );

/** The call in the user's call.answer scope; undefined when missing, outside it or foreign. */
export async function findStaffCall(
  tx: Tx,
  effective: EffectivePermissions,
  userId: string,
  id: string,
): Promise<StaffCall | undefined> {
  if (!isUuid(id)) return undefined;
  return (await selectStaffCalls(tx, effective, userId, sql`calls.id = ${id}::uuid`))[0];
}

async function selectCustomerCalls(
  tx: Tx,
  customerId: string,
  where: SQL,
): Promise<CustomerCall[]> {
  const { rows } = await tx.execute<CustomerCall>(sql`SELECT ${columns} FROM calls
    WHERE ${ofCustomer(customerId)} AND (${where})
    ORDER BY calls.created_at DESC, calls.id DESC`);
  return rows.map((row) => customerCallSchema.parse(row));
}

export async function findCustomerCall(
  tx: Tx,
  customerId: string,
  id: string,
): Promise<CustomerCall | undefined> {
  if (!isUuid(id)) return undefined;
  return (await selectCustomerCalls(tx, customerId, sql`calls.id = ${id}::uuid`))[0];
}

/** Newest first. More than one only after a merge: each profile may have kept its own open call. */
export const customerOpenCalls = (tx: Tx, customerId: string) =>
  selectCustomerCalls(
    tx,
    customerId,
    sql`calls.status = 'active' OR (calls.status = 'ringing' AND ${FRESH})`,
  );

export const customerOpenCall = async (
  tx: Tx,
  customerId: string,
): Promise<CustomerCall | undefined> => (await customerOpenCalls(tx, customerId))[0];

/** One open call per customer: serialises the two ways of creating one. */
export async function lockCustomerCalls(tx: Tx, customerId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(
    hashtextextended(current_setting('app.tenant_id') || ':call:' || ${customerId}::text, 0))`);
}

export async function recentInboundCount(tx: Tx, customerId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM calls
    WHERE ${ofCustomer(customerId)} AND calls.direction = 'inbound'
      AND calls.created_at > now() - interval '5 minutes'`);
  return rows[0]?.n ?? 0;
}

/** ringing → missed once the ring time is over; false when there was nothing to expire. */
export async function expireRinging(tx: Tx, callId: string): Promise<boolean> {
  const { rows } = await tx.execute(sql`UPDATE calls
    SET status = 'missed', ended_at = now(), updated_at = now()
    WHERE calls.id = ${callId}::uuid AND calls.status = 'ringing' AND NOT (${FRESH})
    RETURNING calls.id`);
  if (rows.length === 0) return false;
  await writeCallChanged(tx, callId, 'missed');
  return true;
}

/** Closes this customer's calls nobody will close. Only after lockCustomerCalls. */
export async function expireCustomerCalls(tx: Tx, customerId: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string; status: CallStatus }>(sql`UPDATE calls
    SET status = CASE WHEN calls.status = 'ringing' THEN 'missed' ELSE 'ended' END,
      ended_at = now(), updated_at = now()
    WHERE ${ofCustomer(customerId)} AND ((calls.status = 'ringing' AND NOT (${FRESH}))
      OR (calls.status = 'active'
        AND calls.answered_at < now() - make_interval(mins => ${ACTIVE_MAX_MINUTES})))
    RETURNING calls.id::text AS "id", calls.status`);
  for (const row of rows) await writeCallChanged(tx, row.id, row.status);
}

/** Milliseconds a still ringing call has left; null when it no longer rings (or is unknown). */
export async function ringingMsLeft(tx: Tx, callId: string): Promise<number | null> {
  const { rows } = await tx.execute<{ ms: number }>(sql`SELECT ceil(1000 * extract(epoch FROM
      calls.created_at + make_interval(secs => ${CALL_RING_SECONDS}) - now()))::int AS ms
    FROM calls WHERE calls.id = ${callId}::uuid AND calls.status = 'ringing'`);
  return rows[0]?.ms ?? null;
}

export async function insertCall(
  tx: Tx,
  input: {
    tenantId: string;
    customerId: string;
    branchId: string;
    direction: CallDirection;
    staffUserId: string | null;
  },
): Promise<string> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO calls
      (id, tenant_id, branch_id, customer_id, direction, status, staff_user_id)
    VALUES (${id}::uuid, ${input.tenantId}::uuid, ${input.branchId}::uuid,
      ${input.customerId}::uuid, ${input.direction}, 'ringing', ${input.staffUserId}::uuid)`);
  await writeCallChanged(tx, id, 'ringing');
  await enqueue(tx, {
    tenantId: input.tenantId,
    type: 'call.ring_timeout',
    version: 1,
    data: { callId: id },
  });
  return id;
}

/** ringing → active; false when it no longer rings (someone else was first, or it timed out). A
 * null `staffUserId` (the customer answers) keeps the staff member who placed the call. */
export async function answer(tx: Tx, id: string, staffUserId: string | null): Promise<boolean> {
  const { rows } = await tx.execute(sql`UPDATE calls SET status = 'active', answered_at = now(),
      updated_at = now(), staff_user_id = COALESCE(${staffUserId}::uuid, calls.staff_user_id)
    WHERE calls.id = ${id}::uuid AND calls.status = 'ringing' AND ${FRESH} RETURNING calls.id`);
  if (rows.length === 0) return false;
  await writeCallChanged(tx, id, 'active');
  return true;
}

/** Closes an open call; `ringingAs` says what a still unanswered one becomes. Closed: no-op. */
export async function close(
  tx: Tx,
  id: string,
  ringingAs: 'cancelled' | 'rejected',
): Promise<void> {
  const { rows } = await tx.execute<{ status: CallStatus }>(sql`UPDATE calls
    SET status = CASE WHEN calls.status = 'active' THEN 'ended' ELSE ${ringingAs}::text END,
      ended_at = now(), updated_at = now()
    WHERE calls.id = ${id}::uuid AND calls.status IN ('waiting', 'ringing', 'active')
    RETURNING calls.status`);
  if (rows[0] !== undefined) await writeCallChanged(tx, id, rows[0].status);
}

/**
 * Whom a call from a conversation rings, and at which branch: a 1-1 thread the user may write in,
 * and a branch of its Zalo account that `callScope` covers (the thread's own first). undefined when
 * there is no such thread or branch.
 */
export async function outboundTarget(
  tx: Tx,
  access: SendAccess,
  callScope: Scope | undefined,
  conversationId: string,
): Promise<{ customerId: string; branchId: string } | undefined> {
  const inCallScope = scopePredicate(
    { branchId: sql`b.id` },
    { userId: access.userId, scope: callScope },
  );
  const { rows } = await tx.execute<{ customerId: string; branchId: string | null }>(sql`SELECT
      conversations.customer_id::text AS "customerId",
      (SELECT b.id::text FROM channel_account_branches cab JOIN branches b ON b.id = cab.branch_id
        WHERE cab.channel_account_id = conversations.channel_account_id AND b.status = 'active'
          AND ${inCallScope}
        ORDER BY (b.id = conversations.branch_id) DESC, b.id LIMIT 1) AS "branchId"
    FROM conversations
    WHERE conversations.id = ${conversationId}::uuid AND conversations.thread_type = 'user'
      AND conversations.customer_id IS NOT NULL AND ${sendScopeWhere(access)}`);
  const row = rows[0];
  if (row === undefined || row.branchId === null) return undefined;
  return { customerId: row.customerId, branchId: row.branchId };
}

export async function isActiveBranch(tx: Tx, branchId: string): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`SELECT 1 FROM branches WHERE id = ${branchId}::uuid AND status = 'active'`,
  );
  return rows.length > 0;
}

/** Only a customer who signs in to the customer app can be rung. */
export async function hasCustomerAccount(tx: Tx, customerId: string): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`SELECT 1 FROM customer_accounts WHERE customer_id = ${customerId}::uuid LIMIT 1`,
  );
  return rows.length > 0;
}
