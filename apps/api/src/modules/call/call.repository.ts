// S36-02b: calls, read and written under withTenant (RLS). Staff reads always carry callScopeWhere;
// customer reads always carry the customer's lineage (a merge leaves calls on the old profile). Every
// change is a conditional UPDATE on the current status, so two staff answering at once end with
// exactly one winner. `calls` and `customers` are never aliased where a scope helper names them.
// S36-05b, the queue of a branch: expireCalls and promoteCalls bring the stored state up to now. Both
// the timeout job and the requests run them, always after lockCalls.
import {
  CALL_DUTY_HOURS,
  CALL_RING_SECONDS,
  CALL_WAIT_SECONDS,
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
import { loadEffectivePermissions } from '../rbac/permissions.repository.js';
import { scopePredicate } from '../rbac/scope-sql.js';
import { writeCallChanged } from './call-events.js';
import { callScopeWhere } from './call-scope.js';

/** An answered call older than this counts as left open by two closed browsers: its staff member is
 * free again. Nothing ends it on time, only that customer's next call (expireCustomerCalls). */
const ACTIVE_MAX_MINUTES = 60;
/** Still within the ring time; a ringing call past it is missed, whether or not the job ran yet. */
const FRESH = sql`COALESCE(calls.ringing_at, calls.created_at)
  > now() - make_interval(secs => ${CALL_RING_SECONDS})`;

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

/** What rings for the user now (only while they are on duty and free), and the call they placed or
 * answered. */
export const listStaffCalls = (tx: Tx, effective: EffectivePermissions, userId: string) =>
  selectStaffCalls(
    tx,
    effective,
    userId,
    sql`(calls.status = 'ringing' AND calls.direction = 'inbound' AND ${FRESH}
        AND EXISTS (SELECT 1 FROM call_duty
          WHERE call_duty.user_id = ${userId}::uuid AND call_duty.on_until > now())
        AND NOT ${busy(sql`${userId}::uuid`)})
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

/** A callback nobody has settled yet. */
const PENDING_CALLBACK = sql`calls.status = 'callback' AND calls.ended_at IS NULL`;

/** The callbacks the user's branches still owe, oldest first, at most 50. */
export const pendingCallbacks = (tx: Tx, effective: EffectivePermissions, userId: string) =>
  selectStaffCalls(tx, effective, userId, PENDING_CALLBACK);

/** Whom a pending callback rings (the kept profile after a merge), and at which branch; undefined
 * when it is missing, settled, out of scope or foreign. */
export async function callbackTarget(
  tx: Tx,
  effective: EffectivePermissions,
  userId: string,
  id: string,
): Promise<{ customerId: string; branchId: string } | undefined> {
  if (!isUuid(id)) return undefined;
  const { rows } = await tx.execute<{ customerId: string; branchId: string }>(sql`SELECT
      COALESCE(customers.merged_into_id, customers.id)::text AS "customerId",
      calls.branch_id::text AS "branchId"
    FROM calls JOIN customers ON customers.id = calls.customer_id
    WHERE calls.id = ${id}::uuid AND ${PENDING_CALLBACK} AND ${callScopeWhere(effective, userId)}`);
  return rows[0];
}

/** Customers waiting at the user's branches; one past its wait no longer counts, even before the job
 * turned it into a callback. */
export async function waitingInScope(
  tx: Tx,
  effective: EffectivePermissions,
  userId: string,
): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM calls
    WHERE calls.direction = 'inbound' AND calls.status = 'waiting'
      AND calls.created_at > now() - make_interval(secs => ${CALL_WAIT_SECONDS})
      AND ${callScopeWhere(effective, userId)}`);
  return rows[0]?.n ?? 0;
}

/** When the user's duty ends by itself; null when they are off duty. */
export async function dutyUntil(tx: Tx, userId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ until: string }>(sql`SELECT
      ${utc(sql`call_duty.on_until`)} AS "until"
    FROM call_duty WHERE call_duty.user_id = ${userId}::uuid AND call_duty.on_until > now()`);
  return rows[0]?.until ?? null;
}

