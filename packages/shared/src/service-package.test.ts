// S13-08a: service package catalogue contracts (migration 0111, erd.md §18).
import { describe, expect, it } from 'vitest';
import {
  CATALOG_IMAGE_MAX_BYTES,
  CATALOG_IMAGE_MIN_HEIGHT,
  CATALOG_IMAGE_MIN_WIDTH,
  PORTAL_IMAGE_MAX_BYTES,
  catalogImageUploadRequestSchema,
  SERVICE_PACKAGE_ERROR_CODES,
  SERVICE_PACKAGE_IMAGE_MAX_BYTES,
  SERVICE_PACKAGE_IMAGE_MIN_HEIGHT,
  SERVICE_PACKAGE_IMAGE_MIN_WIDTH,
  SERVICE_PACKAGE_STATUSES,
  servicePackageImageAssociateSchema,
  servicePackageImageRemoveSchema,
  servicePackageImageUploadRequestSchema,
  SERVICE_PACKAGE_IMPORT_HEADERS,
  SERVICE_PACKAGE_IMPORT_ROW_ERRORS,
  servicePackageCreateSchema,
  servicePackageImportPreviewSchema,
  servicePackageImportStatusSchema,
  servicePackageListSchema,
  servicePackageSchema,
  servicePackageUpdateSchema,
} from './index.ts';
import { MAX_PAYMENT_VND } from './customer-billing.ts';

const serviceA = '0198b0f0-0000-7000-8000-00000000000A';
const serviceB = '0198b0f0-0000-7000-8000-00000000000b';
const id = '0198b0f0-0000-7000-8000-000000000001';
const at = '2026-12-18T03:00:00.000Z';
const line = (serviceId: string, sessionsIncluded = 5) => ({ serviceId, sessionsIncluded });
const create = (over: Record<string, unknown> = {}) => ({
  name: 'Goi cham soc da',
  items: [line(serviceA)],
  ...over,
});

describe('servicePackageCreateSchema', () => {
  it('trims text, lowercases service ids and maps an empty description to null', () => {
    const parsed = servicePackageCreateSchema.parse(
      create({ name: '  Goi 10 buoi  ', description: '   ', items: [line(serviceA, 10)] }),
    );
    expect(parsed.name).toBe('Goi 10 buoi');
    expect(parsed.description).toBeNull();
    expect(parsed.items).toEqual([{ serviceId: serviceA.toLowerCase(), sessionsIncluded: 10 }]);
  });

  it('accepts a null description, price 0 and the largest price', () => {
    expect(servicePackageCreateSchema.safeParse(create({ description: null })).success).toBe(true);
    expect(servicePackageCreateSchema.safeParse(create({ referencePriceVnd: 0 })).success).toBe(
      true,
    );
    expect(
      servicePackageCreateSchema.safeParse(create({ referencePriceVnd: MAX_PAYMENT_VND })).success,
    ).toBe(true);
    expect(servicePackageCreateSchema.safeParse(create({ referencePriceVnd: null })).success).toBe(
      true,
    );
  });

  it.each([
    ['no item', { items: [] }],
    [
      'six items',
      {
        items: Array.from({ length: 6 }, (_, i) => line(`0198b0f0-0000-7000-8000-00000000010${i}`)),
      },
    ],
    ['a duplicate service', { items: [line(serviceA), line(serviceA.toLowerCase())] }],
    ['0 sessions', { items: [line(serviceA, 0)] }],
    ['101 sessions', { items: [line(serviceA, 101)] }],
    ['1.5 sessions', { items: [line(serviceA, 1.5)] }],
    ['a blank name', { name: '   ' }],
    ['an empty name', { name: '' }],
    ['a 121 character name', { name: 'a'.repeat(121) }],
    ['a 1001 character description', { description: 'a'.repeat(1001) }],
    ['a negative price', { referencePriceVnd: -1 }],
    ['a price over the maximum', { referencePriceVnd: MAX_PAYMENT_VND + 1 }],
    ['an unknown key', { status: 'archived' }],
    ['an unknown key (image)', { imageKey: 'tenants/x/portal/y.png' }],
    ['a non-uuid service', { items: [line('not-a-uuid')] }],
  ])('refuses %s', (_label, over) => {
    expect(servicePackageCreateSchema.safeParse(create(over)).success).toBe(false);
  });

  it('accepts 120 characters, 1000 characters, 5 items and 100 sessions', () => {
    const items = Array.from({ length: 5 }, (_, i) =>
      line(`0198b0f0-0000-7000-8000-00000000010${i}`, 100),
    );
    expect(
      servicePackageCreateSchema.safeParse(
        create({ name: 'a'.repeat(120), description: 'b'.repeat(1000), items }),
      ).success,
    ).toBe(true);
  });
});

