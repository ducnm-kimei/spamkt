// S19-02a (T3/T4): customer order/payment ledger rules. debt = active orders - net collected;
// revenue = cash basis by Vietnam calendar day. Money is integer VND, no DB or API here.
import { z } from 'zod';
import { isWellFormedText } from './auth.ts';
import { localDayUtcRange } from './booking-time.ts';

export const CUSTOMER_ORDER_STATUSES = ['active', 'cancelled'] as const;
export const CUSTOMER_ORDER_ITEM_KINDS = ['service', 'package', 'product', 'voucher'] as const;
export const CUSTOMER_PAYMENT_KINDS = ['payment', 'reversal', 'credit'] as const;
/** Cash methods: money really collected at the counter. */
export const CUSTOMER_PAYMENT_METHODS = ['cash', 'transfer', 'card'] as const;
/** Ledger methods: cash methods plus `credit`, which applies the customer's existing credit to one order. */
export const CUSTOMER_PAYMENT_RECORD_METHODS = [...CUSTOMER_PAYMENT_METHODS, 'credit'] as const;
/** Every row the ledger may hold: `grant` adds balance (not money collected), `grant_close` ends a grant. */
export const CUSTOMER_LEDGER_KINDS = [...CUSTOMER_PAYMENT_KINDS, 'grant', 'grant_close'] as const;
export const CUSTOMER_LEDGER_METHODS = [...CUSTOMER_PAYMENT_RECORD_METHODS, 'grant'] as const;
export const CUSTOMER_GRANT_SOURCES = [
  'voucher',
  'session_conversion',
  'service_return',
  'product_return',
  'adjustment',
] as const;
export const CUSTOMER_GRANT_CLOSE_REASONS = ['expired', 'voided'] as const;
/** S33-02: where returned goods go: back to stock, or thrown away. A returned service has none. */
export const CUSTOMER_RETURN_HANDLINGS = ['restock', 'discard'] as const;

export type CustomerOrderStatus = (typeof CUSTOMER_ORDER_STATUSES)[number];
export type CustomerPaymentKind = (typeof CUSTOMER_PAYMENT_KINDS)[number];
export type CustomerPaymentMethod = (typeof CUSTOMER_PAYMENT_METHODS)[number];
export type CustomerPaymentRecordMethod = (typeof CUSTOMER_PAYMENT_RECORD_METHODS)[number];
export type CustomerReturnHandling = (typeof CUSTOMER_RETURN_HANDLINGS)[number];

export const ORDER_ITEMS_MIN = 1;
export const ORDER_ITEMS_MAX = 20;
export const MAX_UNIT_PRICE_VND = 2_147_483_647;
export const ORDER_ITEM_QUANTITY_MAX = 999;
/** Every order line can be split once: part restocked, part discarded. */
export const ORDER_RETURN_LINES_MAX = 2 * ORDER_ITEMS_MAX;
export const MAX_PAYMENT_VND = ORDER_ITEMS_MAX * MAX_UNIT_PRICE_VND;
export const BILLING_REASON_MAX = 300;
export const ORDER_PAGE_DEFAULT = 30;
export const ORDER_PAGE_MAX = 50;

