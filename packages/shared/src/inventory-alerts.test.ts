import { describe, expect, it } from 'vitest';
import {
  MIN_LEVELS_MAX_LINES,
  minLevelPageSchema,
  minLevelSchema,
  minLevelsPutBodySchema,
  minLevelsPutResultSchema,
} from './inventory-alerts.ts';

const warehouseId = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6b';
const productId = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6c';
const line = { productId, minQuantity: '0', expectedVersion: 0 };
const body = { warehouseId, levels: [line] };
const level = {
  warehouseId,
  productId,
  productCode: 'P1',
  productName: 'Product 1',
  baseUnit: 'ml',
  minQuantity: '0.000',
  version: 1,
};

describe('stock min level contracts', () => {
  it.each(['0', '0.001', '1', '99999999999.999'])('accepts quantity %s', (minQuantity) => {
    expect(minLevelSchema.safeParse({ ...level, minQuantity }).success).toBe(true);
    expect(
      minLevelsPutBodySchema.safeParse({
        ...body,
        levels: [{ ...line, minQuantity }],
      }).success,
    ).toBe(true);
  });

  it.each(['-1', '1.0001', '1e3', '100000000000', '', '.001', '1.', ' 1', 1])(
    'rejects quantity %j',
    (minQuantity) => {
      expect(minLevelSchema.safeParse({ ...level, minQuantity }).success).toBe(false);
      expect(
        minLevelsPutBodySchema.safeParse({
          ...body,
          levels: [{ ...line, minQuantity }],
        }).success,
      ).toBe(false);
    },
  );

  it('allows removal and version zero only in requests', () => {
    expect(
      minLevelsPutBodySchema.parse({
        ...body,
        levels: [{ ...line, minQuantity: null, expectedVersion: 1 }],
      }).levels[0]!.minQuantity,
    ).toBeNull();
    expect(minLevelsPutBodySchema.parse(body)).toEqual(body);
    for (const expectedVersion of [-1, 0.5, '1'])
      expect(
        minLevelsPutBodySchema.safeParse({ ...body, levels: [{ ...line, expectedVersion }] })
          .success,
      ).toBe(false);
    for (const version of [0, -1, 1.5])
      expect(minLevelSchema.safeParse({ ...level, version }).success).toBe(false);
    expect(minLevelSchema.safeParse({ ...level, minQuantity: null }).success).toBe(false);
  });

  it('requires one to 200 lines', () => {
    expect(MIN_LEVELS_MAX_LINES).toBe(200);
    expect(minLevelsPutBodySchema.safeParse({ ...body, levels: [] }).success).toBe(false);
    expect(
      minLevelsPutBodySchema.safeParse({ ...body, levels: Array(200).fill(line) }).success,
    ).toBe(true);
    expect(
      minLevelsPutBodySchema.safeParse({ ...body, levels: Array(201).fill(line) }).success,
    ).toBe(false);
  });

  it('validates ids and rejects extra keys at every object boundary', () => {
    const page = { items: [level], nextCursor: null };
    const result = { items: [level], removedProductIds: [productId] };
    expect(minLevelPageSchema.parse(page)).toEqual(page);
    expect(minLevelsPutResultSchema.parse(result)).toEqual(result);
    for (const invalid of [
      { ...body, name: 'private' },
      { ...body, warehouseId: 'bad' },
      { ...body, levels: [{ ...line, productId: 'bad' }] },
      { ...body, levels: [{ ...line, extra: true }] },
    ])
      expect(minLevelsPutBodySchema.safeParse(invalid).success).toBe(false);
    expect(minLevelSchema.safeParse({ ...level, extra: true }).success).toBe(false);
    expect(minLevelPageSchema.safeParse({ ...page, extra: true }).success).toBe(false);
    expect(
      minLevelPageSchema.safeParse({ ...page, items: [{ ...level, extra: true }] }).success,
    ).toBe(false);
    expect(minLevelsPutResultSchema.safeParse({ ...result, extra: true }).success).toBe(false);
    expect(
      minLevelsPutResultSchema.safeParse({ ...result, removedProductIds: ['bad'] }).success,
    ).toBe(false);
  });
});
