// S33-02b (V11): the write framework of one order return into the append-only ledger
// customer_order_returns (migration 0138). prepareOrderReturn locks, checks scope, replays and plans;
// the caller then moves stock and posts one grant per valued line; recordOrderReturn writes the rows.
//
// LOCK ORDER: `:order-return:` (per user and key) -> lockCustomerBilling -> `customer_orders ... FOR
// UPDATE` -> stock -> INSERT of the return rows. cancelOrder takes the same locks in the same order.
//
// All in one withTenant transaction of the caller, which also records the audit entry in it. Scope
// failures throw 404, business refusals return { ok: false, code }, caller bugs throw RangeError. A
// 23514 of the DB guard (return_guard) is never caught here: it must roll the whole transaction back.
import * as shared from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { foundInScope, scopedNotFound } from '../../rbac/scope-sql.js';
import { customerLineage } from '../customer-merge.repository.js';
import { lockCustomerBilling } from './customer-balance-ledger.repository.js';
import {
  type BillingWriteAccess,
  requireWritable,
  resolveBillingCustomer,
} from './customer-billing.repository.js';
import {
  type OrderReturnLineInput,
  type OrderReturnRefusal,
  orderReturnRequestHash,
  type PlannedReturnLine,
  planOrderReturn,
  type ReturnableItem,
} from './order-return-plan.js';

const uuid = z.uuid();
const TENANT = sql`current_setting('app.tenant_id')::uuid`;

const list = async <T extends Record<string, unknown>>(tx: Tx, q: SQL) =>
  (await tx.execute<T>(q)).rows;

export interface PreparedOrderReturn {
  kept: string;
  orderId: string;
  branchId: string;
  actorUserId: string;
  reason: string;
  idempotencyKey: string;
  requestHash: string;
  lines: PlannedReturnLine[];
}

export interface OrderReturnRow extends OrderReturnLineInput {
  id: string;
  lineNo: number;
  grantId: string | null;
}

/** The rows this user already recorded under the key, in line order (RLS limits them to the tenant). */
async function findReturnsByKey(
  tx: Tx,
  userId: string,
  key: string,
): Promise<{ requestHash: string; returns: OrderReturnRow[] } | undefined> {
  const rows = await list<{
    id: string;
    lineNo: number;
    orderItemId: string;
    quantity: number;
    valueVnd: string;
    handling: shared.CustomerReturnHandling | null;
    grantId: string | null;
    requestHash: string;
  }>(
    tx,
    sql`SELECT id::text AS id, line_no AS "lineNo", order_item_id::text AS "orderItemId", quantity,
        value_vnd::text AS "valueVnd", handling, grant_id::text AS "grantId",
        request_hash AS "requestHash"
      FROM customer_order_returns
      WHERE tenant_id = ${TENANT} AND actor_user_id = ${userId}::uuid AND idempotency_key = ${key}
      ORDER BY line_no`,
  );
  const first = rows[0];
  if (first === undefined) return undefined;
  return {
    requestHash: first.requestHash,
    returns: rows.map((row) => ({
      id: row.id,
      lineNo: row.lineNo,
      orderItemId: row.orderItemId,
      quantity: row.quantity,
      valueVnd: shared.vndFromText(row.valueVnd),
      handling: row.handling,
      grantId: row.grantId,
    })),
  };
}

/** The order's lines with what earlier returns took. The caller holds the order row lock. */
async function readReturnableItems(tx: Tx, orderId: string): Promise<ReturnableItem[]> {
  const rows = await list<{
    id: string;
    kind: ReturnableItem['kind'];
    productId: string | null;
    quantity: number;
    costTotalVnd: string | null;
    returnedQuantity: number;
  }>(
    tx,
    sql`SELECT i.id::text AS id, i.kind, i.product_id::text AS "productId", i.quantity,
        i.cost_total_vnd::text AS "costTotalVnd",
        (SELECT coalesce(sum(r.quantity), 0) FROM customer_order_returns r
          WHERE r.tenant_id = i.tenant_id AND r.order_item_id = i.id)::int AS "returnedQuantity"
      FROM customer_order_items i
      WHERE i.tenant_id = ${TENANT} AND i.order_id = ${orderId}::uuid
      ORDER BY i.id`,
  );
  return rows.map((row) => ({
    ...row,
    costTotalVnd: row.costTotalVnd === null ? null : shared.vndFromText(row.costTotalVnd),
  }));
}

/**
 * Locks and checks one return. `replayed: true` gives the rows of the first run and nothing is left to
 * do; otherwise the caller finishes `prepared` with recordOrderReturn in the same transaction.
 */