export const CUSTOMER_ORDER_ERROR_CODES = {
  BRANCH_UNAVAILABLE: 'BRANCH_UNAVAILABLE',
  ORDER_SERVICE_UNAVAILABLE: 'ORDER_SERVICE_UNAVAILABLE',
  ORDER_CUSTOMER_MISMATCH: 'ORDER_CUSTOMER_MISMATCH',
  ORDER_NOT_EDITABLE: 'ORDER_NOT_EDITABLE',
  ORDER_PACKAGE_UNAVAILABLE: 'ORDER_PACKAGE_UNAVAILABLE',
  ORDER_PACKAGE_ALREADY_SOLD: 'ORDER_PACKAGE_ALREADY_SOLD',
  ORDER_PRODUCT_UNAVAILABLE: 'ORDER_PRODUCT_UNAVAILABLE',
  ORDER_WAREHOUSE_REQUIRED: 'ORDER_WAREHOUSE_REQUIRED',
  ORDER_WAREHOUSE_UNAVAILABLE: 'ORDER_WAREHOUSE_UNAVAILABLE',
  ORDER_INSUFFICIENT_STOCK: 'ORDER_INSUFFICIENT_STOCK',
  ORDER_TOO_MANY_LOTS: 'ORDER_TOO_MANY_LOTS',
  ORDER_VOUCHER_UNAVAILABLE: 'ORDER_VOUCHER_UNAVAILABLE',
  ORDER_VOUCHER_PRICE_CHANGED: 'ORDER_VOUCHER_PRICE_CHANGED',
  ORDER_VOUCHER_MIXED: 'ORDER_VOUCHER_MIXED',
  VOUCHER_IN_USE: 'VOUCHER_IN_USE',
  VOUCHER_VOIDED: 'VOUCHER_VOIDED',
  VOUCHER_EXPIRED: 'VOUCHER_EXPIRED',
  ORDER_RETURN_UNPAID: 'ORDER_RETURN_UNPAID',
  RETURN_ITEM_NOT_FOUND: 'RETURN_ITEM_NOT_FOUND',
  RETURN_ITEM_NOT_RETURNABLE: 'RETURN_ITEM_NOT_RETURNABLE',
  RETURN_HANDLING_INVALID: 'RETURN_HANDLING_INVALID',
  RETURN_QUANTITY_EXCEEDED: 'RETURN_QUANTITY_EXCEEDED',
} as const;

/** Idempotency-Key header of order creation: 1..100 printable ASCII characters, no space
 * (matches the customer_orders.idempotency_key length CHECK). */
export const ORDER_IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,100}$/;

export const CUSTOMER_PAYMENT_ERROR_CODES = {
  PAYMENT_ALREADY_REVERSED: 'PAYMENT_ALREADY_REVERSED',
  PAYMENT_NOT_REVERSIBLE: 'PAYMENT_NOT_REVERSIBLE',
  PAYMENT_CREDIT_IN_USE: 'PAYMENT_CREDIT_IN_USE',
  CREDIT_INSUFFICIENT: 'CREDIT_INSUFFICIENT',
  CREDIT_EXCEEDS_REMAINING: 'CREDIT_EXCEEDS_REMAINING',
  VOUCHER_IN_USE: 'VOUCHER_IN_USE',
  VOUCHER_VOIDED: 'VOUCHER_VOIDED',
  VOUCHER_EXPIRED: 'VOUCHER_EXPIRED',
} as const;

/** S33-04: refusals of voiding a balance adjustment. */
export const CUSTOMER_BALANCE_ERROR_CODES = {
  GRANT_IN_USE: 'GRANT_IN_USE',
  GRANT_ALREADY_CLOSED: 'GRANT_ALREADY_CLOSED',
  GRANT_NOT_ADJUSTMENT: 'GRANT_NOT_ADJUSTMENT',
} as const;

const uuid = z.uuid().transform((id) => id.toLowerCase());
const unitPriceVnd = z.int().min(0).max(MAX_UNIT_PRICE_VND);

const serviceOrderItemSchema = z.strictObject({
  kind: z.literal('service'),
  serviceId: uuid,
  unitPriceVnd,
});
const packageOrderItemSchema = z.strictObject({
  kind: z.literal('package'),
  customerPackageId: uuid,
  unitPriceVnd,
});

const productOrderItemSchema = z
  .strictObject({
    kind: z.literal('product'),
    productId: uuid,
    quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
    unitPriceVnd,
  })
  .refine(
    (line) => line.unitPriceVnd * line.quantity <= MAX_UNIT_PRICE_VND,
    'line total above the maximum',
  );

/** S32-04: a voucher line carries only the id and the price the cashier saw; the server copies the
 * name, face value and validity from the catalogue into the line (immutable snapshot). */
