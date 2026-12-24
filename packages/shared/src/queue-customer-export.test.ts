import { describe, expect, it } from 'vitest';
import { JOB_CATALOGUE, jobRequestSchema } from './index.ts';

const tenantId = '0198b0f0-0000-7000-8000-000000000001';
const exportId = '0198b0f0-0000-7000-8000-000000000002';
const exportJob = (data: Record<string, unknown>, tenant = tenantId) => ({
  tenantId: tenant,
  type: 'customer.export',
  version: 1,
  data,
});
const importJob = (data: Record<string, unknown>, tenant = tenantId) => ({
  tenantId: tenant,
  type: 'customer.import',
  version: 1,
  data,
});
const purgeJob = (data: Record<string, unknown>, tenant = tenantId) => ({
  tenantId: tenant,
  type: 'customer.file_purge',
  version: 1,
  data,
});

describe('customer.export job (S7-15a)', () => {
  it('accepts the id-only customer export request on the maintenance queue', () => {
    expect(jobRequestSchema.safeParse(exportJob({ exportId })).success).toBe(true);
  });

  it.each([
    ['an extra phone', { exportId, phone: '+84912345678' }],
    ['a filter', { exportId, filter: { branchId: tenantId } }],
    ['an extra key', { exportId, key: 'customer-export.csv' }],
    ['a URL', { exportId, url: 'https://example.com/customer-export.csv' }],
    ['a name', { exportId, name: 'customer-export.xlsx' }],
  ])('rejects %s', (_name, data) => {
    expect(jobRequestSchema.safeParse(exportJob(data)).success).toBe(false);
  });

  it('routes export and purge jobs to the maintenance queue', () => {
    expect(JOB_CATALOGUE['customer.export'].queue).toBe('maintenance');
    expect(JOB_CATALOGUE['customer.file_purge'].queue).toBe('maintenance');
  });

  it('accepts export purge jobs and normalizes tenant and export ids', () => {
    const parsed = jobRequestSchema.safeParse(
      purgeJob({ kind: 'export', id: exportId.toUpperCase() }, tenantId.toUpperCase()),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data).toMatchObject({ tenantId, data: { kind: 'export', id: exportId } });
  });

  it('normalizes tenant and export ids on customer export jobs', () => {
    const parsed = jobRequestSchema.safeParse(
      exportJob({ exportId: exportId.toUpperCase() }, tenantId.toUpperCase()),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toMatchObject({ tenantId, data: { exportId } });
  });

  it.each([
    ['missing export id', exportJob({})],
    ['malformed export id', exportJob({ exportId: 'invalid' })],
    ['wrong export payload kind', exportJob({ kind: 'export', id: exportId })],
  ])('rejects %s', (_name, request) => {
    expect(jobRequestSchema.safeParse(request).success).toBe(false);
  });

  it.each([
    ['missing purge id', purgeJob({ kind: 'export' })],
    ['malformed purge id', purgeJob({ kind: 'export', id: 'invalid' })],
    ['wrong purge kind', purgeJob({ kind: 'other', id: exportId })],
    ['a purge kind in the wrong case', purgeJob({ kind: 'Package_Import', id: exportId })],
    ['a purge with an extra key', purgeJob({ kind: 'package_import', id: exportId, key: 'k' })],
    ['a product purge kind in the wrong case', purgeJob({ kind: 'Product_Import', id: exportId })],
    [
      'a product purge with an extra key',
      purgeJob({ kind: 'product_import', id: exportId, key: 'k' }),
    ],
  ])('rejects %s', (_name, request) => {
    expect(jobRequestSchema.safeParse(request).success).toBe(false);
  });

  it('rejects names, phones, filters, keys, and URLs for purge jobs', () => {
    for (const data of [
      { kind: 'export', id: exportId, name: 'customer-export.xlsx' },
      { kind: 'export', id: exportId, phone: '+84912345678' },
      { kind: 'export', id: exportId, filter: {} },
      { kind: 'export', id: exportId, key: 'private-key' },
      { kind: 'export', id: exportId, url: 'https://example.com/file' },
    ])
      expect(jobRequestSchema.safeParse(purgeJob(data)).success).toBe(false);
  });
});

describe('customer.import job (S7-14b)', () => {
  it('accepts the id-only import request on the maintenance queue', () => {
    expect(JOB_CATALOGUE['customer.import'].queue).toBe('maintenance');
    const parsed = jobRequestSchema.safeParse(importJob({ importId: exportId.toUpperCase() }));
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toMatchObject({ data: { importId: exportId } });
  });

  it.each([
    ['missing import id', {}],
    ['malformed import id', { importId: 'invalid' }],
    ['an extra key', { importId: exportId, key: 'tenants/x/imports/y.xlsx' }],
    ['a phone', { importId: exportId, phone: '+84912345678' }],
  ])('rejects %s', (_name, data) => {
    expect(jobRequestSchema.safeParse(importJob(data)).success).toBe(false);
  });

  it('accepts import purge jobs', () => {
    const parsed = jobRequestSchema.safeParse(
      purgeJob({ kind: 'import', id: exportId.toUpperCase() }),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data).toMatchObject({ data: { kind: 'import', id: exportId } });
  });

  it('S25-04b: accepts product import purge jobs', () => {
    const parsed = jobRequestSchema.safeParse(
      purgeJob({ kind: 'product_import', id: exportId.toUpperCase() }),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data).toMatchObject({ data: { kind: 'product_import', id: exportId } });
  });

  it('S13-08c: accepts service package import purge jobs', () => {
    const parsed = jobRequestSchema.safeParse(
      purgeJob({ kind: 'package_import', id: exportId.toUpperCase() }),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data).toMatchObject({ data: { kind: 'package_import', id: exportId } });
  });
});
