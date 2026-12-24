// S32-02b: the ONLY module that INSERTs `credit`, `grant` and `grant_close` rows into
// customer_payments (migration 0130). It reads the customer's balance state (fed to the pure math in
// @spamkt/shared `customer-balance`) and writes the three row kinds. Callers check scope first; every
// function runs in the caller's withTenant and uses raw SQL with an explicit tenant_id predicate.
// Append-only: no UPDATE/DELETE here. Business refusals return { ok: false, code }; bad input throws
// RangeError (a caller bug), never a silent default.
//
// Every write takes the per-customer billing lock first. LOCK ORDER: this lock first, then any
// `customer_orders ... FOR SHARE/UPDATE` row lock (never the other way round).
import * as shared from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { customerLineage } from '../customer-merge.repository.js';
import { saleExpirySql } from '../packages/customer-package.repository.js';

const uuid = z.uuid();
export type GrantSource = (typeof shared.CUSTOMER_GRANT_SOURCES)[number];
const TENANT = sql`current_setting('app.tenant_id')::uuid`;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

const list = async <T extends Record<string, unknown>>(tx: Tx, q: SQL) =>
  (await tx.execute<T>(q)).rows;

function validDay(text: string): boolean {
  const m = DAY.exec(text);
  if (m === null) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === text;
}

/**
 * Serializes balance writes (credit spend, grant, grant close, payment reversal) for one kept
 * customer in this transaction; re-entrant. Lock order: this lock first, then any
 * `customer_orders ... FOR SHARE/UPDATE`.
 */
