// S32-04 P2: voucher catalogue contracts (migration 0131).
import { describe, expect, it } from 'vitest';
import {
  VOUCHER_ERROR_CODES,
  VOUCHER_MAX,
  VOUCHER_NAME_MAX,
  VOUCHER_VALID_DAYS_MAX,
  voucherCreateSchema,
  voucherListSchema,
  voucherOptionListSchema,
  voucherOptionSchema,
  voucherSchema,
  voucherUpdateSchema,
  voucherWarnings,
} from './index.ts';

const id = '0198b0f0-0000-7000-8000-000000000001';
const at = '2026-12-23T03:00:00.000Z';
const create = (over: Record<string, unknown> = {}) => ({
  name: 'Voucher 1 trieu',
  faceValueVnd: 1_000_000,
  salePriceVnd: 900_000,
  ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  id,
  name: 'Voucher 1 trieu',
  faceValueVnd: 1_000_000,
  salePriceVnd: 900_000,
  validDays: null,
  sortOrder: 0,
  status: 'active',
  version: 1,
  updatedAt: at,
  warnings: [],
  ...over,
});

describe('voucher constants', () => {
  it('pins the limits and the error codes', () => {
    expect(VOUCHER_NAME_MAX).toBe(120);
    expect(VOUCHER_MAX).toBe(100);
    expect(VOUCHER_VALID_DAYS_MAX).toBe(3650);
    expect(VOUCHER_ERROR_CODES).toEqual({
      VOUCHER_NAME_TAKEN: 'VOUCHER_NAME_TAKEN',
      VOUCHER_ARCHIVED: 'VOUCHER_ARCHIVED',
      VOUCHER_LIMIT_REACHED: 'VOUCHER_LIMIT_REACHED',
      VERSION_CONFLICT: 'VERSION_CONFLICT',
    });
  });
});

describe('voucherCreateSchema', () => {
  it('trims the name and keeps optional fields optional', () => {
    expect(voucherCreateSchema.parse(create({ name: '  Voucher A  ' }))).toEqual({
      name: 'Voucher A',
      faceValueVnd: 1_000_000,
      salePriceVnd: 900_000,
    });
    expect(voucherCreateSchema.parse(create({ validDays: null, sortOrder: -3 }))).toMatchObject({
      validDays: null,
      sortOrder: -3,
    });
  });

  it('accepts a name of 1 to 120 code points only', () => {
    expect(voucherCreateSchema.safeParse(create({ name: 'a'.repeat(120) })).success).toBe(true);
    expect(voucherCreateSchema.safeParse(create({ name: 'a'.repeat(121) })).success).toBe(false);
    expect(voucherCreateSchema.safeParse(create({ name: '   ' })).success).toBe(false);
    expect(voucherCreateSchema.safeParse(create({ name: 'a\u0000b' })).success).toBe(false);
  });

  it('accepts amounts of 1 to 2147483647 only', () => {
    for (const bad of [0, -1, 2_147_483_648, 1.5]) {
      expect(voucherCreateSchema.safeParse(create({ faceValueVnd: bad })).success).toBe(false);
      expect(voucherCreateSchema.safeParse(create({ salePriceVnd: bad })).success).toBe(false);
    }
    expect(
      voucherCreateSchema.safeParse(create({ faceValueVnd: 1, salePriceVnd: 2_147_483_647 }))
        .success,
    ).toBe(true);
  });

  it('accepts validDays of 1 to 3650 or null', () => {
    expect(voucherCreateSchema.safeParse(create({ validDays: 0 })).success).toBe(false);
    expect(voucherCreateSchema.safeParse(create({ validDays: 3651 })).success).toBe(false);
    expect(voucherCreateSchema.safeParse(create({ validDays: 3650 })).success).toBe(true);
    expect(voucherCreateSchema.safeParse(create({ validDays: 1 })).success).toBe(true);
    expect(voucherCreateSchema.safeParse(create({ validDays: null })).success).toBe(true);
  });

  it('rejects an unknown key, a missing field and a status', () => {
    expect(voucherCreateSchema.safeParse(create({ extra: 1 })).success).toBe(false);
    expect(voucherCreateSchema.safeParse(create({ status: 'archived' })).success).toBe(false);
    expect(voucherCreateSchema.safeParse({ name: 'A', faceValueVnd: 1 }).success).toBe(false);
  });
});