/** Switches the user's own duty; on again restarts its hours. The caller then moves the queues. */
export async function setDuty(
  tx: Tx,
  tenantId: string,
  userId: string,
  onDuty: boolean,
): Promise<void> {
  await tx.execute(
    onDuty
      ? sql`INSERT INTO call_duty (tenant_id, user_id, on_until)
          VALUES (${tenantId}::uuid, ${userId}::uuid,
            now() + make_interval(hours => ${CALL_DUTY_HOURS}))
          ON CONFLICT (tenant_id, user_id)
            DO UPDATE SET on_until = EXCLUDED.on_until, updated_at = now()`
      : sql`UPDATE call_duty SET on_until = now(), updated_at = now()
          WHERE call_duty.user_id = ${userId}::uuid AND call_duty.on_until > now()`,
  );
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

/** Newest first. More than one only after a merge: each profile may have kept its own open call. A
 * call past its time is still open here: run expireCalls first. */
export const customerOpenCalls = (tx: Tx, customerId: string) =>
  selectCustomerCalls(tx, customerId, sql`calls.status IN ('waiting', 'ringing', 'active')`);

export const customerOpenCall = async (
  tx: Tx,
  customerId: string,
): Promise<CustomerCall | undefined> => (await customerOpenCalls(tx, customerId))[0];

/**
 * Serialises every change to the tenant's calls. Taken before ANY write to `calls`: the queue moves
 * other customers' rows too, so a transaction that locked a row first would deadlock with the job.
 */
export async function lockCalls(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(
    hashtextextended(current_setting('app.tenant_id') || ':calls', 0))`);
}

export async function recentInboundCount(tx: Tx, customerId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM calls
    WHERE ${ofCustomer(customerId)} AND calls.direction = 'inbound'
      AND calls.created_at > now() - interval '5 minutes'`);
  return rows[0]?.n ?? 0;
}

/** Ends what is past its time, in the whole tenant: a ring becomes missed, a wait a callback that
 * replaces the customer's older ones at that branch. Only after lockCalls. */
export async function expireCalls(tx: Tx): Promise<void> {
  const { rows } = await tx.execute<{
    id: string;
    status: CallStatus;
    customerId: string;
    branchId: string;
  }>(sql`UPDATE calls
    SET status = CASE WHEN calls.status = 'ringing' THEN 'missed' ELSE 'callback' END,
      ended_at = CASE WHEN calls.status = 'ringing' THEN now() END, updated_at = now()
    WHERE (calls.status = 'ringing' AND NOT (${FRESH}))
      OR (calls.status = 'waiting'
        AND calls.created_at <= now() - make_interval(secs => ${CALL_WAIT_SECONDS}))
    RETURNING calls.id::text AS "id", calls.status, calls.customer_id::text AS "customerId",
      calls.branch_id::text AS "branchId"`);
  for (const { id, status, customerId, branchId } of rows) {
    await writeCallChanged(tx, id, status);
    if (status !== 'callback') continue;
    await closeCallbacks(tx, { customerId, branchId, staffUserId: null, olderThanId: id });
  }
}

/**
 * Settles the customer's pending callbacks at the branch, also those of their merged profiles:
 * `staffUserId` spoke to them, or (null) a newer callback replaces them. `olderThanId` keeps to the
 * calls before that one (UUID v7), so two new callbacks of one customer never settle each other.
 */
async function closeCallbacks(
  tx: Tx,
  input: {
    customerId: string;
    branchId: string;
    staffUserId: string | null;
    olderThanId?: string;
  },
): Promise<void> {
  const kept = await tx.execute<{ id: string }>(sql`SELECT
      COALESCE(customers.merged_into_id, customers.id)::text AS "id"
    FROM customers WHERE customers.id = ${input.customerId}::uuid`);
  const keptId = kept.rows[0]?.id;
  if (keptId === undefined) return;
  const older =
    input.olderThanId === undefined ? sql`` : sql` AND calls.id < ${input.olderThanId}::uuid`;
  const { rows } = await tx.execute<{ id: string }>(sql`UPDATE calls
    SET ended_at = now(), updated_at = now(), staff_user_id = ${input.staffUserId}::uuid
    WHERE ${PENDING_CALLBACK}
      AND calls.branch_id = ${input.branchId}::uuid AND ${ofCustomer(keptId)}${older}
    RETURNING calls.id::text AS "id"`);
  for (const { id } of rows) await writeCallChanged(tx, id, 'callback');
}

