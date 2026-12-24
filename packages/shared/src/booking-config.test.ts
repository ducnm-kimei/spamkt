// S4-05b: booking configuration contracts. Every bound mirrors a DB CHECK of erd.md §14
// (migrations 0052, 0053, 0059), so a body the schema accepts never fails a CHECK.
import { describe, expect, it } from 'vitest';
import {
  BOOKING_CLOSURES_MAX,
  BOOKING_CONFIG_ERROR_CODES,
  BOOKING_OPENING_INTERVALS_PER_DAY,
  BOOKING_RESOURCE_MAX_PER_BRANCH,
  BOOKING_SERVICE_MAX,
  branchBookingSettingsPutSchema,
  branchBookingSettingsSchema,
  branchServiceSchema,
  branchServiceUpsertSchema,
  resourceBulkSchema,
  resourceCreateSchema,
  resourceSchema,
  resourceUpdateSchema,
  serviceCreateSchema,
  serviceImageAssociateSchema,
  serviceImageRemoveSchema,
  serviceSchema,
  serviceUpdateSchema,
  staffSkillsEntrySchema,
  staffSkillsPutSchema,
} from './booking-config.ts';

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;
const U1 = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6b';
const U2 = '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6c';

describe('booking config constants', () => {
  it('caps and error codes', () => {
    expect(BOOKING_SERVICE_MAX).toBe(300);
    expect(BOOKING_RESOURCE_MAX_PER_BRANCH).toBe(100);
    expect(BOOKING_CLOSURES_MAX).toBe(200);
    expect(BOOKING_OPENING_INTERVALS_PER_DAY).toBe(2);
    expect(Object.keys(BOOKING_CONFIG_ERROR_CODES).sort()).toEqual(
      [
        'TEMPLATE_INVALID_CHARACTER',
        'CONSENT_VERSION_REQUIRED',
        'OPENING_HOURS_OVERLAP',
        'PERFORMER_NOT_ELIGIBLE',
        'PERFORMER_NOT_QUALIFIED',
        'RESOURCE_IN_USE',
        'RESOURCE_LIMIT_REACHED',
        'RESOURCE_NAME_TAKEN',
        'SERVICE_ARCHIVED',
        'SERVICE_IMAGE_INVALID',
        'SERVICE_IMAGE_NOT_UPLOADED',
        'SERVICE_LIMIT_REACHED',
        'SERVICE_NAME_TAKEN',
        'SERVICE_NOT_FOUND',
        'VERSION_CONFLICT',
      ].sort(),
    );
    for (const [k, v] of Object.entries(BOOKING_CONFIG_ERROR_CODES)) expect(v).toBe(k);
  });
});

