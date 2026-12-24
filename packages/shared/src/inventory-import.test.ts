// S25-04a: product import contracts.
import { describe, expect, it } from 'vitest';
import {
  PRODUCT_IMPORT_ERROR_CODES,
  PRODUCT_IMPORT_ERRORS_MAX,
  PRODUCT_IMPORT_HEADERS,
  PRODUCT_IMPORT_OPENING_NOTE,
  PRODUCT_IMPORT_OPENING_REASON,
  PRODUCT_IMPORT_ROW_ERRORS,
  productImportPreviewSchema,
  productImportRowErrorSchema,
  productImportStatusSchema,
  productImportSummarySchema,
} from './index.ts';

const id = '0198b0f0-0000-7000-8000-000000000001';
const at = '2026-12-19T03:00:00.000Z';
const summary = {
  valid: 3,
  invalid: 1,
  newProducts: 2,
  existingProducts: 1,
  stockLines: 2,
  documents: 1,
  linesWithoutCost: 1,
  repeatOpeningWarehouses: 0,
};
const preview = {
  id,
  status: 'previewed' as const,
  rowCount: 4,
  summary,
  errors: [{ row: 5, code: 'kind_invalid' as const }],
  fileExpiresAt: at,
};
const status = {
  id,
  status: 'completed' as const,
  rowCount: 4,
  summary,
  processedRows: 4,
  created: 2,
  updated: 1,
  invalid: 1,
  documents: 1,
  stockLines: 2,
  errors: [],
  createdAt: at,
  confirmedAt: at,
  completedAt: at,
  fileExpiresAt: at,
};

describe('product import contract', () => {
  it('has 11 unique headers and unique row error codes', () => {
    expect(PRODUCT_IMPORT_HEADERS).toHaveLength(11);
    expect(new Set(PRODUCT_IMPORT_HEADERS).size).toBe(11);
    expect(new Set(PRODUCT_IMPORT_ROW_ERRORS).size).toBe(PRODUCT_IMPORT_ROW_ERRORS.length);
    expect(PRODUCT_IMPORT_ERRORS_MAX).toBe(500);
  });

  it('keeps the opening reason within the 40 characters of a receipt reason', () => {
    expect([...PRODUCT_IMPORT_OPENING_REASON].length).toBeLessThanOrEqual(40);
    expect(PRODUCT_IMPORT_OPENING_NOTE).toBe('Tồn đầu kỳ');
  });

  it('names its error codes after their keys', () => {
    for (const [key, value] of Object.entries(PRODUCT_IMPORT_ERROR_CODES)) expect(value).toBe(key);
  });

  it('parses a sample preview, status, summary and row error', () => {
    expect(productImportPreviewSchema.parse(preview)).toEqual(preview);
    expect(productImportStatusSchema.parse(status)).toEqual(status);
    expect(productImportSummarySchema.parse(summary)).toEqual(summary);
    expect(productImportRowErrorSchema.parse({ row: 2, code: 'code_invalid' })).toBeTruthy();
  });

  it.each([
    ['preview', productImportPreviewSchema, preview],
    ['status', productImportStatusSchema, status],
    ['summary', productImportSummarySchema, summary],
    ['row error', productImportRowErrorSchema, { row: 2, code: 'code_invalid' }],
  ])('rejects an extra key on the %s', (_name, schema, sample) => {
    expect(schema.safeParse({ ...sample, extra: 1 }).success).toBe(false);
  });

  it('rejects an unknown row error, a row below 2 and a negative count', () => {
    expect(productImportRowErrorSchema.safeParse({ row: 2, code: 'nope' }).success).toBe(false);
    expect(productImportRowErrorSchema.safeParse({ row: 1, code: 'code_invalid' }).success).toBe(
      false,
    );
    expect(productImportSummarySchema.safeParse({ ...summary, valid: -1 }).success).toBe(false);
  });
});