describe('servicePackageUpdateSchema', () => {
  it('refuses a body with nothing but the version', () => {
    expect(servicePackageUpdateSchema.safeParse({ version: 1 }).success).toBe(false);
  });

  it('refuses a missing or invalid version', () => {
    expect(servicePackageUpdateSchema.safeParse({ name: 'A' }).success).toBe(false);
    expect(servicePackageUpdateSchema.safeParse({ name: 'A', version: 0 }).success).toBe(false);
  });

  it('refuses a status change mixed with another field', () => {
    expect(
      servicePackageUpdateSchema.safeParse({ version: 1, status: 'archived', name: 'A' }).success,
    ).toBe(false);
    expect(servicePackageUpdateSchema.safeParse({ version: 1, status: 'deleted' }).success).toBe(
      false,
    );
  });

  it('accepts a status change alone and partial edits', () => {
    expect(servicePackageUpdateSchema.safeParse({ version: 2, status: 'archived' }).success).toBe(
      true,
    );
    expect(servicePackageUpdateSchema.safeParse({ version: 2, status: 'active' }).success).toBe(
      true,
    );
    const parsed = servicePackageUpdateSchema.parse({
      version: 3,
      name: ' B ',
      description: '',
      referencePriceVnd: null,
      items: [line(serviceB, 3)],
    });
    expect(parsed).toMatchObject({ name: 'B', description: null, referencePriceVnd: null });
    expect(servicePackageUpdateSchema.safeParse({ version: 1, sortOrder: 4 }).success).toBe(true);
  });

  it('refuses unknown keys and invalid lines', () => {
    expect(servicePackageUpdateSchema.safeParse({ version: 1, imageKey: 'x' }).success).toBe(false);
    expect(
      servicePackageUpdateSchema.safeParse({ version: 1, items: [line(serviceA, 0)] }).success,
    ).toBe(false);
  });
});

describe('package kind and validity (S31-03)', () => {
  const unlimited = { serviceId: serviceA, sessionsIncluded: null };
  const time = (over: Record<string, unknown> = {}) =>
    create({ kind: 'time', validDays: 30, items: [unlimited], ...over });

  it.each([
    ['no kind', create()],
    ['kind sessions', create({ kind: 'sessions' })],
    ['kind sessions with a validity', create({ kind: 'sessions', validDays: 90 })],
    ['time with 30 days and an unlimited line', time()],
    ['time with 1 day', time({ validDays: 1 })],
    ['time with 3650 days', time({ validDays: 3650 })],
  ])('creates %s', (_label, body) => {
    expect(servicePackageCreateSchema.safeParse(body).success).toBe(true);
  });

  it.each([
    ['time without validDays', time({ validDays: undefined })],
    ['time with a null validDays', time({ validDays: null })],
    ['time with a counted line', time({ items: [line(serviceA)] })],
    ['time with one counted line of two', time({ items: [unlimited, line(serviceB)] })],
    ['sessions with an unlimited line', create({ kind: 'sessions', items: [unlimited] })],
    ['no kind with an unlimited line', create({ items: [unlimited] })],
    ['a line without sessionsIncluded', create({ items: [{ serviceId: serviceA }] })],
    ['validDays 0', time({ validDays: 0 })],
    ['validDays 3651', time({ validDays: 3651 })],
    ['validDays 1.5', time({ validDays: 1.5 })],
    ['an unknown kind', create({ kind: 'money' })],
  ])('refuses to create %s', (_label, body) => {
    expect(servicePackageCreateSchema.safeParse(body).success).toBe(false);
  });

  it('edits validDays alone and unlimited lines, never the kind', () => {
    const ok = (body: Record<string, unknown>) =>
      servicePackageUpdateSchema.safeParse({ version: 1, ...body }).success;
    expect(ok({ validDays: 60 })).toBe(true);
    expect(ok({ validDays: null })).toBe(true);
    expect(ok({ items: [unlimited] })).toBe(true);
    expect(ok({ validDays: 0 })).toBe(false);
    expect(ok({ validDays: 3651 })).toBe(false);
    expect(ok({ validDays: 1.5 })).toBe(false);
    expect(ok({ kind: 'time' })).toBe(false);
    expect(ok({ kind: 'sessions', name: 'A' })).toBe(false);
    expect(ok({ status: 'archived', validDays: 60 })).toBe(false);
  });
});

describe('response schemas', () => {
  const pkg = {
    id,
    name: 'Goi',
    description: null,
    referencePriceVnd: 100000,
    sortOrder: 0,
    status: 'active',
    kind: 'sessions',
    validDays: null,
    hasImage: false,
    imageUrl: null,
    version: 1,
    items: [{ serviceId: id, serviceName: 'Facial', serviceStatus: 'active', sessionsIncluded: 5 }],
    updatedAt: at,
  };
  it('parses a package and a list, and refuses extra keys', () => {
    expect(servicePackageSchema.safeParse(pkg).success).toBe(true);
    expect(servicePackageSchema.safeParse({ ...pkg, imageKey: 'k' }).success).toBe(false);
    expect(servicePackageListSchema.safeParse({ items: [pkg] }).success).toBe(true);
    const time = { ...pkg, kind: 'time', validDays: 30 };
    const items = [{ ...pkg.items[0], sessionsIncluded: null }];
    expect(servicePackageSchema.safeParse({ ...time, items }).success).toBe(true);
  });
});

