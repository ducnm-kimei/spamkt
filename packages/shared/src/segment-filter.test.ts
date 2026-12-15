import { describe, expect, it } from 'vitest';
import {
  SEGMENT_FILTER_FIELDS,
  changedFilterFields,
  parseSegmentFilter,
  segmentCreateSchema,
  segmentListQuerySchema,
  segmentPatchSchema,
  segmentPreviewBodySchema,
  SEGMENT_PREVIEW_SAMPLE_MAX,
  segmentFilterV1Schema,
  type SegmentFilterV1,
} from './segment-filter.ts';
import { buildSegmentWhere } from './segment-sql.ts';

const U1 = '0190a000-0000-7000-8000-000000000001';
const U2 = '0190a000-0000-7000-8000-000000000002';
const U3 = '0190a000-0000-7000-8000-000000000003';
const uuids = (n: number) =>
  Array.from({ length: n }, (_, i) => `0190a000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`);

describe('segmentFilterV1Schema', () => {
  it('accepts {} and a full filter', () => {
    expect(segmentFilterV1Schema.safeParse({}).success).toBe(true);
    expect(
      segmentFilterV1Schema.safeParse({
        tagIdsAny: [U1],
        tiers: ['vip'],
        createdFrom: '2026-03-01',
        createdTo: '2026-03-01',
        sale: { kind: 'sale', userIds: [U2] },
        appointment: { kind: 'completed_between', from: '2026-01-01', to: '2026-01-01' },
      }).success,
    ).toBe(true);
  });
  it.each([
    { sources: ['zalo'] },
    { sources: ['manual'] },
    { sources: ['booking'] },
    { sources: ['zalo', 'manual', 'booking'] },
  ])('accepts segment sources $sources', (raw) => {
    expect(segmentFilterV1Schema.safeParse(raw).success).toBe(true);
  });
  it.each([
    ['unknown key', { phone: '0912345678' }],
    ['empty array', { tagIdsAny: [] }],
    ['21 uuids', { tagIdsNone: uuids(21) }],
    ['bad uuid', { tagIdsAny: ['x'] }],
    ['month 0', { birthMonths: [0] }],
    ['month 13', { birthMonths: [13] }],
    ['to before from', { createdFrom: '2026-03-02', createdTo: '2026-03-01' }],
    ['impossible date', { createdFrom: '2026-02-30' }],
    ['duplicate tiers', { tiers: ['vip', 'vip'] }],
    ['empty stages', { stages: [] }],
    ['import source', { sources: ['import'] }],
    ['mixed import source', { sources: ['zalo', 'import'] }],
    ['sale without users', { sale: { kind: 'sale' } }],
    [
      'appointment to before from',
      { appointment: { kind: 'completed_between', from: '2026-02-02', to: '2026-02-01' } },
    ],
  ])('rejects %s', (_n, raw) => {
    expect(segmentFilterV1Schema.safeParse(raw).success).toBe(false);
  });
});

describe('parseSegmentFilter', () => {
  it('parses version 1', () => {
    expect(parseSegmentFilter(1, { tiers: ['vip'] })).toEqual({
      ok: true,
      filter: { tiers: ['vip'] },
    });
  });
  it.each([3, 0])('version %i is unsupported', (v) => {
    expect(parseSegmentFilter(v, {})).toEqual({ ok: false, code: 'UNSUPPORTED_VERSION' });
  });
  it('invalid and oversized', () => {
    expect(parseSegmentFilter(1, { phone: 'x' })).toEqual({ ok: false, code: 'INVALID_FILTER' });
    expect(parseSegmentFilter(1, { tiers: ['x'.repeat(9000)] })).toEqual({
      ok: false,
      code: 'INVALID_FILTER',
    });
  });
});

describe('changedFilterFields', () => {
  it('lists differing fields in field order', () => {
    expect(changedFilterFields({ tiers: ['vip'] }, { tiers: ['vip'] })).toEqual([]);
    expect(changedFilterFields({ tiers: ['vip'] }, { tiers: ['new'] })).toEqual(['tiers']);
    expect(
      changedFilterFields({ sources: ['zalo'] }, { tagIdsAny: [U1], genders: ['male'] }),
    ).toEqual(['tagIdsAny', 'genders', 'sources']);
    expect(SEGMENT_FILTER_FIELDS[0]).toBe('tagIdsAny');
  });
});

