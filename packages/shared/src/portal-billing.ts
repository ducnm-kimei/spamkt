// S20-04a: customer portal order history (phase 2). The strict objects are the leak guard: no staff
// id or name, no cancel reason, no version, no service id reach the customer.
import { z } from 'zod';
import {
  CUSTOMER_ORDER_ITEM_KINDS,
  CUSTOMER_ORDER_STATUSES,
  CUSTOMER_PAYMENT_KINDS,
  CUSTOMER_PAYMENT_RECORD_METHODS,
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

export const portalOrderSchema = z.strictObject({
  id: z.uuid(),
  branchName: z.string(),
  status: z.enum(CUSTOMER_ORDER_STATUSES),
  createdAt: z.iso.datetime(),
  totalVnd: z.int().min(0),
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
});

export type PortalOrder = z.infer<typeof portalOrderSchema>;
export type PortalOrderList = z.infer<typeof portalOrderListSchema>;

// S20-04b: payment history. No reason, staff id or name, branch id or reversal link: a reversal is
// told apart by `kind`, and `amountVnd` is always positive.
export const portalPaymentSchema = z.strictObject({
  id: z.uuid(),
  orderId: z.uuid().nullable(),
  branchName: z.string(),
  amountVnd: z.int().min(1),
  method: z.enum(CUSTOMER_PAYMENT_RECORD_METHODS),
  kind: z.enum(CUSTOMER_PAYMENT_KINDS),
  createdAt: z.iso.datetime(),
  reversed: z.boolean(),
});

export const portalPaymentListSchema = z.strictObject({
  items: z.array(portalPaymentSchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
});

export type PortalPayment = z.infer<typeof portalPaymentSchema>;
export type PortalPaymentList = z.infer<typeof portalPaymentListSchema>;