export async function lockCustomerBilling(tx: Tx, kept: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':customer-billing:' || ${kept}::text, 0))`,
  );
}

/**
 * Everything the pure balance math needs for the kept customer (merged lineage included). Does not
 * lock: a caller that writes on the result must hold lockCustomerBilling first.
 */
export async function readBalanceState(tx: Tx, kept: string): Promise<shared.BalanceState> {
  const lineage = customerLineage(sql`${kept}::uuid`);
  const todayRows = await list<{ today: string }>(
    tx,
    sql`SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS today`,
  );
  const cashRows = await list<{ cashNet: string }>(
    tx,
    sql`SELECT coalesce(sum(CASE WHEN p.kind = 'payment' THEN p.amount_vnd ELSE -p.amount_vnd END), 0)::text
          AS "cashNet"
        FROM customer_payments p
        WHERE p.tenant_id = ${TENANT}
          AND p.customer_id = ANY (${lineage})
          AND p.kind IN ('payment', 'reversal')`,
  );
  const orderRows = await list<{
    id: string;
    total: string;
    cash: string;
    cashCredit: string;
    hasVoucher: boolean;
  }>(
    tx,
    sql`SELECT o.id::text AS "id",
          coalesce((SELECT sum(i.unit_price_vnd * i.quantity) FROM customer_order_items i
            WHERE i.tenant_id = ${TENANT} AND i.order_id = o.id), 0)::text AS "total",
          coalesce((SELECT sum(CASE WHEN p.kind = 'payment' THEN p.amount_vnd ELSE -p.amount_vnd END)
            FROM customer_payments p
            WHERE p.tenant_id = ${TENANT} AND p.order_id = o.id
              AND p.kind IN ('payment', 'reversal')), 0)::text AS "cash",
          coalesce((SELECT sum(p.amount_vnd) FROM customer_payments p
            WHERE p.tenant_id = ${TENANT} AND p.order_id = o.id
              AND p.kind = 'credit' AND p.grant_id IS NULL), 0)::text AS "cashCredit",
          EXISTS (SELECT 1 FROM customer_order_items v
            WHERE v.tenant_id = ${TENANT} AND v.order_id = o.id AND v.kind = 'voucher')
            AS "hasVoucher"
        FROM customer_orders o
        WHERE o.tenant_id = ${TENANT}
          AND o.customer_id = ANY (${lineage})
          AND o.status = 'active'`,
  );
  const grantRows = await list<{
    id: string;
    amount: string;
    expiresOn: string | null;
    createdAt: string;
    closed: boolean;
    closeReason: shared.GrantCloseReason | null;
  }>(
    tx,
    sql`SELECT g.id::text AS "id", g.amount_vnd::text AS "amount", g.expires_on::text AS "expiresOn",
          to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
          EXISTS (SELECT 1 FROM customer_payments c
            WHERE c.tenant_id = g.tenant_id AND c.kind = 'grant_close' AND c.grant_id = g.id) AS "closed",
          (SELECT c.close_reason FROM customer_payments c
            WHERE c.tenant_id = g.tenant_id AND c.kind = 'grant_close' AND c.grant_id = g.id) AS "closeReason"
        FROM customer_payments g
        WHERE g.tenant_id = ${TENANT}
          AND g.kind = 'grant'
          AND g.customer_id = ANY (${lineage})`,
  );
  const spendRows = await list<{ orderId: string; grantId: string; amount: string }>(
    tx,
    sql`SELECT p.order_id::text AS "orderId", p.grant_id::text AS "grantId",
          sum(p.amount_vnd)::text AS "amount"
        FROM customer_payments p
        JOIN customer_orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
        WHERE p.tenant_id = ${TENANT}
          AND p.kind = 'credit' AND p.grant_id IS NOT NULL
          AND o.status = 'active'
          AND o.customer_id = ANY (${lineage})
        GROUP BY p.order_id, p.grant_id`,
  );
  return {
    today: todayRows[0]!.today,
    cashNetVnd: shared.vndFromText(cashRows[0]!.cashNet),
    orders: orderRows.map((row) => ({
      id: row.id,
      totalVnd: shared.vndFromText(row.total),
      cashVnd: shared.vndFromText(row.cash),
      cashCreditVnd: shared.vndFromText(row.cashCredit),
      hasVoucher: row.hasVoucher,
    })),
    grants: grantRows.map((row) => ({
      id: row.id,
      amountVnd: shared.vndFromText(row.amount),
      expiresOn: row.expiresOn,
      createdAt: row.createdAt,
      closed: row.closed,
      closeReason: row.closeReason,
    })),
    grantSpends: spendRows.map((row) => ({
      orderId: row.orderId,
      grantId: row.grantId,
      amountVnd: shared.vndFromText(row.amount),
    })),
  };
}

export interface VoucherOrder {
  /** The kept customer of the order's customer. */
  kept: string;
  /** The order's own branch. */
  branchId: string;
  lines: {
    itemId: string;
    name: string;
    faceValueVnd: number;
    expiresOn: string | null;
    grantId: string | null;
  }[];
}

/**
 * The voucher lines of an order with their snapshot and the grant each already has; undefined when
 * the order sells no voucher. The last day counts from the sale date (the order), not from payment.
 */
export async function readVoucherOrder(tx: Tx, orderId: string): Promise<VoucherOrder | undefined> {
  const expiry = saleExpirySql(sql`i.valid_days`, sql`o.created_at`);
  const lines = await list<{
    kept: string;
    branchId: string;
    itemId: string;
    name: string;
    faceValue: string;
    expiresOn: string | null;
    grantId: string | null;
  }>(
    tx,
    sql`SELECT coalesce(c.merged_into_id, c.id)::text AS "kept", o.branch_id::text AS "branchId",
          i.id::text AS "itemId", i.voucher_name AS "name", i.face_value_vnd::text AS "faceValue",
          ${expiry}::text AS "expiresOn", g.id::text AS "grantId"
        FROM customer_order_items i
        JOIN customer_orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
        JOIN customers c ON c.tenant_id = o.tenant_id AND c.id = o.customer_id
        LEFT JOIN customer_payments g
          ON g.tenant_id = i.tenant_id AND g.kind = 'grant' AND g.order_item_id = i.id
        WHERE i.tenant_id = ${TENANT} AND i.order_id = ${orderId}::uuid AND i.kind = 'voucher'
        ORDER BY i.id`,
  );
  const first = lines[0];
  if (first === undefined) return undefined;
  return {
    kept: first.kept,
    branchId: first.branchId,
    lines: lines.map((line) => ({
      itemId: line.itemId,
      name: line.name,
      faceValueVnd: shared.vndFromText(line.faceValue),
      expiresOn: line.expiresOn,
      grantId: line.grantId,
    })),
  };
}

export type SpendBalanceResult =
  | {
      ok: true;
      rows: { id: string; grantId: string | null; amountVnd: number }[];
    }
  | { ok: false; code: shared.BalanceSpendRefusal };

/**
 * Applies `amountVnd` of the customer's balance to one order: open grants first (V3 order), then
 * cash credit. All rows go in ONE statement so the AFTER INSERT ledger_guard trigger sees them all.
 * `orderCustomerId` is the customer the order is stored on (the FK needs the credit row to match).
 * Writes nothing when refused.
 */
export async function spendBalance(
  tx: Tx,
  input: {
    kept: string;
    orderId: string;
    orderCustomerId: string;
    branchId: string;
    amountVnd: number;
    actorUserId: string;
  },
): Promise<SpendBalanceResult> {
  await lockCustomerBilling(tx, input.kept);
  const state = await readBalanceState(tx, input.kept);
  const plan = shared.planBalanceSpend(state, input.orderId.toLowerCase(), input.amountVnd);
  if (!plan.ok) return { ok: false, code: plan.code };
  const rows = plan.lines.map((line) => ({
    id: uuidv7(),
    grantId: line.grantId,
    amountVnd: line.amountVnd,
  }));
  const values = sql.join(
    rows.map(
      (r) => sql`(${r.id}::uuid, ${TENANT}, ${input.orderCustomerId}::uuid, ${input.orderId}::uuid,
        ${input.branchId}::uuid, ${r.amountVnd}::bigint, 'credit', 'credit', ${r.grantId}::uuid,
        ${input.actorUserId}::uuid)`,
    ),
    sql`, `,
  );
  await tx.execute(sql`INSERT INTO customer_payments
    (id, tenant_id, customer_id, order_id, branch_id, amount_vnd, method, kind, grant_id, actor_user_id)
    VALUES ${values}`);
  return { ok: true, rows };
}

/**
 * S32-07: ids of the grants past their last day that are not closed and still have something left
 * (spends on cancelled orders do not count), after `after` in id order. Read only, no lock:
 * closeGrant decides again under the billing lock.
 */
export async function expiredOpenGrantIds(
  tx: Tx,
  today: string,
  after: string | undefined,
  limit: number,
): Promise<string[]> {
  const keyset = after === undefined ? sql`` : sql`AND g.id > ${after}::uuid`;
  const found = await list<{ id: string }>(
    tx,
    sql`SELECT g.id::text AS "id"
      FROM customer_payments g
      WHERE g.tenant_id = ${TENANT}
        AND g.kind = 'grant'
        AND g.expires_on < ${today}::date
        AND NOT EXISTS (SELECT 1 FROM customer_payments c
          WHERE c.tenant_id = g.tenant_id AND c.kind = 'grant_close' AND c.grant_id = g.id)
        AND g.amount_vnd > coalesce((SELECT sum(p.amount_vnd)
          FROM customer_payments p
          JOIN customer_orders o ON o.tenant_id = p.tenant_id AND o.id = p.order_id
          WHERE p.tenant_id = g.tenant_id AND p.kind = 'credit' AND p.grant_id = g.id
            AND o.status = 'active'), 0)
        ${keyset}
      ORDER BY g.id
      LIMIT ${limit}`,
  );
  return found.map((row) => row.id);
}

export type PostGrantResult =
  | { ok: true; grantId: string; created: boolean }
  | { ok: false; code: 'GRANT_EXPIRY_IN_PAST' | 'GRANT_NOT_FOUND' | 'GRANT_ITEM_NOT_VOUCHER' };

/**
 * Adds balance to the kept customer as a `grant` row. A voucher grant names its order item and is
 * idempotent on it (a second call returns the first grant with `created: false`); an item that is not
 * a voucher line is `GRANT_ITEM_NOT_VOUCHER`. Expiring today is
 * allowed (the last day is inclusive); an earlier day is refused. When the item's grant belongs to a
 * customer outside the kept customer's lineage the call returns `GRANT_NOT_FOUND` and never its id.
 */
export async function postGrant(
  tx: Tx,
  input: {
    kept: string;
    branchId: string;
    amountVnd: number;
    source: GrantSource;
    reason: string;
    expiresOn: string | null;
    orderItemId: string | null;
    actorUserId: string;
  },
): Promise<PostGrantResult> {
  const amount = shared.paymentAmountSchema.safeParse(input.amountVnd);
  if (!amount.success) throw new RangeError(`grant amount is not valid: ${input.amountVnd}`);
  const reason = shared.billingReasonSchema.safeParse(input.reason);
  if (!reason.success) throw new RangeError('grant reason is not valid');
  if (!(shared.CUSTOMER_GRANT_SOURCES as readonly string[]).includes(input.source)) {
    throw new RangeError(`unknown grant source: ${input.source}`);
  }
  if (input.expiresOn !== null && !validDay(input.expiresOn)) {
    throw new RangeError(`expiresOn must be YYYY-MM-DD: ${input.expiresOn}`);
  }
  if ((input.source === 'voucher') !== (input.orderItemId !== null)) {
    throw new RangeError('a voucher grant needs an order item, any other grant must not have one');
  }
  await lockCustomerBilling(tx, input.kept);
  if (input.orderItemId !== null) {
    const item = await list<{ kind: string }>(
      tx,
      sql`SELECT kind FROM customer_order_items
        WHERE tenant_id = ${TENANT} AND id = ${input.orderItemId}::uuid`,
    );
    if (item[0]?.kind !== 'voucher') return { ok: false, code: 'GRANT_ITEM_NOT_VOUCHER' };
  }
  const state = await readBalanceState(tx, input.kept);
  if (input.expiresOn !== null && input.expiresOn < state.today) {
    return { ok: false, code: 'GRANT_EXPIRY_IN_PAST' };
  }
  const grantId = uuidv7();
  const onConflict =
    input.orderItemId === null
      ? sql``
      : sql`ON CONFLICT (tenant_id, order_item_id) WHERE order_item_id IS NOT NULL DO NOTHING`;
  const inserted = await list<{ id: string }>(
    tx,
    sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_source, expires_on,
        order_item_id, reason, actor_user_id)
      VALUES (${grantId}::uuid, ${TENANT}, ${input.kept}::uuid, ${input.branchId}::uuid,
        ${amount.data}::bigint, 'grant', 'grant', ${input.source}::text,
        ${input.expiresOn}::date, ${input.orderItemId}::uuid, ${reason.data}::text,
        ${input.actorUserId}::uuid)
      ${onConflict}
      RETURNING id::text AS "id"`,
  );
  if (inserted.length > 0) return { ok: true, grantId: inserted[0]!.id, created: true };
  const existing = await list<{ id: string }>(
    tx,
    sql`SELECT id::text AS "id" FROM customer_payments
      WHERE tenant_id = ${TENANT} AND kind = 'grant' AND order_item_id = ${input.orderItemId}::uuid
        AND customer_id = ANY (${customerLineage(sql`${input.kept}::uuid`)})`,
  );
  if (existing.length === 0) return { ok: false, code: 'GRANT_NOT_FOUND' };
  return { ok: true, grantId: existing[0]!.id, created: false };
}

