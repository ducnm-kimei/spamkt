import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_EXPORT_FIELDS,
  customerExportDownloadSchema,
  customerExportRequestSchema,
  customerExportStatusSchema,
} from './customers.ts';

const id = (value: number) => `0198b0f0-0000-7000-8000-${String(value).padStart(12, '0')}`;
const exportId = id(1);
const timestamp = '2027-01-15T03:00:00.000Z';

describe('customer export contracts (S7-15a)', () => {
  it('publishes the fixed XLSX column order', () => {
    expect(CUSTOMER_EXPORT_FIELDS).toEqual([
      'name',
      'phone',
      'primary_branch',
      'tags',
      'tier',
      'stage',
      'source',
      'created_at',
      'assignees',
    ]);
  });

  it('accepts empty filters and single or bounded tag filters', () => {
    expect(customerExportRequestSchema.safeParse({}).success).toBe(true);
    expect(customerExportRequestSchema.parse({ tagId: id(1).toUpperCase() })).toEqual({
      tagId: [id(1)],
    });
    expect(
      customerExportRequestSchema.safeParse({
        tagId: Array.from({ length: 10 }, (_, i) => id(i + 1)),
      }).success,
    ).toBe(true);
    expect(
      customerExportRequestSchema.safeParse({
        tagId: Array.from({ length: 11 }, (_, i) => id(i + 1)),
      }).success,
    ).toBe(false);
  });

  it('lowercases, deduplicates, and sorts UUID filters deterministically', () => {
    expect(
      customerExportRequestSchema.parse({
        tagId: [id(2).toUpperCase(), id(1), id(2)],
        assigneeUserId: id(3).toUpperCase(),
        branchIds: [id(5).toUpperCase(), id(4), id(5)],
      }),
    ).toEqual({
      tagId: [id(1), id(2)],
      assigneeUserId: id(3),
      branchIds: [id(4), id(5)],
    });
  });

  it('requires between one and 200 branch ids and rejects malformed UUIDs', () => {
    expect(customerExportRequestSchema.safeParse({ branchIds: [] }).success).toBe(false);
    expect(
      customerExportRequestSchema.safeParse({
        branchIds: Array.from({ length: 200 }, (_, i) => id(i + 1)),
      }).success,
    ).toBe(true);
    expect(
      customerExportRequestSchema.safeParse({
        branchIds: Array.from({ length: 201 }, (_, i) => id(i + 1)),
      }).success,
    ).toBe(false);
    for (const request of [
      { tagId: 'not-a-uuid' },
      { tagId: ['not-a-uuid'] },
      { assigneeUserId: 'not-a-uuid' },
      { branchIds: ['not-a-uuid'] },
    ])
      expect(customerExportRequestSchema.safeParse(request).success).toBe(false);
  });

  it('uses the customer source, tier, and stage enums', () => {
    expect(
      customerExportRequestSchema.safeParse({ source: 'manual', tier: 'vip', stage: 'dormant' })
        .success,
    ).toBe(true);
    expect(
      customerExportRequestSchema.safeParse({ source: 'unknown', tier: 'premium', stage: 'closed' })
        .success,
    ).toBe(false);
  });

  it.each([
    ['q', { q: 'customer' }],
    ['cursor', { cursor: 'opaque' }],
    ['limit', { limit: 20 }],
    ['CSV format', { format: 'csv' }],
    ['XLSX format', { format: 'xlsx' }],
    ['full-phone flag', { fullPhone: true }],
    ['campaign id', { campaignId: id(6) }],
    ['import id', { importId: id(7) }],
    ['customer id', { customerId: id(8) }],
    ['Zalo id', { zaloId: id(9) }],
    ['name text', { name: 'Lan' }],
    ['phone text', { phone: '+84912345678' }],
  ])('rejects %s from export filters', (_name, request) => {
    expect(customerExportRequestSchema.safeParse(request).success).toBe(false);
  });

  it('accepts public pending and completed statuses with nullable timestamps', () => {
    const pending = {
      id: exportId,
      status: 'pending',
      format: 'xlsx',
      rowCount: 0,
      createdAt: timestamp,
      completedAt: null,
      fileExpiresAt: null,
      failureCode: null,
    };
    expect(customerExportStatusSchema.parse(pending)).toEqual(pending);
    expect(
      customerExportStatusSchema.safeParse({
        ...pending,
        status: 'ready',
        rowCount: 20000,
        completedAt: timestamp,
        fileExpiresAt: '2027-01-16T03:00:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      customerExportStatusSchema.safeParse({
        ...pending,
        status: 'failed',
        completedAt: timestamp,
        failureCode: 'storage_unavailable',
      }).success,
    ).toBe(true);
  });

  it.each(['running', 'expired'])('accepts the %s status shape', (status) => {
    expect(
      customerExportStatusSchema.safeParse({
        id: exportId,
        status,
        format: 'xlsx',
        rowCount: 0,
        createdAt: timestamp,
        completedAt: status === 'expired' ? timestamp : null,
        fileExpiresAt: status === 'expired' ? timestamp : null,
        failureCode: null,
      }).success,
    ).toBe(true);
  });

  it.each([
    ['file key', { fileKey: `tenants/${id(2)}/exports/${exportId}.xlsx` }],
    ['filters', { filter: {} }],
    ['customer rows', { customers: [{ phone: '+84912345678' }] }],
    ['URL', { url: 'https://example.test/download' }],
  ])('does not expose %s in status', (_name, fields) => {
    expect(
      customerExportStatusSchema.safeParse({
        id: exportId,
        status: 'pending',
        format: 'xlsx',
        rowCount: 0,
        createdAt: timestamp,
        completedAt: null,
        fileExpiresAt: null,
        failureCode: null,
        ...fields,
      }).success,
    ).toBe(false);
  });

  it('bounds the row count and failure code format', () => {
    const status = {
      id: exportId,
      status: 'pending',
      format: 'xlsx',
      rowCount: 0,
      createdAt: timestamp,
      completedAt: null,
      fileExpiresAt: null,
      failureCode: null,
    };
    expect(customerExportStatusSchema.safeParse({ ...status, rowCount: 20001 }).success).toBe(
      false,
    );
    expect(
      customerExportStatusSchema.safeParse({ ...status, failureCode: 'Bad code' }).success,
    ).toBe(false);
    expect(
      customerExportStatusSchema.safeParse({ ...status, failureCode: 'a'.repeat(65) }).success,
    ).toBe(false);
  });

  it('accepts only a valid download URL and expiry timestamp', () => {
    const download = {
      url: 'https://files.example.test/customer-export.xlsx?signature=opaque',
      expiresAt: timestamp,
    };
    expect(customerExportDownloadSchema.parse(download)).toEqual(download);
    expect(customerExportDownloadSchema.safeParse({ ...download, url: 'not a URL' }).success).toBe(
      false,
    );
    expect(
      customerExportDownloadSchema.safeParse({ ...download, key: 'private-key' }).success,
    ).toBe(false);
    expect(
      customerExportDownloadSchema.safeParse({ url: download.url, expiresAt: 'tomorrow' }).success,
    ).toBe(false);
  });
});