describe('serviceCreateSchema', () => {
  const base = { name: 'Massage', durationMinutes: 60 };
  it.each<[string, Record<string, unknown>, boolean]>([
    ['minimal', {}, true],
    ['name trimmed to 1', { name: '  a  ' }, true],
    ['name 120', { name: 'a'.repeat(120) }, true],
    ['name blank', { name: '   ' }, false],
    ['name empty', { name: '' }, false],
    ['name 121', { name: 'a'.repeat(121) }, false],
    ['name NUL', { name: 'a\u0000b' }, false],
    ['category null', { category: null }, true],
    ['category 60', { category: 'c'.repeat(60) }, true],
    ['category empty', { category: '' }, false],
    ['category 61', { category: 'c'.repeat(61) }, false],
    ['description 500', { description: 'd'.repeat(500) }, true],
    ['description null', { description: null }, true],
    ['description 501', { description: 'd'.repeat(501) }, false],
    ['duration 5', { durationMinutes: 5 }, true],
    ['duration 600', { durationMinutes: 600 }, true],
    ['duration 4', { durationMinutes: 4 }, false],
    ['duration 605', { durationMinutes: 605 }, false],
    ['duration 7', { durationMinutes: 7 }, false],
    ['duration 60.5', { durationMinutes: 60.5 }, false],
    ['duration missing', { durationMinutes: undefined }, false],
    ['cleanup 0', { cleanupMinutes: 0 }, true],
    ['cleanup 120', { cleanupMinutes: 120 }, true],
    ['cleanup -1', { cleanupMinutes: -1 }, false],
    ['cleanup 121', { cleanupMinutes: 121 }, false],
    ['price null', { priceVnd: null }, true],
    ['price 0', { priceVnd: 0 }, true],
    ['price 500000', { priceVnd: 500000 }, true],
    ['price -1', { priceVnd: -1 }, false],
    ['price 1.5', { priceVnd: 1.5 }, false],
    ['price over int4', { priceVnd: 2 ** 31 }, false],
    ['requiresDoctor true', { requiresDoctor: true }, true],
    ['requiresDoctor string', { requiresDoctor: 'yes' }, false],
    ['resourceKind null', { resourceKind: null }, true],
    ['resourceKind room', { resourceKind: 'room' }, true],
    ['resourceKind bed', { resourceKind: 'bed' }, true],
    ['resourceKind machine', { resourceKind: 'machine' }, true],
    ['resourceKind chair', { resourceKind: 'chair' }, false],
    ['sortOrder 3', { sortOrder: 3 }, true],
    ['sortOrder 1.5', { sortOrder: 1.5 }, false],
    ['status on create', { status: 'active' }, false],
    ['unknown key', { color: 'red' }, false],
  ])('%s', (_, patch, expected) => {
    expect(ok(serviceCreateSchema, { ...base, ...patch })).toBe(expected);
  });
  it('trims the name', () => {
    expect(serviceCreateSchema.parse({ ...base, name: '  Gội đầu ' }).name).toBe('Gội đầu');
  });
});

describe('serviceUpdateSchema', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['name', { version: 1, name: 'X' }, true],
    ['archive', { version: 2, status: 'archived' }, true],
    ['restore', { version: 2, status: 'active' }, true],
    ['status unknown', { version: 2, status: 'deleted' }, false],
    ['only version', { version: 1 }, false],
    ['no version', { name: 'X' }, false],
    ['version 0', { version: 0, name: 'X' }, false],
    ['version 1.5', { version: 1.5, name: 'X' }, false],
    ['version int4 max', { version: 2147483647, name: 'X' }, true],
    ['version over int4', { version: 2147483648, name: 'X' }, false],
    ['duration 7', { version: 1, durationMinutes: 7 }, false],
    ['price null clears', { version: 1, priceVnd: null }, true],
    ['unknown key', { version: 1, name: 'X', archivedAt: null }, false],
  ])('%s', (_, body, expected) => {
    expect(ok(serviceUpdateSchema, body)).toBe(expected);
  });
});

describe('branchServiceUpsertSchema', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['enabled only', { enabled: true }, true],
    [
      'disabled with null overrides',
      { enabled: false, durationMinutes: null, cleanupMinutes: null },
      true,
    ],
    ['overrides at bounds', { enabled: true, durationMinutes: 600, cleanupMinutes: 120 }, true],
    ['duration 5', { enabled: true, durationMinutes: 5 }, true],
    ['duration 4', { enabled: true, durationMinutes: 4 }, false],
    ['duration 7', { enabled: true, durationMinutes: 7 }, false],
    ['duration 605', { enabled: true, durationMinutes: 605 }, false],
    ['cleanup 121', { enabled: true, cleanupMinutes: 121 }, false],
    ['cleanup -1', { enabled: true, cleanupMinutes: -1 }, false],
    ['enabled missing', { durationMinutes: 60 }, false],
    ['enabled string', { enabled: 'true' }, false],
    ['unknown key', { enabled: true, priceVnd: 1 }, false],
  ])('%s', (_, body, expected) => {
    expect(ok(branchServiceUpsertSchema, body)).toBe(expected);
  });
});

