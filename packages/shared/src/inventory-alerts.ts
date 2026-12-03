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