describe('buildSegmentWhere', () => {
  it('empty filter', () => {
    expect(buildSegmentWhere({})).toEqual({
      sql: "c.merged_into_id IS NULL AND c.source <> 'zalo_sync'",
      params: [],
    });
  });
  it('excludes zalo_sync customers unless the sources list names zalo_sync (S15-15e)', () => {
    expect(buildSegmentWhere({ tiers: ['vip'] }).sql).toContain("c.source <> 'zalo_sync'");
    const zaloOnly = buildSegmentWhere({ sources: ['zalo'] });
    expect(zaloOnly.sql).not.toContain('<>');
    expect(zaloOnly.params).toEqual([['zalo']]);
    const synced = buildSegmentWhere({ sources: ['zalo_sync'] });
    expect(synced.sql).toBe('c.merged_into_id IS NULL AND c.source = ANY($1::text[])');
    expect(synced.params).toEqual([['zalo_sync']]);
    expect(segmentFilterV1Schema.safeParse({ sources: ['zalo_sync'] }).success).toBe(true);
  });
  it('full filter binds every value', () => {
    const filter: SegmentFilterV1 = {
      tagIdsAny: [U1],
      tagIdsNone: [U2],
      tiers: ['vip'],
      stages: ['dormant'],
      genders: ['female'],
      sources: ['zalo'],
      birthMonths: [3],
      createdFrom: '2026-03-01',
      createdTo: '2026-03-01',
      sale: { kind: 'sale', userIds: [U3] },
      appointment: { kind: 'completed_between', from: '2026-03-01', to: '2026-03-01' },
    };
    const { sql, params } = buildSegmentWhere(filter);
    const indexes = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    expect(params).toHaveLength(12);
    expect([...new Set(indexes)]).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    for (const v of [U1, U2, U3, 'vip', 'dormant', 'female', 'zalo', '2026-03-01']) {
      expect(sql).not.toContain(v);
    }
    expect(sql.startsWith('c.merged_into_id IS NULL AND ')).toBe(true);
  });
  it('startIndex', () => {
    const { sql } = buildSegmentWhere({ tiers: ['vip'] }, 5);
    expect(sql).toContain('$5');
    expect(sql).not.toContain('$1');
  });
  it('day bounds in Vietnam time', () => {
    const { params } = buildSegmentWhere({ createdFrom: '2026-03-01', createdTo: '2026-03-01' });
    expect(params).toEqual(['2026-02-28T17:00:00.000Z', '2026-03-01T17:00:00.000Z']);
  });
  it('sale kinds', () => {
    expect(buildSegmentWhere({ sale: { kind: 'has_sale' } }).sql).toContain(
      'EXISTS (SELECT 1 FROM customer_assignees a',
    );
    expect(buildSegmentWhere({ sale: { kind: 'has_sale' } }).sql).not.toContain('NOT EXISTS');
    expect(buildSegmentWhere({ sale: { kind: 'no_sale' } }).sql).toContain(
      'NOT EXISTS (SELECT 1 FROM customer_assignees a',
    );
    const s = buildSegmentWhere({ sale: { kind: 'sale', userIds: [U1] } });
    expect(s.sql).toContain('a.user_id = ANY($1::uuid[])');
    expect(s.params).toEqual([[U1]]);
  });
  it('appointment kinds', () => {
    const never = buildSegmentWhere({ appointment: { kind: 'never' } });
    expect(never.sql).toContain('NOT EXISTS (SELECT 1 FROM appointments ap');
    expect(never.sql).not.toContain('completed');
    const done = buildSegmentWhere({
      appointment: { kind: 'completed_between', from: '2026-03-01', to: '2026-03-02' },
    });
    expect(done.sql).toContain("ap.status = 'completed'");
    expect(done.params).toEqual(['2026-02-28T17:00:00.000Z', '2026-03-02T17:00:00.000Z']);
  });
  it('unknown key throws', () => {
    expect(() => buildSegmentWhere({ phone: 'x' } as never)).toThrow(RangeError);
  });
});

describe('segment API schemas (S6-07a)', () => {
  const base = { name: 'VIP', branchId: null, filterVersion: 1, filter: {} };
  it('accepts a valid create body and trims the name', () => {
    expect(segmentCreateSchema.parse({ ...base, name: '  VIP  ' }).name).toBe('VIP');
  });
  it.each([
    { filterVersion: 2 },
    { name: '' },
    { name: '   ' },
    { name: 'x'.repeat(121) },
    { filter: undefined },
    { extra: 1 },
  ])('rejects create body %j', (patch) => {
    expect(segmentCreateSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });
  it('patch: rejects branchId, lone filter or filterVersion, bad version', () => {
    expect(segmentPatchSchema.safeParse({ version: 1, name: 'A' }).success).toBe(true);
    expect(segmentPatchSchema.safeParse({ version: 1, filterVersion: 1, filter: {} }).success).toBe(
      true,
    );
    for (const bad of [
      { version: 1, branchId: null },
      { version: 1, filter: {} },
      { version: 1, filterVersion: 1 },
      { version: 0 },
      { name: 'A' },
    ])
      expect(segmentPatchSchema.safeParse(bad).success).toBe(false);
  });
  it('list query defaults and bounds', () => {
    expect(segmentListQuerySchema.parse({})).toEqual({ status: 'active', limit: 30 });
    expect(segmentListQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
  });
  it('filters with phone, skin, health or free text are INVALID_FILTER', () => {
    for (const raw of [
      { phone: '+84901234567' },
      { skinType: 'dry' },
      { allergy: ['x'] },
      { note: 'x' },
      { search: 'x' },
    ])
      expect(parseSegmentFilter(1, raw)).toEqual({ ok: false, code: 'INVALID_FILTER' });
  });
});

describe('segmentPreviewBodySchema', () => {
  const acc = '0190a000-0000-7000-8000-0000000000aa';
  const ok = (v: unknown) => segmentPreviewBodySchema.safeParse(v).success;
  it('takes exactly one of segmentId or filter with filterVersion', () => {
    expect(SEGMENT_PREVIEW_SAMPLE_MAX).toBe(20);
    expect(ok({ channelAccountId: acc, segmentId: U1 })).toBe(true);
    expect(ok({ channelAccountId: acc, filterVersion: 1, filter: { tiers: ['vip'] } })).toBe(true);
    expect(ok({ channelAccountId: acc })).toBe(false);
    expect(ok({ channelAccountId: acc, segmentId: U1, filterVersion: 1, filter: {} })).toBe(false);
    expect(ok({ channelAccountId: acc, filter: {} })).toBe(false);
    expect(ok({ channelAccountId: acc, filterVersion: 1 })).toBe(false);
  });
  it('rejects a missing account, a bad version and extra keys', () => {
    expect(ok({ segmentId: U1 })).toBe(false);
    expect(ok({ channelAccountId: acc, filterVersion: 2, filter: {} })).toBe(false);
    expect(ok({ channelAccountId: acc, segmentId: U1, extra: 1 })).toBe(false);
    expect(ok({ channelAccountId: 'x', segmentId: U1 })).toBe(false);
  });
});