describe('resourceCreateSchema / resourceUpdateSchema', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['minimal', { name: 'Phòng 1', kind: 'room' }, true],
    ['name 100', { name: 'r'.repeat(100), kind: 'bed' }, true],
    ['name 101', { name: 'r'.repeat(101), kind: 'bed' }, false],
    ['name blank', { name: '  ', kind: 'bed' }, false],
    ['kind machine', { name: 'M', kind: 'machine' }, true],
    ['kind chair', { name: 'M', kind: 'chair' }, false],
    ['kind missing', { name: 'M' }, false],
    ['capacity 1', { name: 'M', kind: 'room', capacity: 1 }, true],
    ['capacity 20', { name: 'M', kind: 'room', capacity: 20 }, true],
    ['capacity 0', { name: 'M', kind: 'room', capacity: 0 }, false],
    ['capacity 21', { name: 'M', kind: 'room', capacity: 21 }, false],
    ['status on create', { name: 'M', kind: 'room', status: 'active' }, false],
    ['unknown key', { name: 'M', kind: 'room', branchId: U1 }, false],
  ])('create %s', (_, body, expected) => {
    expect(ok(resourceCreateSchema, body)).toBe(expected);
  });
  it.each<[string, Record<string, unknown>, boolean]>([
    ['archive', { version: 1, status: 'archived' }, true],
    ['capacity', { version: 3, capacity: 2 }, true],
    ['kind', { version: 3, kind: 'bed' }, true],
    ['name 101', { version: 3, name: 'r'.repeat(101) }, false],
    ['only version', { version: 3 }, false],
    ['version 0', { version: 0, capacity: 2 }, false],
    ['version int4 max', { version: 2147483647, capacity: 2 }, true],
    ['version over int4', { version: 2147483648, capacity: 2 }, false],
    ['status unknown', { version: 1, status: 'inactive' }, false],
    ['unknown key', { version: 1, capacity: 2, branchId: U1 }, false],
  ])('update %s', (_, body, expected) => {
    expect(ok(resourceUpdateSchema, body)).toBe(expected);
  });
});

describe('resourceBulkSchema', () => {
  it.each<[string, unknown, boolean]>([
    ['one kind', { counts: { room: 5 } }, true],
    ['all kinds', { counts: { room: 5, bed: 8, machine: 2 } }, true],
    ['zero', { counts: { room: 0 } }, true],
    ['max 100', { counts: { bed: 100 } }, true],
    ['empty body', {}, false],
    ['empty counts', { counts: {} }, false],
    ['negative', { counts: { room: -1 } }, false],
    ['101', { counts: { room: 101 } }, false],
    ['fraction', { counts: { room: 1.5 } }, false],
    ['string', { counts: { room: '1' } }, false],
    ['unknown kind', { counts: { sofa: 1 } }, false],
    ['extra key', { counts: { room: 1 }, extra: 1 }, false],
  ])('%s', (_, body, expected) => {
    expect(resourceBulkSchema.safeParse(body).success).toBe(expected);
  });
});

