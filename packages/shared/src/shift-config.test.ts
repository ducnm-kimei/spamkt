import { describe, expect, it } from 'vitest';
import * as shared from './index.ts';

const morning = { startsLocal: '08:00', endsLocal: '12:00' };
const afternoon = { startsLocal: '13:00', endsLocal: '17:00' };
const body = (extra: Record<string, unknown> = {}) => ({
  name: ' Sáng ',
  segments: [morning, afternoon],
  ...extra,
});

describe('shift template contracts', () => {
  it('exports the schemas and closed error/status catalogues', () => {
    expect(shared.shiftTemplateCreateSchema).toBeDefined();
    expect(shared.SHIFT_TEMPLATE_STATUSES).toEqual(['active', 'archived']);
    expect(shared.SHIFT_ERROR_CODES).toEqual({
      SHIFT_OVERLAP: 'SHIFT_OVERLAP',
      VERSION_CONFLICT: 'VERSION_CONFLICT',
      TEMPLATE_NAME_TAKEN: 'TEMPLATE_NAME_TAKEN',
      TEMPLATE_ARCHIVED: 'TEMPLATE_ARCHIVED',
      PERFORMER_NOT_ELIGIBLE: 'PERFORMER_NOT_ELIGIBLE',
      PERFORMER_OFF_SHIFT: 'PERFORMER_OFF_SHIFT',
    });
  });
  it('accepts split shifts and trims names', () => {
    expect(shared.shiftTemplateCreateSchema.parse(body())).toEqual({
      name: 'Sáng',
      segments: [morning, afternoon],
    });
  });
  it('accepts touching segments and the last five-minute slot', () => {
    expect(
      shared.shiftTemplateSegmentsSchema.safeParse([
        morning,
        { startsLocal: '12:00', endsLocal: '13:00' },
      ]).success,
    ).toBe(true);
    expect(
      shared.shiftTemplateSegmentSchema.safeParse({
        startsLocal: '23:50',
        endsLocal: '23:55',
      }).success,
    ).toBe(true);
  });
  it.each([
    { startsLocal: '08:03', endsLocal: '12:00' },
    { startsLocal: '08:00', endsLocal: '24:00' },
    { startsLocal: '12:00', endsLocal: '12:00' },
    { startsLocal: '12:00', endsLocal: '08:00' },
    { startsLocal: '8:00', endsLocal: '12:00' },
    { startsLocal: '08:00:00', endsLocal: '12:00' },
    { ...morning, position: 1 },
  ])('rejects invalid segment %j', (segment) => {
    expect(shared.shiftTemplateSegmentSchema.safeParse(segment).success).toBe(false);
  });
  it.each(
    [
      [],
      Array.from({ length: 7 }, (_, i) => ({ startsLocal: `0${i}:00`, endsLocal: `0${i}:30` })),
      [morning, { startsLocal: '11:55', endsLocal: '13:00' }],
      [afternoon, morning],
    ].map((segments) => ({ segments })),
  )('rejects empty, oversized, overlapping or unsorted segments %#', ({ segments }) => {
    expect(shared.shiftTemplateSegmentsSchema.safeParse(segments).success).toBe(false);
  });
  it.each(['', '   ', 'a'.repeat(61), 'a\u0000b', '\ud800', '\udfff'])(
    'rejects name %j',
    (name) => {
      expect(shared.shiftTemplateCreateSchema.safeParse(body({ name })).success).toBe(false);
    },
  );
  it('counts Unicode code points and rejects unknown fields', () => {
    expect(
      shared.shiftTemplateCreateSchema.safeParse(body({ name: '🌅'.repeat(60) })).success,
    ).toBe(true);
    expect(shared.shiftTemplateCreateSchema.safeParse(body({ tenantId: 'injected' })).success).toBe(
      false,
    );
  });
  it('requires a bounded positive version and known status on strict PUT', () => {
    const put = { ...body(), version: 1, status: 'active' };
    expect(shared.shiftTemplatePutSchema.safeParse(put).success).toBe(true);
    for (const extra of [
      { version: 0 },
      { version: 1.5 },
      { version: 2147483648 },
      { status: 'deleted' },
      { version: undefined },
      { status: undefined },
      { id: 'injected' },
    ])
      expect(shared.shiftTemplatePutSchema.safeParse({ ...put, ...extra }).success).toBe(false);
  });
  it('accepts up to six unique template ids and uses an empty list to clear a day', () => {
    const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    expect(shared.shiftPutSchema.parse({ version: 0, templateIds: [] })).toEqual({
      version: 0,
      templateIds: [],
    });
    expect(shared.shiftPutSchema.parse({ version: 3, templateIds: [first, second] })).toEqual({
      version: 3,
      templateIds: [first, second],
    });
    expect(
      shared.shiftPutSchema.safeParse({ version: 0, templateIds: [first, first.toUpperCase()] })
        .success,
    ).toBe(false);
    expect(
      shared.shiftPutSchema.safeParse({ version: 0, templateIds: Array(7).fill(first) }).success,
    ).toBe(false);
    expect(shared.shiftPutSchema.safeParse({ version: 0, templateId: first }).success).toBe(false);
  });
  it('validates the bulk shift body', () => {
    const user = '0190a000-0000-7000-8000-000000000001';
    const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const date = '2026-12-21';
    const ok = (b: unknown) => shared.shiftBulkPutSchema.safeParse(b).success;
    expect(ok({ dates: [date], templateIds: [] })).toBe(true);
    expect(ok({ userIds: [user], dates: [date], templateIds: [first] })).toBe(true);
    expect(ok({ userIds: [], dates: [date], templateIds: [] })).toBe(false);
    expect(ok({ userIds: [user, user.toUpperCase()], dates: [date], templateIds: [] })).toBe(false);
    expect(ok({ userIds: Array(201).fill(user), dates: [date], templateIds: [] })).toBe(false);
    expect(ok({ userIds: ['nope'], dates: [date], templateIds: [] })).toBe(false);
    expect(ok({ dates: [], templateIds: [] })).toBe(false);
    const week = Array.from({ length: 8 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
    expect(ok({ dates: week, templateIds: [] })).toBe(false);
    expect(ok({ dates: week.slice(0, 7), templateIds: [] })).toBe(true);
    expect(ok({ dates: [date, date], templateIds: [] })).toBe(false);
    expect(ok({ dates: ['2026-02-30'], templateIds: [] })).toBe(false);
    expect(ok({ dates: [date], templateIds: Array(7).fill(first) })).toBe(false);
    expect(ok({ dates: [date], templateIds: [first, first.toUpperCase()] })).toBe(false);
    expect(ok({ dates: [date], templateIds: [], version: 0 })).toBe(false);
    expect(
      shared.shiftBulkPutSchema.parse({
        userIds: [user.toUpperCase()],
        dates: [date],
        templateIds: [],
      }).userIds,
    ).toEqual([user]);
  });
  it('provides the four Vietnamese suggestions with valid segments', () => {
    expect(shared.SUGGESTED_SHIFT_TEMPLATES).toEqual([
      { name: 'Sáng', segments: [morning] },
      { name: 'Chiều', segments: [afternoon] },
      { name: 'Tối', segments: [{ startsLocal: '17:00', endsLocal: '20:00' }] },
      { name: 'Full', segments: [morning, afternoon] },
    ]);
    for (const template of shared.SUGGESTED_SHIFT_TEMPLATES)
      expect(shared.shiftTemplateCreateSchema.safeParse(template).success).toBe(true);
  });
});
