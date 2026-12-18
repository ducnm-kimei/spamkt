// S20-04a: customer portal order history (phase 2). The strict objects are the leak guard: no staff
// id or name, no cancel reason, no version, no service id reach the customer.
import { z } from 'zod';
import {
  CUSTOMER_ORDER_ITEM_KINDS,
  CUSTOMER_ORDER_STATUSES,
  ORDER_PAGE_MAX,
} from './customer-billing.ts';

export const portalOrderItemSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum(CUSTOMER_ORDER_ITEM_KINDS),
  name: z.string().nullable(),
  unitPriceVnd: z.int().min(0),
});

export const portalOrderSchema = z.strictObject({
  id: z.uuid(),
  branchName: z.string(),
  status: z.enum(CUSTOMER_ORDER_STATUSES),
  createdAt: z.iso.datetime(),
  totalVnd: z.int().min(0),
  items: z.array(portalOrderItemSchema),
});

export const portalOrderListSchema = z.strictObject({
  items: z.array(portalOrderSchema).max(ORDER_PAGE_MAX),
  nextCursor: z.string().nullable(),
  totalSpentVnd: z.int().min(0),
});

export type PortalOrder = z.infer<typeof portalOrderSchema>;
export type PortalOrderList = z.infer<typeof portalOrderListSchema>;