describe('branchBookingSettingsPutSchema', () => {
  const base = {
    version: 0,
    minLeadMinutes: 60,
    maxAdvanceDays: 14,
    slotStepMinutes: 15,
    openingHours: [
      { weekday: 1, opensAt: '08:00', closesAt: '12:00' },
      { weekday: 1, opensAt: '13:00', closesAt: '20:00' },
    ],
    closures: [{ date: '2026-12-31', reason: null }],
  };
  const hours = (...list: [number, string, string][]) =>
    list.map(([weekday, opensAt, closesAt]) => ({ weekday, opensAt, closesAt }));
  it.each<[string, Record<string, unknown>, boolean]>([
    ['useShifts omitted (legacy client)', {}, true],
    ['useShifts enabled', { useShifts: true }, true],
    ['useShifts disabled', { useShifts: false }, true],
    ['useShifts string', { useShifts: 'yes' }, false],
    ['unknown key', { unknown: true }, false],
    ['version 3', { version: 3 }, true],
    ['version -1', { version: -1 }, false],
    ['version 1.5', { version: 1.5 }, false],
    ['version int4 max', { version: 2147483647 }, true],
    ['version over int4', { version: 2147483648 }, false],
    ['lead 0 with 1 day', { minLeadMinutes: 0, maxAdvanceDays: 1 }, true],
    ['lead 1439 with 1 day', { minLeadMinutes: 1439, maxAdvanceDays: 1 }, true],
    ['lead 1440 with 1 day', { minLeadMinutes: 1440, maxAdvanceDays: 1 }, false],
    ['lead 10080', { minLeadMinutes: 10080, maxAdvanceDays: 90 }, true],
    ['lead 10081', { minLeadMinutes: 10081, maxAdvanceDays: 90 }, false],
    ['lead -1', { minLeadMinutes: -1 }, false],
    ['advance 90', { maxAdvanceDays: 90 }, true],
    ['advance 0', { maxAdvanceDays: 0 }, false],
    ['advance 91', { maxAdvanceDays: 91 }, false],
    ...[5, 10, 15, 30, 60].map((n): [string, Record<string, unknown>, boolean] => [
      `step ${n}`,
      { slotStepMinutes: n },
      true,
    ]),
    ...[0, 7, 20, 45, 120].map((n): [string, Record<string, unknown>, boolean] => [
      `step ${n}`,
      { slotStepMinutes: n },
      false,
    ]),
    ['no opening hours (closed every day)', { openingHours: [] }, true],
    [
      'every weekday',
      {
        openingHours: hours(
          ...[1, 2, 3, 4, 5, 6, 7].map((d): [number, string, string] => [d, '09:00', '18:00']),
        ),
      },
      true,
    ],
    [
      'touching intervals',
      { openingHours: hours([2, '08:00', '12:00'], [2, '12:00', '18:00']) },
      true,
    ],
    [
      'unsorted, no overlap',
      { openingHours: hours([2, '13:00', '18:00'], [2, '08:00', '12:00']) },
      true,
    ],
    [
      'same hours other weekdays',
      { openingHours: hours([2, '08:00', '12:00'], [3, '08:00', '12:00']) },
      true,
    ],
    ['overlap', { openingHours: hours([2, '08:00', '12:30'], [2, '12:00', '18:00']) }, false],
    ['same start', { openingHours: hours([2, '08:00', '10:00'], [2, '08:00', '12:00']) }, false],
    ['contained', { openingHours: hours([2, '08:00', '18:00'], [2, '10:00', '11:00']) }, false],
    [
      '3 intervals',
      { openingHours: hours([2, '06:00', '08:00'], [2, '09:00', '10:00'], [2, '11:00', '12:00']) },
      false,
    ],
    ['opens = closes', { openingHours: hours([2, '08:00', '08:00']) }, false],
    ['past midnight', { openingHours: hours([2, '20:00', '02:00']) }, false],
    ['24:00', { openingHours: hours([2, '08:00', '24:00']) }, false],
    ['23:59', { openingHours: hours([2, '08:00', '23:59']) }, true],
    ['00:00 start', { openingHours: hours([2, '00:00', '06:00']) }, true],
    ['H:MM', { openingHours: hours([2, '8:00', '12:00']) }, false],
    ['seconds', { openingHours: hours([2, '08:00:00', '12:00']) }, false],
    ['weekday 0', { openingHours: hours([0, '08:00', '12:00']) }, false],
    ['weekday 8', { openingHours: hours([8, '08:00', '12:00']) }, false],
    ['weekday 7', { openingHours: hours([7, '08:00', '12:00']) }, true],
    [
      'interval unknown key',
      { openingHours: [{ weekday: 1, opensAt: '08:00', closesAt: '12:00', note: 'x' }] },
      false,
    ],
    ['no closures', { closures: [] }, true],
    ['closure reason 200', { closures: [{ date: '2026-01-01', reason: 'r'.repeat(200) }] }, true],
    ['closure reason 201', { closures: [{ date: '2026-01-01', reason: 'r'.repeat(201) }] }, false],
    ['closure 29 Feb leap', { closures: [{ date: '2028-02-29', reason: null }] }, true],
    ['closure 29 Feb non-leap', { closures: [{ date: '2027-02-29', reason: null }] }, false],
    ['closure 2026-13-01', { closures: [{ date: '2026-13-01', reason: null }] }, false],
    ['closure bad format', { closures: [{ date: '31/12/2026', reason: null }] }, false],
    [
      'closure duplicate',
      {
        closures: [
          { date: '2026-12-31', reason: null },
          { date: '2026-12-31', reason: 'x' },
        ],
      },
      false,
    ],
    ['closure unknown key', { closures: [{ date: '2026-12-31', reason: null, id: U1 }] }, false],
    [
      '200 closures',
      {
        closures: Array.from({ length: 200 }, (_, i) => ({
          date: new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10),
          reason: null,
        })),
      },
      true,
    ],
    [
      '201 closures',
      {
        closures: Array.from({ length: 201 }, (_, i) => ({
          date: new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10),
          reason: null,
        })),
      },
      false,
    ],
    ['autoApprove', { autoApprove: false }, false],
    ['missing openingHours', { openingHours: undefined }, false],
    ['missing version', { version: undefined }, false],
  ])('%s', (_, patch, expected) => {
    expect(ok(branchBookingSettingsPutSchema, { ...base, ...patch })).toBe(expected);
  });
});