const voucherOrderItemSchema = z.strictObject({
  kind: z.literal('voucher'),
  voucherId: uuid,
  unitPriceVnd: z.int().min(1).max(MAX_UNIT_PRICE_VND),
});

/** Order lines: 1..20 items, each a service, a package, a voucher or a retail product (quantity
 * 1..999) with an integer VND unit price; a product appears at most once (a voucher may repeat). */
export const orderItemsSchema = z
  .array(
    z.discriminatedUnion('kind', [
      serviceOrderItemSchema,
      packageOrderItemSchema,
      productOrderItemSchema,
      voucherOrderItemSchema,
    ]),
  )
  .min(ORDER_ITEMS_MIN)
  .max(ORDER_ITEMS_MAX)
  .refine((items) => {
    const productIds = items.flatMap((item) => (item.kind === 'product' ? [item.productId] : []));
    return new Set(productIds).size === productIds.length;
  }, 'duplicate product');
export type OrderItemInput = z.infer<typeof orderItemsSchema>[number];

export const paymentAmountSchema = z.int().min(1).max(MAX_PAYMENT_VND);

export const billingReasonSchema = z
  .string()
  .refine((s) => !s.includes('\u0000') && isWellFormedText(s), 'NUL or lone surrogate')
  .transform((s) => s.trim())
  .refine((s) => {
    const length = [...s].length;
    return length >= 1 && length <= BILLING_REASON_MAX;
  }, `1-${BILLING_REASON_MAX} characters`);

/** warehouseId names the warehouse the product lines are issued from (S25-03); it is only allowed
 * when the order has a product line. */
export const createCustomerOrderBodySchema = z
  .strictObject({
    branchId: uuid,
    items: orderItemsSchema,
    warehouseId: uuid.optional(),
  })
  .refine(
    (body) => body.warehouseId === undefined || body.items.some((item) => item.kind === 'product'),
    'warehouse without product line',
  );

/** Body of the ORDER_INSUFFICIENT_STOCK error: per product the requested quantity, the quantity
 * available in the chosen warehouse (decimal text) and up to 20 other warehouses that could cover it. */
export const orderShortageDetailsSchema = z.strictObject({
  shortages: z
    .array(
      z.strictObject({
        productId: uuid,
        requested: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
        available: z.string(),
        otherWarehouses: z
          .array(
            z.strictObject({
              warehouseId: uuid,
              name: z.string(),
              branchId: uuid,
              available: z.string(),
            }),
          )
          .max(20),
      }),
    )
    .min(1)
    .max(ORDER_ITEMS_MAX),
});
export type OrderShortageDetails = z.infer<typeof orderShortageDetailsSchema>;
export const cancelCustomerOrderBodySchema = z.strictObject({
  reason: billingReasonSchema,
  reversePayments: z.boolean().optional(),
});
/** S33-03: returns part of an order. `valueVnd` is the balance given for the whole line, not per
 * unit. `handling` is required for a product line and must be absent or null for a service line (the
 * server checks it against the order: 422 RETURN_HANDLING_INVALID). */
export const createOrderReturnBodySchema = z.strictObject({
  reason: billingReasonSchema,
  lines: z
    .array(
      z.strictObject({
        orderItemId: uuid,
        quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
        valueVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND),
        handling: z
          .enum(CUSTOMER_RETURN_HANDLINGS)
          .nullish()
          .transform((handling) => handling ?? null),
      }),
    )
    .min(1)
    .max(ORDER_RETURN_LINES_MAX),
});
export const recordCustomerPaymentBodySchema = z
  .strictObject({
    branchId: uuid,
    amountVnd: paymentAmountSchema,
    method: z.enum(CUSTOMER_PAYMENT_RECORD_METHODS),
    orderId: uuid.nullable().optional(),
  })
  .refine(
    (body) => body.method !== 'credit' || (body.orderId !== null && body.orderId !== undefined),
    'credit requires an order',
  );