describe('voucherUpdateSchema', () => {
  it('takes any subset of the fields with the version', () => {
    expect(voucherUpdateSchema.parse({ version: 2, name: ' Moi ' })).toEqual({
      version: 2,
      name: 'Moi',
    });
    expect(voucherUpdateSchema.safeParse({ version: 1, validDays: null }).success).toBe(true);
    expect(
      voucherUpdateSchema.safeParse({ version: 1, salePriceVnd: 5, sortOrder: 3 }).success,
    ).toBe(true);
  });

  it('takes a status change on its own', () => {
    expect(voucherUpdateSchema.safeParse({ version: 1, status: 'archived' }).success).toBe(true);
    expect(voucherUpdateSchema.safeParse({ version: 1, status: 'active' }).success).toBe(true);
    expect(
      voucherUpdateSchema.safeParse({ version: 1, status: 'archived', name: 'x' }).success,
    ).toBe(false);
    expect(voucherUpdateSchema.safeParse({ version: 1, status: 'deleted' }).success).toBe(false);
  });

  it('rejects a body with the version only, a bad version and an unknown key', () => {
    expect(voucherUpdateSchema.safeParse({ version: 1 }).success).toBe(false);
    expect(voucherUpdateSchema.safeParse({ name: 'x' }).success).toBe(false);
    expect(voucherUpdateSchema.safeParse({ version: 0, name: 'x' }).success).toBe(false);
    expect(voucherUpdateSchema.safeParse({ version: 1, name: 'x', extra: 1 }).success).toBe(false);
  });

  it('applies the same limits as create', () => {
    for (const bad of [{ faceValueVnd: 0 }, { salePriceVnd: 2_147_483_648 }, { validDays: 0 }]) {
      expect(voucherUpdateSchema.safeParse({ version: 1, ...bad }).success).toBe(false);
    }
    expect(voucherUpdateSchema.safeParse({ version: 1, validDays: 3651 }).success).toBe(false);
    expect(voucherUpdateSchema.safeParse({ version: 1, name: '' }).success).toBe(false);
  });
});

describe('voucherWarnings', () => {
  it('warns only when the sale price is above the face value', () => {
    expect(voucherWarnings(1000, 1001)).toEqual(['SALE_PRICE_ABOVE_FACE_VALUE']);
    expect(voucherWarnings(1000, 1000)).toEqual([]);
    expect(voucherWarnings(1000, 900)).toEqual([]);
  });
});

describe('voucherSchema and voucherListSchema', () => {
  it('parses a row with its warnings and rejects extra keys', () => {
    expect(
      voucherSchema.parse(row({ warnings: ['SALE_PRICE_ABOVE_FACE_VALUE'] })).warnings,
    ).toEqual(['SALE_PRICE_ABOVE_FACE_VALUE']);
    expect(voucherSchema.safeParse(row({ extra: 1 })).success).toBe(false);
    expect(voucherSchema.safeParse(row({ warnings: ['OTHER'] })).success).toBe(false);
    expect(voucherListSchema.parse({ items: [row()] }).items).toHaveLength(1);
  });
});

describe('voucherOptionSchema (S32-06, the seller read)', () => {
  const option = (over: Record<string, unknown> = {}) => ({
    id,
    name: 'Voucher 1 trieu',
    faceValueVnd: 1_000_000,
    salePriceVnd: 900_000,
    validDays: null,
    ...over,
  });

  it('parses the five fields, with or without a validity', () => {
    expect(voucherOptionSchema.parse(option())).toEqual(option());
    expect(voucherOptionSchema.parse(option({ validDays: 30 })).validDays).toBe(30);
    expect(voucherOptionListSchema.parse({ items: [option()] }).items).toHaveLength(1);
  });

  it.each([
    { version: 1 },
    { status: 'active' },
    { sortOrder: 0 },
    { faceValueVnd: 0 },
    { salePriceVnd: 0 },
    { validDays: 0 },
    { id: 'nope' },
  ])('rejects %o', (over) => {
    expect(voucherOptionSchema.safeParse(option(over)).success).toBe(false);
  });
});