/** The user settles one pending callback by hand; no-op when it is already settled. Only after
 * lockCalls. */
export async function settleCallback(tx: Tx, id: string, userId: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string }>(sql`UPDATE calls
    SET ended_at = now(), updated_at = now(), staff_user_id = ${userId}::uuid
    WHERE calls.id = ${id}::uuid AND ${PENDING_CALLBACK}
    RETURNING calls.id::text AS "id"`);
  if (rows[0] !== undefined) await writeCallChanged(tx, rows[0].id, 'callback');
}

/** Whether the staff member is on a call, or ringing a customer, other than `exceptId`. */
const busy = (userId: SQL, exceptId?: string): SQL => sql`EXISTS (SELECT 1 FROM calls b
  WHERE b.staff_user_id = ${userId}
    ${exceptId === undefined ? sql`` : sql`AND b.id <> ${exceptId}::uuid`}
    AND ((b.status = 'active'
        AND b.answered_at > now() - make_interval(mins => ${ACTIVE_MAX_MINUTES}))
      OR (b.direction = 'outbound' AND b.status = 'ringing'
        AND COALESCE(b.ringing_at, b.created_at)
          > now() - make_interval(secs => ${CALL_RING_SECONDS}))))`;

export async function isBusy(tx: Tx, userId: string, exceptId?: string): Promise<boolean> {
  const { rows } = await tx.execute<{ busy: boolean }>(
    sql`SELECT ${busy(sql`${userId}::uuid`, exceptId)} AS "busy"`,
  );
  return rows[0]?.busy === true;
}

/** Of the branches with a queue, those where someone on duty and free may answer. */
async function freeBranches(tx: Tx): Promise<Set<string>> {
  const free = new Set<string>();
  const { rows: staff } = await tx.execute<{ userId: string }>(sql`SELECT
      call_duty.user_id::text AS "userId"
    FROM call_duty WHERE call_duty.on_until > now() AND NOT ${busy(sql`call_duty.user_id`)}`);
  // One after the other: a Tx is a single connection.
  for (const { userId } of staff) {
    const effective = (await loadEffectivePermissions(tx, userId))?.effective;
    if (effective === undefined || scopeOf(effective, 'call.answer') === undefined) continue;
    const { rows } = await tx.execute<{ branchId: string }>(sql`SELECT DISTINCT
        calls.branch_id::text AS "branchId"
      FROM calls WHERE calls.direction = 'inbound' AND calls.status IN ('waiting', 'ringing')
        AND ${callScopeWhere(effective, userId)}`);
    for (const { branchId } of rows) free.add(branchId);
  }
  return free;
}

/**
 * Moves every branch's queue: while someone there can answer, its oldest waiting call rings, one at a
 * time; when nobody can any more, the ringing one waits again and keeps its place. Only after
 * lockCalls and expireCalls. Running it again changes nothing.
 */
export async function promoteCalls(tx: Tx): Promise<void> {
  const { rows: queues } = await tx.execute<{ branchId: string }>(sql`SELECT DISTINCT
      calls.branch_id::text AS "branchId"
    FROM calls WHERE calls.direction = 'inbound' AND calls.status IN ('waiting', 'ringing')`);
  if (queues.length === 0) return;
  const free = await freeBranches(tx);
  for (const { branchId } of queues) {
    const status = free.has(branchId) ? 'ringing' : 'waiting';
    const change =
      status === 'waiting'
        ? sql`UPDATE calls SET status = 'waiting', ringing_at = NULL, updated_at = now()
            WHERE calls.branch_id = ${branchId}::uuid AND calls.direction = 'inbound'
              AND calls.status = 'ringing'`
        : sql`UPDATE calls SET status = 'ringing', ringing_at = now(), updated_at = now()
            WHERE calls.id = (SELECT q.id FROM calls q WHERE q.branch_id = ${branchId}::uuid
                AND q.direction = 'inbound' AND q.status = 'waiting'
              ORDER BY q.created_at, q.id LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM calls r WHERE r.branch_id = ${branchId}::uuid
                AND r.direction = 'inbound' AND r.status = 'ringing')`;
    const { rows } = await tx.execute<{ id: string }>(
      sql`${change} RETURNING calls.id::text AS "id"`,
    );
    for (const { id } of rows) await writeCallChanged(tx, id, status);
  }
}