export const reverseCustomerPaymentBodySchema = z.strictObject({
  reason: billingReasonSchema,
});
/** S33-04: adds balance by hand. No expiry: an adjustment never expires. */
export const adjustCustomerBalanceBodySchema = z.strictObject({
  branchId: uuid,
  amountVnd: paymentAmountSchema,
  reason: billingReasonSchema,
});
export const voidBalanceAdjustmentBodySchema = z.strictObject({
  reason: billingReasonSchema,
});
/** Reply of both adjustment routes. No reason. */
export const balanceAdjustmentSchema = z.strictObject({
  grantId: z.uuid(),
  branchId: z.uuid(),
  amountVnd: z.int().min(1),
  status: z.enum(['open', 'voided']),
});
export type BalanceAdjustment = z.infer<typeof balanceAdjustmentSchema>;
export const customerOrderListQuerySchema = z.strictObject({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(ORDER_PAGE_MAX).default(ORDER_PAGE_DEFAULT),
});

/** A calendar day `YYYY-MM-DD` that exists (2026-02-31 does not). */
const localDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => {
    const parsed = new Date(`${d}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === d &&
      parsed.getUTCFullYear() >= 2000
    );
  }, 'not a real day');

/** S25-05a: recent orders of one branch; `from`/`to` are Vietnam calendar days (inclusive). */
export const branchOrderListQuerySchema = z
  .strictObject({
    branchId: uuid,
    from: localDateSchema.optional(),
    to: localDateSchema.optional(),
    createdBy: uuid.optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(ORDER_PAGE_MAX).default(ORDER_PAGE_DEFAULT),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, 'from after to');
export type BranchOrderListQuery = z.infer<typeof branchOrderListQuerySchema>;

export const customerOrderItemSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(CUSTOMER_ORDER_ITEM_KINDS),
  serviceId: z.uuid().nullable(),
  serviceName: z.string().nullable(),
  customerPackageId: z.uuid().nullable(),
  packageTitle: z.string().nullable(),
  unitPriceVnd: z.int().min(0),
  quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
  productId: z.uuid().nullable(),
  productName: z.string().nullable(),
  voucherId: z.uuid().nullable(),
  voucherName: z.string().nullable(),
  faceValueVnd: z.int().min(1).nullable(),
  validDays: z.int().min(1).max(3650).nullable(),
});
export const customerOrderSchema = z.strictObject({
  id: z.uuid(),
  branchId: z.uuid(),
  branchName: z.string(),
  status: z.enum(CUSTOMER_ORDER_STATUSES),
  cancelReason: z.string().nullable(),
  version: z.int(),
  createdBy: z.uuid(),
  createdByName: z.string().nullable(),
  createdAt: z.iso.datetime(),
  totalVnd: z.int().min(0),
  items: z.array(customerOrderItemSchema),
});
/** S33-03: one recorded return. No reason and no cost. */
export const orderReturnSchema = z.strictObject({
  orderId: z.uuid(),
  totalValueVnd: z.int().min(0),
  lines: z
    .array(
      z.strictObject({
        id: z.uuid(),
        lineNo: z.int().min(1),
        orderItemId: z.uuid(),
        quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
        valueVnd: z.int().min(0).max(MAX_UNIT_PRICE_VND),
        handling: z.enum(CUSTOMER_RETURN_HANDLINGS).nullable(),
        grantId: z.uuid().nullable(),
      }),
    )
    .min(1)
    .max(ORDER_RETURN_LINES_MAX),
});
/** S33-05a: one line of the return history. No grant id and no cost. */
export const orderReturnEntrySchema = z.strictObject({
  id: z.uuid(),
  orderItemId: z.uuid(),
  quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
  valueVnd: z.int().min(0),
  handling: z.enum(CUSTOMER_RETURN_HANDLINGS).nullable(),
  reason: z.string(),
  actorName: z.string().nullable(),
  createdAt: z.string(),
});
export const orderReturnListSchema = z.strictObject({
  /** Over the whole ledger, whatever the page. Lines never returned are absent. */
  returned: z
    .array(z.strictObject({ orderItemId: z.uuid(), quantity: z.int().min(1) }))
    .max(ORDER_ITEMS_MAX),
  /** Why a cancel is refused (Q-106); null when it is not, or on a cancelled order. */
  cancelBlockedBy: z.enum(['returned', 'converted']).nullable(),
  items: z.array(orderReturnEntrySchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
export const customerOrderListSchema = z.strictObject({
  items: z.array(customerOrderSchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
/** An order of the branch list: the order plus the kept customer's id and (phone-masked) name. No phone. */
export const branchOrderSchema = customerOrderSchema.extend({
  customerId: z.uuid(),
  customerName: z.string().nullable(),
});
export const branchOrderListSchema = z.strictObject({
  items: z.array(branchOrderSchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
export const customerPaymentSchema = z.strictObject({
  id: z.uuid(),
  orderId: z.uuid().nullable(),
  branchId: z.uuid(),
  branchName: z.string(),
  amountVnd: z.int().min(1),
  method: z.enum(CUSTOMER_PAYMENT_RECORD_METHODS),
  kind: z.enum(CUSTOMER_PAYMENT_KINDS),
  reversesPaymentId: z.uuid().nullable(),
  reason: z.string().nullable(),
  actorUserId: z.uuid(),
  actorName: z.string().nullable(),
  createdAt: z.iso.datetime(),
  reversed: z.boolean(),
});
export const customerPaymentListSchema = z.strictObject({
  items: z.array(customerPaymentSchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});
export const debtSummarySchema = z.strictObject({
  orderedVnd: z.int().min(0),
  collectedVnd: z.int(),
  debtVnd: z.int(),
  creditVnd: z.int().min(0),
});
/**
 * S32-03: one grant of the balance. No reason, actor, order line or source label: clients use `open`.
 * S32-06: `voucherName` is the voucher line's snapshot name; null for a grant from another source.
 */
export const billingGrantSchema = z.strictObject({
  id: z.uuid(),
  amountVnd: z.int().min(1),
  remainingVnd: z.int().min(0),
  expiresOn: localDateSchema.nullable(),
  open: z.boolean(),
  voucherName: z.string().nullable(),
});
/**
 * Billing summary: `creditAvailableVnd` is the whole balance (cash credit + open grants). The split,
 * what grants already paid on active orders and every grant (open first, V3 spend order) follow.
 */
export const billingSummarySchema = debtSummarySchema.extend({
  creditAvailableVnd: z.int().min(0),
  cashCreditVnd: z.int().min(0),
  grantCreditVnd: z.int().min(0),
  grantAppliedVnd: z.int().min(0),
  grants: z.array(billingGrantSchema),
});
/** One slice of a credit spend: `grantId` null is cash credit. */
export const creditAllocationSchema = z.strictObject({
  grantId: z.uuid().nullable(),
  amountVnd: z.int().min(1),
});
/** Reply of POST payments: the first ledger row, plus the allocations when `method` is `credit`. */
export const recordedCustomerPaymentSchema = customerPaymentSchema.extend({
  allocations: z.array(creditAllocationSchema).min(1).optional(),
});
export type CustomerOrderItem = z.infer<typeof customerOrderItemSchema>;
export type CustomerOrder = z.infer<typeof customerOrderSchema>;
export type CustomerOrderList = z.infer<typeof customerOrderListSchema>;
export type OrderReturn = z.infer<typeof orderReturnSchema>;
export type OrderReturnEntry = z.infer<typeof orderReturnEntrySchema>;
export type OrderReturnList = z.infer<typeof orderReturnListSchema>;
export type BranchOrder = z.infer<typeof branchOrderSchema>;
export type BranchOrderList = z.infer<typeof branchOrderListSchema>;
export type CustomerPayment = z.infer<typeof customerPaymentSchema>;
export type BillingGrant = z.infer<typeof billingGrantSchema>;
export type CreditAllocation = z.infer<typeof creditAllocationSchema>;
export type RecordedCustomerPayment = z.infer<typeof recordedCustomerPaymentSchema>;
export type CustomerPaymentList = z.infer<typeof customerPaymentListSchema>;

export interface DebtSummary {
  orderedVnd: number;
  collectedVnd: number;
  debtVnd: number;
  creditVnd: number;
}

export interface BillingSummary extends DebtSummary {
  /** The whole balance: cash credit plus the open grants. */
  creditAvailableVnd: number;
  /** Cash collected and not yet allocated to an active order (general payments, overpayments). */
  cashCreditVnd: number;
  /** Open grants minus what active orders spent from them. */
  grantCreditVnd: number;
  /** Σ grant spend on active orders: lowers debt, is not collected cash. */
  grantAppliedVnd: number;
  /** Every grant, open first in V3 spend order. */
  grants: BillingGrant[];
}

export interface LedgerEntry {
  kind: CustomerPaymentKind;
  amountVnd: number;
}

function addVnd(total: number, delta: number): number {
  const next = total + delta;
  if (!Number.isSafeInteger(next)) {
    throw new RangeError(`VND value is not a safe integer: ${next}`);
  }
  return next;
}

/** One line in VND: unit price times quantity (a missing quantity is 1). */
export function lineTotalVnd(item: { unitPriceVnd: number; quantity?: number }): number {
  const total = item.unitPriceVnd * (item.quantity ?? 1);
  if (!Number.isSafeInteger(total)) {
    throw new RangeError(`VND line total is not a safe integer: ${total}`);
  }
  return total;
}

/** Sum of the order lines' unit price times quantity in VND. */
export function orderTotalVnd(
  items: readonly { unitPriceVnd: number; quantity?: number }[],
): number {
  let total = 0;
  for (const item of items) total = addVnd(total, lineTotalVnd(item));
  return total;
}

/** Cash payments minus reversals; a credit application does not collect cash, so it counts 0. */
export function netCollectedVnd(entries: readonly LedgerEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.kind === 'payment') total = addVnd(total, entry.amountVnd);
    else if (entry.kind === 'reversal') total = addVnd(total, -entry.amountVnd);
    else if (entry.kind === 'credit') continue;
    else throw new RangeError(`unknown payment kind: ${String(entry.kind)}`);
  }
  return total;
}

/** Amount settled on one order: cash net of reversals plus credits applied to it. */
export function orderPaidVnd(entries: readonly LedgerEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.kind === 'payment' || entry.kind === 'credit') {
      total = addVnd(total, entry.amountVnd);
    } else if (entry.kind === 'reversal') total = addVnd(total, -entry.amountVnd);
    else throw new RangeError(`unknown payment kind: ${String(entry.kind)}`);
  }
  return total;
}

/** Cash collected and not yet allocated to active orders: general payments plus overpayments. */
export function availableCreditVnd(
  orders: readonly { id: string; status: CustomerOrderStatus; totalVnd: number }[],
  entries: readonly (LedgerEntry & { orderId: string | null })[],
): number {
  let cashNet = 0;
  const cashByOrder = new Map<string, number>();
  const creditByOrder = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind === 'payment' || entry.kind === 'reversal') {
      const delta = entry.kind === 'payment' ? entry.amountVnd : -entry.amountVnd;
      cashNet = addVnd(cashNet, delta);
      if (entry.orderId !== null) {
        cashByOrder.set(entry.orderId, addVnd(cashByOrder.get(entry.orderId) ?? 0, delta));
      }
    } else if (entry.kind === 'credit') {
      if (entry.orderId === null) throw new RangeError('credit entry without an order');
      creditByOrder.set(
        entry.orderId,
        addVnd(creditByOrder.get(entry.orderId) ?? 0, entry.amountVnd),
      );
    } else throw new RangeError(`unknown payment kind: ${String(entry.kind)}`);
  }
  let allocated = 0;
  for (const order of orders) {
    if (order.status !== 'active') continue;
    const used = Math.max(0, (cashByOrder.get(order.id) ?? 0) + (creditByOrder.get(order.id) ?? 0));
    allocated = addVnd(allocated, Math.min(order.totalVnd, used));
  }
  return Math.max(0, addVnd(cashNet, -allocated));
}

/**
 * Signed debt = ordered - collected - grant applied (S32-02a); creditVnd is what the customer
 * prepaid ("khách dư"). `collectedVnd` stays net cash: a grant spend lowers debt, it is not cash.
 */
export function debtFromTotals(
  orderedVnd: number,
  collectedVnd: number,
  grantAppliedVnd = 0,
): DebtSummary {
  if (
    !Number.isSafeInteger(orderedVnd) ||
    !Number.isSafeInteger(collectedVnd) ||
    !Number.isSafeInteger(grantAppliedVnd)
  ) {
    throw new RangeError('ordered, collected or grant-applied VND is not a safe integer');
  }
  const debtVnd = orderedVnd - collectedVnd - grantAppliedVnd;
  if (!Number.isSafeInteger(debtVnd)) {
    throw new RangeError(`VND debt is not a safe integer: ${debtVnd}`);
  }
  return {
    orderedVnd,
    collectedVnd,
    debtVnd,
    creditVnd: Math.max(0, -debtVnd),
  };
}

/** Only active orders count; every ledger entry counts (general payments included). */
export function customerDebt(
  orders: readonly {
    status: CustomerOrderStatus;
    items: readonly { unitPriceVnd: number; quantity?: number }[];
  }[],
  entries: readonly LedgerEntry[],
): DebtSummary {
  let orderedVnd = 0;
  for (const order of orders) {
    if (order.status === 'active') orderedVnd = addVnd(orderedVnd, orderTotalVnd(order.items));
  }
  return debtFromTotals(orderedVnd, netCollectedVnd(entries));
}

const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?Z$/;

function utcTimestampMs(text: string): number {
  const match = ISO_UTC_RE.exec(text);
  if (!match) throw new RangeError(`invalid UTC time stamp: ${text}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number((match[7] ?? '').replace('.', '').padEnd(3, '0').slice(0, 3));
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new RangeError(`invalid UTC time stamp: ${text}`);
  }
  return ms;
}