describe('staffSkillsPutSchema', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['empty skills', { isDoctor: false, status: 'active', serviceIds: [] }, true],
    ['two services', { isDoctor: true, status: 'inactive', serviceIds: [U1, U2] }, true],
    [
      '300 services',
      {
        isDoctor: false,
        status: 'active',
        serviceIds: Array.from(
          { length: 300 },
          (_, i) => `0190a3c4-5b6d-7e8f-9a0b-${String(i).padStart(12, '0')}`,
        ),
      },
      true,
    ],
    [
      '301 services',
      {
        isDoctor: false,
        status: 'active',
        serviceIds: Array.from(
          { length: 301 },
          (_, i) => `0190a3c4-5b6d-7e8f-9a0b-${String(i).padStart(12, '0')}`,
        ),
      },
      false,
    ],
    ['duplicate', { isDoctor: false, status: 'active', serviceIds: [U1, U1] }, false],
    [
      'duplicate in other case',
      { isDoctor: false, status: 'active', serviceIds: [U1, U1.toUpperCase()] },
      false,
    ],
    ['not a uuid', { isDoctor: false, status: 'active', serviceIds: ['x'] }, false],
    ['status archived', { isDoctor: false, status: 'archived', serviceIds: [] }, false],
    ['isDoctor missing', { status: 'active', serviceIds: [] }, false],
    ['unknown key', { isDoctor: false, status: 'active', serviceIds: [], userId: U1 }, false],
  ])('%s', (_, body, expected) => {
    expect(ok(staffSkillsPutSchema, body)).toBe(expected);
  });
  it('lower-cases service ids', () => {
    const parsed = staffSkillsPutSchema.parse({
      isDoctor: false,
      status: 'active',
      serviceIds: [U1.toUpperCase()],
    });
    expect(parsed.serviceIds).toEqual([U1]);
  });
});

describe('response schemas', () => {
  it('accept a well-formed payload and refuse an extra key', () => {
    const service = {
      id: U1,
      name: 'Massage',
      category: null,
      description: null,
      durationMinutes: 60,
      cleanupMinutes: 0,
      priceVnd: null,
      requiresDoctor: false,
      resourceKind: 'room',
      sortOrder: 0,
      imageUrl: null,
      hasImage: false,
      status: 'active',
      version: 1,
      updatedAt: '2026-11-15T03:00:00.000Z',
    };
    expect(ok(serviceSchema, service)).toBe(true);
    expect(ok(serviceSchema, { ...service, tenantId: U2 })).toBe(false);
    expect(
      ok(branchServiceSchema, {
        serviceId: U1,
        enabled: true,
        durationMinutes: null,
        cleanupMinutes: 10,
      }),
    ).toBe(true);
    const resource = {
      id: U1,
      branchId: U2,
      name: 'Phòng 1',
      kind: 'room',
      capacity: 1,
      status: 'active',
      version: 1,
    };
    expect(ok(resourceSchema, resource)).toBe(true);
    expect(ok(resourceSchema, { ...resource, version: 0 })).toBe(false);
    const settings = {
      branchId: U1,
      version: 0,
      useShifts: false,
      minLeadMinutes: 60,
      maxAdvanceDays: 14,
      slotStepMinutes: 15,
      openingHours: [{ weekday: 1, opensAt: '08:00', closesAt: '12:00' }],
      closures: [{ date: '2026-12-31', reason: null }],
    };
    expect(ok(branchBookingSettingsSchema, settings)).toBe(true);
    expect(ok(branchBookingSettingsSchema, { ...settings, useShifts: undefined })).toBe(false);
    expect(ok(branchBookingSettingsSchema, { ...settings, autoApprove: false })).toBe(false);
    expect(
      ok(staffSkillsEntrySchema, {
        userId: U1,
        isDoctor: false,
        status: 'active',
        serviceIds: [U2],
      }),
    ).toBe(true);
  });
});

