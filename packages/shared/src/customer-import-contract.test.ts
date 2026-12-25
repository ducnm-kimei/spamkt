// S7-14b: customer import contracts carry ids, counts and closed codes only: never a name, phone,
// branch or tag value from the uploaded file.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CUSTOMER_ERROR_CODES,
  CUSTOMER_IMPORT_ERROR_CODES,
  CUSTOMER_IMPORT_HEADERS,
  CUSTOMER_IMPORT_ROW_ERRORS,
  CUSTOMER_IMPORT_STATUSES,
  customerImportPreviewSchema,
  customerImportRowErrorSchema,
  customerImportStatusSchema,
} from './index.ts';

const id = '0198b0f0-0000-7000-8000-000000000001';
const at = '2026-11-28T03:00:00.000Z';
const preview = {
  id,
  status: 'previewed',
  rowCount: 3,
  valid: 1,
  duplicate: 1,
  invalid: 1,
  errors: [
    { row: 2, code: 'phone_exists', phoneMasked: '09xx xxx 678' },
    { row: 3, code: 'name_required' },
  ],
  fileExpiresAt: at,
};
const status = {
  id,
  status: 'completed',
  rowCount: 3,
  preview: { valid: 1, duplicate: 1, invalid: 1 },
  processedRows: 3,
  created: 1,
  duplicate: 1,
  invalid: 1,
  errors: [{ row: 3, code: 'tag_unknown' }],
  failureCode: null,
  createdAt: at,
  confirmedAt: at,
  completedAt: at,
  fileExpiresAt: at,
};

const keysOf = (schema: z.ZodType): string[] => {
  if (schema instanceof z.ZodObject)
    return Object.entries(schema.shape as Record<string, z.ZodType>).flatMap(([key, value]) => [
      key,
      ...keysOf(value),
    ]);
  if (schema instanceof z.ZodArray) return keysOf(schema.element as z.ZodType);
  if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional)
    return keysOf(schema.unwrap() as z.ZodType);
  return [];
};

describe('customer import constants (S7-14b)', () => {
  it('fixes the template columns and closed code lists', () => {
    expect(CUSTOMER_IMPORT_HEADERS).toEqual([
      'Họ tên',
      'SĐT',
      'Ngày sinh',
      'Giới tính',
      'Nhãn',
      'Cơ sở chính',
    ]);
    expect(CUSTOMER_IMPORT_STATUSES).toEqual([
      'previewed',
      'running',
      'completed',
      'failed',
      'expired',
    ]);
    expect(CUSTOMER_IMPORT_ROW_ERRORS).toContain('phone_duplicate_file');
    expect(Object.values(CUSTOMER_IMPORT_ERROR_CODES).sort()).toEqual([
      'IMPORT_EXPIRED',
      'IMPORT_FILE_INVALID',
      'IMPORT_IN_PROGRESS',
      'IMPORT_LIMIT',
      'IMPORT_ROW_CHANGED',
    ]);
    for (const code of Object.values(CUSTOMER_IMPORT_ERROR_CODES))
      expect(Object.values(CUSTOMER_ERROR_CODES)).not.toContain(code);
  });
});

describe('customer import schemas (S7-14b)', () => {
  it('accepts a preview and a status', () => {
    expect(customerImportPreviewSchema.safeParse(preview).success).toBe(true);
    expect(customerImportStatusSchema.safeParse(status).success).toBe(true);
    expect(
      customerImportStatusSchema.safeParse({ ...status, status: 'running', completedAt: null })
        .success,
    ).toBe(true);
  });

  it.each([
    ['preview', customerImportPreviewSchema, preview],
    ['status', customerImportStatusSchema, status],
  ] as const)('%s rejects extra keys at every level', (_name, schema, value) => {
    expect(schema.safeParse({ ...value, fullName: 'Nguyễn Văn A' }).success).toBe(false);
    expect(
      schema.safeParse({ ...value, errors: [{ row: 2, code: 'name_required', name: 'A' }] })
        .success,
    ).toBe(false);
  });

  it('allows phoneMasked only on preview errors', () => {
    const masked = { row: 2, code: 'phone_exists', phoneMasked: '09xx xxx 678' };
    expect(customerImportRowErrorSchema.safeParse(masked).success).toBe(true);
    expect(customerImportRowErrorSchema.safeParse({ row: 2, code: 'phone_exists' }).success).toBe(
      true,
    );
    expect(customerImportStatusSchema.safeParse({ ...status, errors: [masked] }).success).toBe(
      false,
    );
  });

  it('accepts only a masked phone, and only on phone_exists', () => {
    for (const phoneMasked of ['09xx xxx 678', 'xxxx xxx 678', 'xxxx xxx xxx'])
      expect(
        customerImportRowErrorSchema.safeParse({ row: 2, code: 'phone_exists', phoneMasked })
          .success,
      ).toBe(true);
    for (const phoneMasked of ['+84912345678', '0912345678', '0912 345 678', '09xx xxx 6789', ''])
      expect(
        customerImportRowErrorSchema.safeParse({ row: 2, code: 'phone_exists', phoneMasked })
          .success,
      ).toBe(false);
    for (const code of ['phone_duplicate_file', 'phone_invalid', 'name_required'])
      expect(
        customerImportRowErrorSchema.safeParse({ row: 2, code, phoneMasked: '09xx xxx 678' })
          .success,
      ).toBe(false);
  });

  it('keeps failureCode a short machine code', () => {
    for (const failureCode of [null, 'storage_unavailable', 'x', `a${'b'.repeat(63)}`])
      expect(customerImportStatusSchema.safeParse({ ...status, failureCode }).success).toBe(true);
    for (const failureCode of ['', 'Storage', '1abc', 'with space', `a${'b'.repeat(64)}`, 'a-b'])
      expect(customerImportStatusSchema.safeParse({ ...status, failureCode }).success).toBe(false);
  });

  it('bounds rows, codes and error lists', () => {
    for (const bad of [
      { row: 1, code: 'name_required' },
      { row: 1048577, code: 'name_required' },
      { row: 2.5, code: 'name_required' },
      { row: 2, code: 'unknown_code' },
      { row: 2, code: 'phone_exists', phoneMasked: 'x'.repeat(21) },
    ])
      expect(customerImportRowErrorSchema.safeParse(bad).success).toBe(false);
    // `row` is the real sheet row number; the 5,000 limit counts data rows, not sheet rows.
    for (const row of [2, 6000, 1048576])
      expect(customerImportRowErrorSchema.safeParse({ row, code: 'name_required' }).success).toBe(
        true,
      );
    const errors = Array.from({ length: 501 }, (_, i) => ({ row: i + 2, code: 'name_required' }));
    expect(customerImportPreviewSchema.safeParse({ ...preview, errors }).success).toBe(false);
    expect(customerImportStatusSchema.safeParse({ ...status, errors }).success).toBe(false);
    expect(
      customerImportPreviewSchema.safeParse({ ...preview, errors: errors.slice(0, 500) }).success,
    ).toBe(true);
    expect(customerImportPreviewSchema.safeParse({ ...preview, status: 'running' }).success).toBe(
      false,
    );
    expect(customerImportPreviewSchema.safeParse({ ...preview, valid: -1 }).success).toBe(false);
  });

  it('has no field that could carry a name, phone, branch or tag value', () => {
    for (const schema of [customerImportPreviewSchema, customerImportStatusSchema])
      for (const key of keysOf(schema))
        expect(key === 'phoneMasked' || !/name|phone|branch|tag/i.test(key)).toBe(true);
  });
});