export type CloseGrantResult =
  | { ok: true; status: 'closed'; closeId: string; amountVnd: number }
  | { ok: true; status: 'already' | 'nothing_left' }
  | { ok: false; code: 'GRANT_NOT_FOUND' | 'GRANT_IN_USE' | 'GRANT_NOT_EXPIRED' };

/**
 * Ends a grant with a `grant_close` row for what is left. `expired` needs the last day to have
 * passed (the system may close it: actor null); `voided` needs a person and no spend at all.
 * `kept` is derived from the grant's customer when not given.
 */
export async function closeGrant(
  tx: Tx,
  input: {
    grantId: string;
    reason: shared.GrantCloseReason;
    kept?: string;
    actorUserId: string | null;
    note?: string;
  },
): Promise<CloseGrantResult> {
  if (input.reason !== 'expired' && input.reason !== 'voided') {
    throw new RangeError(`unknown close reason: ${String(input.reason)}`);
  }
  if (input.actorUserId === null && input.reason !== 'expired') {
    throw new RangeError('only an expiry may be closed without an actor');
  }
  let note: string | null = null;
  if (input.note !== undefined) {
    const parsed = shared.billingReasonSchema.safeParse(input.note);
    if (!parsed.success) throw new RangeError('close note is not valid');
    note = parsed.data;
  }
  if (!uuid.safeParse(input.grantId).success) return { ok: false, code: 'GRANT_NOT_FOUND' };
  let kept = input.kept;
  if (kept === undefined) {
    const owner = await list<{ kept: string }>(
      tx,
      sql`SELECT coalesce(c.merged_into_id, c.id)::text AS "kept"
        FROM customer_payments g
        JOIN customers c ON c.tenant_id = g.tenant_id AND c.id = g.customer_id
        WHERE g.tenant_id = ${TENANT} AND g.id = ${input.grantId}::uuid AND g.kind = 'grant'`,
    );
    if (owner.length === 0) return { ok: false, code: 'GRANT_NOT_FOUND' };
    kept = owner[0]!.kept;
  }
  await lockCustomerBilling(tx, kept);
  const state = await readBalanceState(tx, kept);
  const grantId = input.grantId.toLowerCase();
  const plan = shared.planGrantClose(state, grantId, input.reason);
  switch (plan.kind) {
    case 'not_found':
      return { ok: false, code: 'GRANT_NOT_FOUND' };
    case 'in_use':
      return { ok: false, code: 'GRANT_IN_USE' };
    case 'not_expired':
      return { ok: false, code: 'GRANT_NOT_EXPIRED' };
    case 'already':
    case 'nothing_left':
      return { ok: true, status: plan.kind };
    case 'close':
      break;
  }
  const closeId = uuidv7();
  const inserted = await list<{ id: string }>(
    tx,
    sql`INSERT INTO customer_payments
      (id, tenant_id, customer_id, branch_id, amount_vnd, method, kind, grant_id, close_reason,
        reason, actor_user_id)
      SELECT ${closeId}::uuid, g.tenant_id, g.customer_id, g.branch_id, ${plan.amountVnd}::bigint,
        'grant', 'grant_close', g.id, ${input.reason}::text, ${note}::text,
        ${input.actorUserId}::uuid
      FROM customer_payments g
      WHERE g.tenant_id = ${TENANT} AND g.id = ${grantId}::uuid AND g.kind = 'grant'
      ON CONFLICT (tenant_id, grant_id) WHERE kind = 'grant_close' DO NOTHING
      RETURNING id::text AS "id"`,
  );
  if (inserted.length === 0) return { ok: true, status: 'already' };
  return { ok: true, status: 'closed', closeId: inserted[0]!.id, amountVnd: plan.amountVnd };
}