describe('service image contracts (S28-02a)', () => {
  const body = { uploadKey: 'tenants/x/portal/uploads/y', version: 1 };

  it('checks the associate body', () => {
    expect(ok(serviceImageAssociateSchema, body)).toBe(true);
    for (const bad of [
      { ...body, version: 0 },
      { ...body, version: 1.5 },
      { ...body, uploadKey: 'k'.repeat(201) },
      { ...body, extra: 1 },
      { version: 1 },
    ])
      expect(ok(serviceImageAssociateSchema, bad)).toBe(false);
  });

  it('checks the remove body', () => {
    expect(ok(serviceImageRemoveSchema, { version: 2 })).toBe(true);
    for (const bad of [{}, { version: 0 }, { version: 1, uploadKey: 'x' }])
      expect(ok(serviceImageRemoveSchema, bad)).toBe(false);
  });

  it('adds two distinct error codes and leaves the service response unchanged', () => {
    expect(BOOKING_CONFIG_ERROR_CODES.SERVICE_IMAGE_INVALID).toBe('SERVICE_IMAGE_INVALID');
    expect(BOOKING_CONFIG_ERROR_CODES.SERVICE_IMAGE_NOT_UPLOADED).toBe(
      'SERVICE_IMAGE_NOT_UPLOADED',
    );
    const values = Object.values(BOOKING_CONFIG_ERROR_CODES);
    expect(new Set(values).size).toBe(values.length);
    const service = {
      id: U1,
      name: 'Massage',
      category: null,
      description: null,
      durationMinutes: 60,
      cleanupMinutes: 0,
      priceVnd: null,
      requiresDoctor: false,
      resourceKind: 'room',
      sortOrder: 0,
      imageUrl: null,
      hasImage: false,
      status: 'active',
      version: 1,
      updatedAt: '2026-11-15T03:00:00.000Z',
    };
    expect(ok(serviceSchema, service)).toBe(true);
    expect(ok(serviceSchema, { ...service, imageKey: null })).toBe(false);
  });

  it('carries imageUrl (null or a URL) and a required hasImage, never the key', () => {
    const service = {
      id: U1,
      name: 'Massage',
      category: null,
      description: null,
      durationMinutes: 60,
      cleanupMinutes: 0,
      priceVnd: null,
      requiresDoctor: false,
      resourceKind: 'room',
      sortOrder: 0,
      imageUrl: null,
      hasImage: false,
      status: 'active',
      version: 1,
      updatedAt: '2026-11-15T03:00:00.000Z',
    };
    expect(
      ok(serviceSchema, { ...service, imageUrl: 'https://s3.test/a.png?sig=1', hasImage: true }),
    ).toBe(true);
    expect(ok(serviceSchema, { ...service, imageUrl: 'not a url' })).toBe(false);
    expect(ok(serviceSchema, { ...service, imageUrl: undefined })).toBe(false);
    expect(ok(serviceSchema, { ...service, hasImage: undefined })).toBe(false);
    expect(ok(serviceSchema, { ...service, imageKey: 'tenants/x/portal/a.png' })).toBe(false);
  });
});