describe('import contracts', () => {
  const preview = {
    id,
    status: 'previewed',
    rowCount: 3,
    valid: 1,
    duplicate: 1,
    invalid: 1,
    errors: [{ row: 3, code: 'service_not_found' }],
    fileExpiresAt: at,
  };
  const status = {
    id,
    status: 'completed',
    rowCount: 3,
    preview: { valid: 1, duplicate: 1, invalid: 1 },
    processedRows: 3,
    created: 1,
    updated: 1,
    invalid: 1,
    errors: [{ row: 3, code: 'package_skipped' }],
    failureCode: null,
    createdAt: at,
    confirmedAt: at,
    completedAt: at,
    fileExpiresAt: at,
  };
  it('has the template headers and closed codes', () => {
    expect(SERVICE_PACKAGE_IMPORT_HEADERS).toEqual([
      'Tên gói',
      'Mô tả',
      'Giá tham khảo',
      'Tên dịch vụ',
      'Số buổi',
      'Loại gói',
      'Số ngày hiệu lực',
    ]);
    expect(new Set(SERVICE_PACKAGE_IMPORT_ROW_ERRORS).size).toBe(
      SERVICE_PACKAGE_IMPORT_ROW_ERRORS.length,
    );
    for (const [key, value] of Object.entries(SERVICE_PACKAGE_ERROR_CODES)) {
      expect(value).toBe(key);
    }
  });
  it('parses the preview and the status and refuses a phone or an unknown code', () => {
    expect(servicePackageImportPreviewSchema.safeParse(preview).success).toBe(true);
    expect(servicePackageImportStatusSchema.safeParse(status).success).toBe(true);
    expect(
      servicePackageImportPreviewSchema.safeParse({
        ...preview,
        errors: [{ row: 2, code: 'service_not_found', phoneMasked: '09xx xxx 123' }],
      }).success,
    ).toBe(false);
    expect(
      servicePackageImportStatusSchema.safeParse({
        ...status,
        errors: [{ row: 2, code: 'phone_exists' }],
      }).success,
    ).toBe(false);
    expect(
      servicePackageImportStatusSchema.safeParse({ ...status, status: 'running', created: -1 })
        .success,
    ).toBe(false);
  });
});

describe('service package image contracts (S13-08b)', () => {
  it('pins the status list and the image limits', () => {
    expect([...SERVICE_PACKAGE_STATUSES]).toEqual(['active', 'archived']);
    expect(SERVICE_PACKAGE_IMAGE_MAX_BYTES).toBe(3 * 1024 * 1024);
    expect([SERVICE_PACKAGE_IMAGE_MIN_WIDTH, SERVICE_PACKAGE_IMAGE_MIN_HEIGHT]).toEqual([600, 400]);
  });

  it('accepts only the three image types, and no extra key', () => {
    for (const contentType of ['image/png', 'image/jpeg', 'image/webp'])
      expect(servicePackageImageUploadRequestSchema.safeParse({ contentType }).success).toBe(true);
    for (const body of [
      { contentType: 'image/gif' },
      { contentType: 'image/png', kind: 'logo' },
      {},
    ])
      expect(servicePackageImageUploadRequestSchema.safeParse(body).success).toBe(false);
  });

  it('checks the associate and remove bodies', () => {
    const ok = { uploadKey: 'tenants/x/portal/uploads/y', version: 1 };
    expect(servicePackageImageAssociateSchema.safeParse(ok).success).toBe(true);
    for (const body of [
      { ...ok, version: 0 },
      { ...ok, version: 1.5 },
      { ...ok, uploadKey: 'k'.repeat(201) },
      { ...ok, extra: 1 },
      { version: 1 },
    ])
      expect(servicePackageImageAssociateSchema.safeParse(body).success).toBe(false);
    expect(servicePackageImageRemoveSchema.safeParse({ version: 2 }).success).toBe(true);
    for (const body of [{}, { version: 0 }, { version: 1, uploadKey: 'x' }])
      expect(servicePackageImageRemoveSchema.safeParse(body).success).toBe(false);
  });
});

describe('catalog image contracts (S28-02a)', () => {
  it('gives product and service images the package limits', () => {
    expect(PORTAL_IMAGE_MAX_BYTES.product).toBe(3 * 1024 * 1024);
    expect(PORTAL_IMAGE_MAX_BYTES.service).toBe(3 * 1024 * 1024);
    expect(PORTAL_IMAGE_MAX_BYTES.package).toBe(3 * 1024 * 1024);
    expect(CATALOG_IMAGE_MAX_BYTES).toBe(SERVICE_PACKAGE_IMAGE_MAX_BYTES);
    expect([CATALOG_IMAGE_MIN_WIDTH, CATALOG_IMAGE_MIN_HEIGHT]).toEqual([600, 400]);
  });

  it('accepts only the three image types, and no extra key', () => {
    for (const contentType of ['image/png', 'image/jpeg', 'image/webp'])
      expect(catalogImageUploadRequestSchema.safeParse({ contentType }).success).toBe(true);
    for (const body of [
      { contentType: 'image/gif' },
      { contentType: 'image/png', kind: 'product' },
      {},
    ])
      expect(catalogImageUploadRequestSchema.safeParse(body).success).toBe(false);
  });
});