export interface GrantRecord {
  id: string;
  customerId: string;
  branchId: string;
  amountVnd: number;
  source: GrantSource;
  expiresOn: string | null;
}

/** A grant in the kept customer's lineage, for the service's scope checks; undefined when none. */
export async function findGrant(
  tx: Tx,
  kept: string,
  grantId: string,
): Promise<GrantRecord | undefined> {
  if (!uuid.safeParse(grantId).success) return undefined;
  const rows = await list<{
    id: string;
    customerId: string;
    branchId: string;
    amount: string;
    source: GrantSource;
    expiresOn: string | null;
  }>(
    tx,
    sql`SELECT g.id::text AS "id", g.customer_id::text AS "customerId", g.branch_id::text AS "branchId",
        g.amount_vnd::text AS "amount", g.grant_source AS "source", g.expires_on::text AS "expiresOn"
      FROM customer_payments g
      WHERE g.tenant_id = ${TENANT} AND g.id = ${grantId}::uuid AND g.kind = 'grant'
        AND g.customer_id = ANY (${customerLineage(sql`${kept}::uuid`)})`,
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  return {
    id: row.id,
    customerId: row.customerId,
    branchId: row.branchId,
    amountVnd: shared.vndFromText(row.amount),
    source: row.source,
    expiresOn: row.expiresOn,
  };
}

/** What cancelling `orderId` would give back or lose, read under the billing lock. */
export async function readCancelRelease(
  tx: Tx,
  kept: string,
  orderId: string,
): Promise<shared.CancelRelease> {
  await lockCustomerBilling(tx, kept);
  return shared.cancelRelease(await readBalanceState(tx, kept), orderId.toLowerCase());
}