export async function prepareOrderReturn(
  tx: Tx,
  access: BillingWriteAccess,
  input: {
    customerId: string;
    orderId: string;
    reason: string;
    idempotencyKey: string;
    lines: readonly OrderReturnLineInput[];
  },
): Promise<
  | { ok: true; replayed: true; returns: OrderReturnRow[] }
  | { ok: true; replayed: false; prepared: PreparedOrderReturn }
  | {
      ok: false;
      code: OrderReturnRefusal | 'ORDER_NOT_EDITABLE' | 'IDEMPOTENCY_KEY_REUSED';
    }
> {
  const parsedReason = shared.billingReasonSchema.safeParse(input.reason);
  if (!parsedReason.success) throw new RangeError('return reason is not valid');
  const reason = parsedReason.data;
  const { idempotencyKey } = input;
  if (!shared.ORDER_IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey))
    throw new RangeError('return idempotency key is not valid');
  const actorUserId = access.customer.userId;

  const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':order-return:' || ${actorUserId}::text || ':' || ${idempotencyKey}::text, 0))`,
  );
  await lockCustomerBilling(tx, kept);
  if (!uuid.safeParse(input.orderId).success) throw scopedNotFound();
  const orderId = input.orderId.toLowerCase();
  const order = foundInScope(
    await list<{ branchId: string; status: string }>(
      tx,
      sql`SELECT branch_id::text AS "branchId", status FROM customer_orders
        WHERE id = ${orderId}::uuid
          AND customer_id = ANY (${customerLineage(sql`${kept}::uuid`)}) FOR UPDATE`,
    ),
  );
  await requireWritable(tx, access, kept, order.branchId);

  const requestHash = orderReturnRequestHash({
    userId: actorUserId,
    customerId: input.customerId,
    orderId,
    reason,
    lines: input.lines,
  });
  // Before the status check: a replay answers the same whatever happened to the order since.
  const prior = await findReturnsByKey(tx, actorUserId, idempotencyKey);
  if (prior !== undefined) {
    if (prior.requestHash !== requestHash) return { ok: false, code: 'IDEMPOTENCY_KEY_REUSED' };
    return { ok: true, replayed: true, returns: prior.returns };
  }
  if (order.status !== 'active') return { ok: false, code: 'ORDER_NOT_EDITABLE' };

  // A statement of its own, after the order row lock: its snapshot sees the returns a concurrent
  // transaction committed while this one waited.
  const plan = planOrderReturn(await readReturnableItems(tx, orderId), input.lines);
  if (!plan.ok) return plan;
  return {
    ok: true,
    replayed: false,
    prepared: {
      kept,
      orderId,
      branchId: order.branchId,
      actorUserId,
      reason,
      idempotencyKey,
      requestHash,
      lines: plan.lines,
    },
  };
}

/**
 * Writes the prepared return in one statement. `grantIds` maps a `lineNo` to the grant of that line:
 * exactly the lines worth more than 0 have one, anything else throws before the write.
 */
export async function recordOrderReturn(
  tx: Tx,
  prepared: PreparedOrderReturn,
  grantIds: ReadonlyMap<number, string>,
): Promise<OrderReturnRow[]> {
  const lineNos = new Set(prepared.lines.map((line) => line.lineNo));
  for (const lineNo of grantIds.keys())
    if (!lineNos.has(lineNo)) throw new RangeError(`grant for an unknown return line: ${lineNo}`);
  const returns = prepared.lines.map((line): OrderReturnRow => {
    const grantId = grantIds.get(line.lineNo)?.toLowerCase() ?? null;
    const needsGrant = line.valueVnd > 0;
    if (needsGrant !== (grantId !== null))
      throw new RangeError(`return line ${line.lineNo} needs a grant exactly when it has a value`);
    return {
      id: uuidv7(),
      lineNo: line.lineNo,
      orderItemId: line.orderItemId,
      quantity: line.quantity,
      valueVnd: line.valueVnd,
      handling: line.handling,
      grantId,
    };
  });
  const values = sql.join(
    returns.map(
      (row) => sql`(${row.id}::uuid, ${TENANT}, ${prepared.branchId}::uuid,
        ${row.orderItemId}::uuid, ${row.quantity}::int, ${row.valueVnd}::bigint,
        ${row.handling}::text, ${row.grantId}::uuid, ${prepared.reason}::text,
        ${prepared.idempotencyKey}::text, ${prepared.requestHash}::text, ${row.lineNo}::int,
        ${prepared.actorUserId}::uuid)`,
    ),
    sql`, `,
  );
  await tx.execute(sql`INSERT INTO customer_order_returns
    (id, tenant_id, branch_id, order_item_id, quantity, value_vnd, handling, grant_id, reason,
      idempotency_key, request_hash, line_no, actor_user_id)
    VALUES ${values}`);
  return returns;
}
