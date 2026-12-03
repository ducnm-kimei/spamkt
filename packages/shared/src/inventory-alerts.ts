import { z } from 'zod';

export const MIN_LEVELS_MAX_LINES = 200;
export const minQuantitySchema = z.string().regex(/^\d{1,11}(\.\d{1,3})?$/);
export const minLevelSchema = z.strictObject({
  warehouseId: z.uuid(),
  productId: z.uuid(),
  productCode: z.string(),
  productName: z.string(),
  baseUnit: z.string(),
  minQuantity: minQuantitySchema,
  version: z.number().int().min(1),
});
export type MinLevel = z.infer<typeof minLevelSchema>;
export const minLevelPageSchema = z.strictObject({
  items: z.array(minLevelSchema),
  nextCursor: z.string().nullable(),
});
export type MinLevelPage = z.infer<typeof minLevelPageSchema>;
export const minLevelsPutBodySchema = z.strictObject({
  warehouseId: z.uuid(),
  levels: z
    .array(
      z.strictObject({
        productId: z.uuid(),
        minQuantity: minQuantitySchema.nullable(),
        expectedVersion: z.number().int().min(0),
      }),
    )
    .min(1)
    .max(MIN_LEVELS_MAX_LINES),
});
export type MinLevelsPutBody = z.infer<typeof minLevelsPutBodySchema>;

export const minLevelsPutResultSchema = z.strictObject({
  items: z.array(minLevelSchema),
  removedProductIds: z.array(z.uuid()),
});
export type MinLevelsPutResult = z.infer<typeof minLevelsPutResultSchema>;

export const ALERT_LIST_KINDS = ['low_stock', 'expiring', 'expired'] as const;
export const alertCountsSchema = z.strictObject({
  lowStock: z.number().int().min(0),
  expiring: z.number().int().min(0),
  expired: z.number().int().min(0),
  pendingIssues: z.number().int().min(0),
});
const alertProduct = minLevelSchema.omit({ minQuantity: true, version: true });
export const lowStockAlertSchema = alertProduct.extend({
  kind: z.literal('low_stock'),
  quantity: z.string(),
  minQuantity: minQuantitySchema,
});
export const lotAlertSchema = alertProduct.extend({
  kind: z.enum(['expiring', 'expired']),
  lotCode: z.string(),
  expiryDate: z.iso.date(),
  quantity: z.string(),
  daysLeft: z.number().int(),
});
export type LowStockAlert = z.infer<typeof lowStockAlertSchema>;
export type LotAlert = z.infer<typeof lotAlertSchema>;
export const alertPageSchema = z.strictObject({
  counts: alertCountsSchema,
  items: z.array(z.union([lowStockAlertSchema, lotAlertSchema])),
  nextCursor: z.string().nullable(),
});
export type AlertPage = z.infer<typeof alertPageSchema>;