/** Cash-basis revenue in [fromDay 00:00, toDay+1 00:00) Vietnam time; may be negative. */
export function periodRevenueVnd(
  entries: readonly (LedgerEntry & { createdAt: string })[],
  fromDay: string,
  toDay: string,
): number {
  const startMs = localDayUtcRange(fromDay)[0];
  const endMs = localDayUtcRange(toDay)[1];
  if (fromDay > toDay) return 0;
  const inPeriod: LedgerEntry[] = [];
  for (const entry of entries) {
    const ms = utcTimestampMs(entry.createdAt);
    if (ms >= startMs && ms < endMs) {
      inPeriod.push({ kind: entry.kind, amountVnd: entry.amountVnd });
    }
  }
  return netCollectedVnd(inPeriod);
}

/** Kind check wins over the already-reversed check. */
export function reversalRefusal(
  originalKind: CustomerPaymentKind,
  alreadyReversed: boolean,
): 'PAYMENT_NOT_REVERSIBLE' | 'PAYMENT_ALREADY_REVERSED' | null {
  if (originalKind !== 'payment') return 'PAYMENT_NOT_REVERSIBLE';
  if (alreadyReversed) return 'PAYMENT_ALREADY_REVERSED';
  return null;
}

/** Database sums arrive as text; accepts a safe integer written as decimal digits, else throws. */
export function vndFromText(text: string): number {
  if (!/^-?\d+$/.test(text)) throw new RangeError(`not an integer VND amount: ${text}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`VND amount is not a safe integer: ${text}`);
  }
  return value === 0 ? 0 : value;
}
