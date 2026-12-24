// S20-04a: customer portal order history (phase 2). The strict objects are the leak guard: no staff
// id or name, no cancel reason, no version, no service id reach the customer.
import { z } from 'zod';
import {
  CUSTOMER_GRANT_SOURCES,
  CUSTOMER_ORDER_ITEM_KINDS,
  CUSTOMER_ORDER_STATUSES,
  CUSTOMER_PAYMENT_KINDS,
  CUSTOMER_PAYMENT_RECORD_METHODS,
  ORDER_ITEMS_MAX,
  ORDER_ITEM_QUANTITY_MAX,
  ORDER_PAGE_DEFAULT,
  ORDER_PAGE_MAX,
} from './customer-billing.ts';

export const portalOrderItemSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(CUSTOMER_ORDER_ITEM_KINDS),
  name: z.string().nullable(),
  unitPriceVnd: z.int().min(0),
  quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
});

// S20-04b: payment history. No reason, staff id or name, branch id or reversal link: a reversal is
// told apart by `kind`, and `amountVnd` is always positive. `orderItems` names what the payment was
// for without exposing ids.
export const portalPaymentOrderItemSchema = z.strictObject({
  kind: z.enum(CUSTOMER_ORDER_ITEM_KINDS),
  name: z.string().nullable(),
  quantity: z.int().min(1).max(ORDER_ITEM_QUANTITY_MAX),
});

export const portalPaymentSchema = z.strictObject({
  id: z.uuid(),
  orderId: z.uuid().nullable(),
  branchName: z.string(),
  amountVnd: z.int().min(1),
  method: z.enum(CUSTOMER_PAYMENT_RECORD_METHODS),
  kind: z.enum(CUSTOMER_PAYMENT_KINDS),
  createdAt: z.iso.datetime(),
  reversed: z.boolean(),
  orderItems: z.array(portalPaymentOrderItemSchema).max(ORDER_ITEMS_MAX),
});

export const portalPaymentListSchema = z.strictObject({
  items: z.array(portalPaymentSchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});

export type PortalPaymentOrderItem = z.infer<typeof portalPaymentOrderItemSchema>;
export type PortalPayment = z.infer<typeof portalPaymentSchema>;
export type PortalPaymentList = z.infer<typeof portalPaymentListSchema>;

export const portalOrderSchema = z.strictObject({
  id: z.uuid(),
  branchName: z.string(),
  status: z.enum(CUSTOMER_ORDER_STATUSES),
  createdAt: z.iso.datetime(),
  totalVnd: z.int().min(0),
  paidVnd: z.int().min(0),
  remainingVnd: z.int(),
  payments: z.array(portalPaymentSchema),
  items: z.array(portalOrderItemSchema),
});

export const PORTAL_ORDER_TABS = ['treatment', 'product'] as const;
export type PortalOrderTab = (typeof PORTAL_ORDER_TABS)[number];

export const portalOrderListQuerySchema = z.strictObject({
  tab: z.enum(PORTAL_ORDER_TABS).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(ORDER_PAGE_MAX).default(ORDER_PAGE_DEFAULT),
});
export type PortalOrderListQuery = z.infer<typeof portalOrderListQuerySchema>;

export const portalOrderListSchema = z.strictObject({
  items: z.array(portalOrderSchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
  totalSpentVnd: z.int().min(0),
  creditAvailableVnd: z.int().min(0),
  /** S32-03: the two sources of `creditAvailableVnd`. The order and history lists carry totals
   *  only; entries come from balance-history. */
  cashCreditVnd: z.int().min(0),
  grantCreditVnd: z.int().min(0),
});

export type PortalOrder = z.infer<typeof portalOrderSchema>;
export type PortalOrderList = z.infer<typeof portalOrderListSchema>;

// Treatment history: purchased packages and completed single-service appointments, no order or
// service ids, no staff, no cancel reason.
export const PORTAL_TREATMENT_HISTORY_KINDS = ['package', 'appointment'] as const;
export const PORTAL_TREATMENT_HISTORY_STATUSES = [
  'active',
  'cancelled',
  'completed',
  'expired',
] as const;

export const portalTreatmentHistoryEntrySchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(PORTAL_TREATMENT_HISTORY_KINDS),
  name: z.string().nullable(),
  branchName: z.string(),
  at: z.iso.datetime(),
  priceVnd: z.int().min(0).nullable(),
  status: z.enum(PORTAL_TREATMENT_HISTORY_STATUSES),
  /** The customer package to open; null for a single visit or a cancelled package. */
  packageId: z.uuid().nullable(),
});

export const portalTreatmentHistoryQuerySchema = z.strictObject({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(ORDER_PAGE_MAX).default(ORDER_PAGE_DEFAULT),
});
export type PortalTreatmentHistoryQuery = z.infer<typeof portalTreatmentHistoryQuerySchema>;

export const portalTreatmentHistorySchema = z.strictObject({
  items: z.array(portalTreatmentHistoryEntrySchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
  totalSpentVnd: z.int().min(0),
  creditAvailableVnd: z.int().min(0),
  /** S32-03: the two sources of `creditAvailableVnd`. The order and history lists carry totals
   *  only; entries come from balance-history. */
  cashCreditVnd: z.int().min(0),
  grantCreditVnd: z.int().min(0),
});

export type PortalTreatmentHistoryEntry = z.infer<typeof portalTreatmentHistoryEntrySchema>;
export type PortalTreatmentHistory = z.infer<typeof portalTreatmentHistorySchema>;

// S33-06e: the customer's balance history. No reason, staff or order id, and no link from a spend
// to its grant (a grant entry's own id is its ledger row).
export const PORTAL_BALANCE_ENTRY_KINDS = ['grant', 'spend', 'expired', 'voided'] as const;

export const portalBalanceEntrySchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(PORTAL_BALANCE_ENTRY_KINDS),
  /** Where the balance came from; null for a spend of overpaid cash. */
  source: z.enum(CUSTOMER_GRANT_SOURCES).nullable(),
  amountVnd: z.int().min(1),
  at: z.iso.datetime(),
  branchName: z.string(),
  expiresOn: z.iso.date().nullable(),
  /** A spend on an order that was cancelled later. */
  orderCancelled: z.boolean(),
});

export const portalBalanceHistorySchema = z.strictObject({
  items: z.array(portalBalanceEntrySchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});

export type PortalBalanceEntry = z.infer<typeof portalBalanceEntrySchema>;
export type PortalBalanceHistory = z.infer<typeof portalBalanceHistorySchema>;