export async function waitingCount(tx: Tx, branchId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM calls
    WHERE calls.branch_id = ${branchId}::uuid AND calls.direction = 'inbound'
      AND calls.status = 'waiting'`);
  return rows[0]?.n ?? 0;
}

/** Ends this customer's answered calls that nobody will hang up. Only after lockCalls. */
export async function expireCustomerCalls(tx: Tx, customerId: string): Promise<void> {
  const { rows } = await tx.execute<{ id: string }>(sql`UPDATE calls
    SET status = 'ended', ended_at = now(), updated_at = now()
    WHERE ${ofCustomer(customerId)} AND calls.status = 'active'
      AND calls.answered_at < now() - make_interval(mins => ${ACTIVE_MAX_MINUTES})
    RETURNING calls.id::text AS "id"`);
  for (const { id } of rows) await writeCallChanged(tx, id, 'ended');
}

/** Milliseconds until the call is worth another look: the rest of its ring time, or of its wait but
 * at most one ring. Null when it neither rings nor waits (or is unknown). */
export async function openMsLeft(tx: Tx, callId: string): Promise<number | null> {
  const left = (since: SQL, seconds: number) =>
    sql`1000 * extract(epoch FROM ${since} + make_interval(secs => ${seconds}) - now())`;
  const { rows } = await tx.execute<{ ms: number | null }>(sql`SELECT ceil(CASE calls.status
      WHEN 'ringing' THEN
        ${left(sql`COALESCE(calls.ringing_at, calls.created_at)`, CALL_RING_SECONDS)}
      WHEN 'waiting' THEN LEAST(${left(sql`calls.created_at`, CALL_WAIT_SECONDS)},
        ${CALL_RING_SECONDS * 1000}::int)
      END)::int AS ms
    FROM calls WHERE calls.id = ${callId}::uuid`);
  return rows[0]?.ms ?? null;
}

/** An outbound call rings at once; an inbound one waits for promoteCalls, or is a callback from the
 * start and then replaces the customer's older ones. Only after lockCalls. */
export async function insertCall(
  tx: Tx,
  input: {
    tenantId: string;
    customerId: string;
    branchId: string;
    direction: CallDirection;
    status: 'waiting' | 'ringing' | 'callback';
    staffUserId: string | null;
  },
): Promise<string> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO calls
      (id, tenant_id, branch_id, customer_id, direction, status, staff_user_id, ringing_at)
    VALUES (${id}::uuid, ${input.tenantId}::uuid, ${input.branchId}::uuid,
      ${input.customerId}::uuid, ${input.direction}, ${input.status}, ${input.staffUserId}::uuid,
      ${input.status === 'ringing' ? sql`now()` : sql`NULL`})`);
  await writeCallChanged(tx, id, input.status);
  if (input.status === 'callback') {
    const { customerId, branchId } = input;
    await closeCallbacks(tx, { customerId, branchId, staffUserId: null, olderThanId: id });
    return id;
  }
  await enqueue(tx, {
    tenantId: input.tenantId,
    type: 'call.ring_timeout',
    version: 1,
    data: { callId: id },
  });
  return id;
}

/** ringing → active; false when it no longer rings (someone else was first, or it timed out). A
 * null `staffUserId` (the customer answers) keeps the staff member who placed the call. Talking also
 * settles the callback the branch owed the customer. */
export async function answer(tx: Tx, id: string, staffUserId: string | null): Promise<boolean> {
  const { rows } = await tx.execute<{
    customerId: string;
    branchId: string;
    staffUserId: string;
  }>(sql`UPDATE calls SET status = 'active', answered_at = now(),
      updated_at = now(), staff_user_id = COALESCE(${staffUserId}::uuid, calls.staff_user_id)
    WHERE calls.id = ${id}::uuid AND calls.status = 'ringing' AND ${FRESH}
    RETURNING calls.customer_id::text AS "customerId", calls.branch_id::text AS "branchId",
      calls.staff_user_id::text AS "staffUserId"`);
  if (rows[0] === undefined) return false;
  await writeCallChanged(tx, id, 'active');
  await closeCallbacks(tx, rows[0]);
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
