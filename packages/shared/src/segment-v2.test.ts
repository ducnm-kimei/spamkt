// S18-06a (Q-86 (a)): segment filter v2 = v1 + includeCustomerIds / excludeCustomerIds /
// onlyIncluded. Pure: no database.
import { describe, expect, it } from 'vitest';
import {
  type SegmentFilter,
  SEGMENT_FILTER_FIELDS,
  changedFilterFields,
  parseSegmentFilter,
  segmentCreateSchema,
  segmentFilterCustomerIds,
  segmentPatchSchema,
  segmentPreviewBodySchema,
} from './segment-filter.ts';
import { buildSegmentParts, buildSegmentWhere } from './segment-sql.ts';

const U1 = '0190a000-0000-7000-8000-00000000000a';
const U2 = '0190a000-0000-7000-8000-00000000000b';
const ids = (prefix: string, n: number) =>
  Array.from(
    { length: n },
    (_, i) => `${prefix}-0000-7000-8000-${String(i + 1).padStart(12, '0')}`,
  );
const p = parseSegmentFilter;
const invalid = { ok: false, code: 'INVALID_FILTER' };
const GUARD = "c.source <> 'zalo_sync'";
// A listed id resolves to the surviving profile when that customer was merged after the list was
// saved (the merged row keeps its id with merged_into_id = survivor).
const listed = (n: number) =>
  `c.id IN (SELECT COALESCE(m.merged_into_id, m.id) FROM customers m WHERE m.tenant_id = current_setting('app.tenant_id')::uuid AND m.id = ANY($${n}::uuid[]))`;

function where(version: number, raw: unknown, startIndex = 1) {
  const r = p(version, raw);
  if (!r.ok) throw new Error(r.code);
  return buildSegmentWhere(r.filter, startIndex);
}

describe('parseSegmentFilter versions', () => {
  it('reads v1 as before and rejects v2 fields in v1', () => {
    expect(p(1, { tiers: ['vip'] })).toEqual({ ok: true, filter: { tiers: ['vip'] } });
    expect(p(1, { includeCustomerIds: [U1] })).toEqual(invalid);
    expect(p(1, { onlyIncluded: true })).toEqual(invalid);
  });

  it('reads v2 with or without the new fields', () => {
    expect(p(2, {}).ok).toBe(true);
    expect(p(2, { excludeCustomerIds: [U1] }).ok).toBe(true);
    expect(p(2, { tiers: ['vip'], includeCustomerIds: [U1], excludeCustomerIds: [U2] }).ok).toBe(
      true,
    );
  });

  it('rejects unknown versions', () => {
    expect(p(3, {})).toEqual({ ok: false, code: 'UNSUPPORTED_VERSION' });
    expect(p(0, {})).toEqual({ ok: false, code: 'UNSUPPORTED_VERSION' });
  });
});

describe('v2 customer id lists', () => {
  it('stores ids lowercase', () => {
    const r = p(2, { tiers: ['vip'], includeCustomerIds: [U1.toUpperCase()] });
    expect(r).toEqual({ ok: true, filter: { tiers: ['vip'], includeCustomerIds: [U1] } });
  });

  it('rejects duplicates (also by case), shared ids, empty and oversize lists', () => {
    expect(p(2, { tiers: ['vip'], includeCustomerIds: [U1, U1.toUpperCase()] })).toEqual(invalid);
    expect(
      p(2, { tiers: ['vip'], includeCustomerIds: [U1], excludeCustomerIds: [U1.toUpperCase()] }),
    ).toEqual(invalid);
    expect(p(2, { tiers: ['vip'], includeCustomerIds: [] })).toEqual(invalid);
    expect(p(2, { tiers: ['vip'], excludeCustomerIds: ids('0190a000', 201) })).toEqual(invalid);
    expect(p(2, { tiers: ['vip'], excludeCustomerIds: ids('0190a000', 200) }).ok).toBe(true);
  });

  it('rejects include without conditions or onlyIncluded (would mean the whole tenant)', () => {
    expect(p(2, { includeCustomerIds: [U1] })).toEqual(invalid);
  });

  it('rejects ids that are not uuids (phone numbers, unknown keys)', () => {
    expect(p(2, { tiers: ['vip'], includeCustomerIds: ['0912345678'] })).toEqual(invalid);
    expect(p(2, { phone: 'x' })).toEqual(invalid);
  });
});

describe('v2 onlyIncluded', () => {
  it('is valid alone or with include', () => {
    expect(p(2, { onlyIncluded: true, includeCustomerIds: [U1] }).ok).toBe(true);
    expect(p(2, { onlyIncluded: true }).ok).toBe(true);
  });

  it('rejects conditions, false and oversized payloads', () => {
    expect(p(2, { onlyIncluded: true, tiers: ['vip'] })).toEqual(invalid);
    expect(p(2, { onlyIncluded: false })).toEqual(invalid);
    expect(p(2, { x: 'a'.repeat(33000) })).toEqual(invalid);
  });
});

describe('v2 limits and field codes', () => {
  it('fits the largest payload under 32768 bytes', () => {
    const raw = {
      tagIdsAny: ids('0190b000', 20),
      tagIdsNone: ids('0190c000', 20),
      includeCustomerIds: ids('0190d000', 200),
      excludeCustomerIds: ids('0190e000', 200),
    };
    expect(JSON.stringify(raw).length).toBeLessThan(32768);
    expect(p(2, raw).ok).toBe(true);
  });

  it('lists the new codes last in SEGMENT_FILTER_FIELDS and reports their changes', () => {
    expect(changedFilterFields({}, { includeCustomerIds: [U1] })).toEqual(['includeCustomerIds']);
    expect(SEGMENT_FILTER_FIELDS).toHaveLength(15);
    expect(SEGMENT_FILTER_FIELDS.slice(-4)).toEqual([
      'includeCustomerIds',
      'excludeCustomerIds',
      'onlyIncluded',
      'importId',
    ]);
  });
});

it('an uploaded list stands alone, except for customers taken out', () => {
  const importId = '01890000-0000-7000-8000-000000000001';
  const other = '01890000-0000-7000-8000-000000000002';
  expect(parseSegmentFilter(2, { importId }).ok).toBe(true);
  expect(parseSegmentFilter(2, { importId, excludeCustomerIds: [other] }).ok).toBe(true);
  for (const mixed of [
    { tiers: ['vip'] },
    { includeCustomerIds: [other], onlyIncluded: true },
    { onlyIncluded: true },
  ])
    expect(parseSegmentFilter(2, { importId, ...mixed }).ok).toBe(false);
});

describe('buildSegmentWhere v2', () => {
  it('is identical to v1 when no include/exclude/flag is set', () => {
    for (const raw of [{}, { tiers: ['vip'] }, { sources: ['zalo_sync'] }]) {
      expect(where(2, raw)).toEqual(where(1, raw));
    }
  });

  it('adds AND NOT exclude after the conditions', () => {
    expect(where(2, { tiers: ['vip'], excludeCustomerIds: [U1] })).toEqual({
      sql: `c.merged_into_id IS NULL AND c.tier = ANY($1::text[]) AND ${GUARD} AND NOT (${listed(2)})`,
      params: [['vip'], [U1]],
    });
  });

  it('ORs the include branch, which keeps its own zalo_sync guard', () => {
    expect(where(2, { tiers: ['vip'], includeCustomerIds: [U1] })).toEqual({
      sql: `c.merged_into_id IS NULL AND ((c.tier = ANY($1::text[]) AND ${GUARD}) OR (${listed(2)} AND ${GUARD}))`,
      params: [['vip'], [U1]],
    });
    expect(where(2, { sources: ['zalo_sync'], includeCustomerIds: [U1] })).toEqual({
      sql: `c.merged_into_id IS NULL AND ((c.source = ANY($1::text[])) OR (${listed(2)} AND ${GUARD}))`,
      params: [['zalo_sync'], [U1]],
    });
  });

  it('onlyIncluded matches nothing but the listed ids', () => {
    expect(where(2, { onlyIncluded: true, includeCustomerIds: [U1] })).toEqual({
      sql: `c.merged_into_id IS NULL AND ((FALSE) OR (${listed(1)} AND ${GUARD}))`,
      params: [[U1]],
    });
    expect(where(2, { onlyIncluded: true })).toEqual({
      sql: 'c.merged_into_id IS NULL AND FALSE',
      params: [],
    });
  });

  it('resolves merged ids to the surviving profile in the exclude list', () => {
    const { exclude } = buildSegmentParts({ excludeCustomerIds: [U1] });
    expect(exclude).toBe(
      listed(1),
    );
  });

  it('resolves merged ids to the surviving profile in the include list', () => {
    const { include } = buildSegmentParts({ tiers: ['vip'], includeCustomerIds: [U1] });
    expect(include).toBe(listed(2));
    expect(include).toContain('COALESCE(m.merged_into_id, m.id)');
    expect(include).toContain("m.tenant_id = current_setting('app.tenant_id')::uuid");
  });

  it('onlyIncluded with merged include ids maps to the survivor behind the zalo_sync guard', () => {
    expect(where(2, { onlyIncluded: true, includeCustomerIds: [U1, U2] })).toEqual({
      sql: `c.merged_into_id IS NULL AND ((FALSE) OR (${listed(1)} AND ${GUARD}))`,
      params: [[U1, U2]],
    });
  });

  it('numbers parameters from startIndex: v1, then include, then exclude', () => {
    const { sql, params } = where(
      2,
      { tiers: ['vip'], includeCustomerIds: [U1], excludeCustomerIds: [U2] },
      5,
    );
    expect(params).toEqual([['vip'], [U1], [U2]]);
    expect(sql).toContain('$5');
    expect(sql).toContain('$6');
    expect(sql).toContain('$7');
    expect(sql).not.toContain('$1');
    expect(sql.indexOf('$5')).toBeLessThan(sql.indexOf('$6'));
    expect(sql.indexOf('$6')).toBeLessThan(sql.indexOf('$7'));
  });

  // A subquery that names the outer row runs again for every customer: an uploaded list of 3200 rows
  // over 10000 customers passed statement_timeout (503 on the preview and on campaign creation).
  it('never refers to the outer customer inside an id-list subquery', () => {
    const { cond, exclude } = buildSegmentParts({ importId: U1, excludeCustomerIds: [U2] });
    const { include } = buildSegmentParts({ onlyIncluded: true, includeCustomerIds: [U1] });
    for (const part of [cond, include, exclude]) {
      expect(part).toMatch(/^c\.id IN \(SELECT /u);
      expect(part!.slice('c.id IN '.length)).not.toMatch(/\bc\./u);
      expect(part).toContain("tenant_id = current_setting('app.tenant_id')::uuid");
    }
  });

  it('exposes the parts', () => {
    expect(buildSegmentParts({ tiers: ['vip'], excludeCustomerIds: [U1] })).toEqual({
      guard: 'c.merged_into_id IS NULL',
      cond: `c.tier = ANY($1::text[]) AND ${GUARD}`,
      include: null,
      exclude: listed(2),
      params: [['vip'], [U1]],
    });
  });

  it('throws for onlyIncluded with conditions and for unknown keys at the builder', () => {
    expect(() => buildSegmentWhere({ onlyIncluded: true, tiers: ['vip'] })).toThrow(RangeError);
    expect(() => buildSegmentWhere({ phone: 'x' } as unknown as SegmentFilter)).toThrow(RangeError);
  });
});

describe('S18-06c: v2 write schemas and segmentFilterCustomerIds', () => {
  const acc = '0190a000-0000-7000-8000-0000000000aa';
  const filter = { tiers: ['vip'], includeCustomerIds: [U1] };
  const create = (filterVersion: unknown) =>
    segmentCreateSchema.safeParse({ name: 'S', branchId: null, filterVersion, filter }).success;

  it('create accepts filterVersion 1 and 2, rejects 3 and 0', () => {
    expect(create(1)).toBe(true);
    expect(create(2)).toBe(true);
    expect(create(3)).toBe(false);
    expect(create(0)).toBe(false);
  });
  it('patch accepts filterVersion 2 with a filter, rejects 3', () => {
    expect(segmentPatchSchema.safeParse({ version: 1, filterVersion: 2, filter }).success).toBe(
      true,
    );
    expect(segmentPatchSchema.safeParse({ version: 1, filterVersion: 3, filter }).success).toBe(
      false,
    );
  });
  it('preview body accepts filterVersion 2, rejects 3', () => {
    const ok = (filterVersion: number) =>
      segmentPreviewBodySchema.safeParse({ channelAccountId: acc, filterVersion, filter }).success;
    expect(ok(2)).toBe(true);
    expect(ok(3)).toBe(false);
  });
  it('lists include ids then exclude ids; empty for v1 and for no lists', () => {
    const f = {
      tiers: ['vip'],
      includeCustomerIds: [U1],
      excludeCustomerIds: [U2],
    } as SegmentFilter;
    expect(segmentFilterCustomerIds(f)).toEqual([U1, U2]);
    expect(segmentFilterCustomerIds({ tiers: ['vip'] } as SegmentFilter)).toEqual([]);
    expect(
      segmentFilterCustomerIds({ tiers: ['vip'], excludeCustomerIds: [U2] } as SegmentFilter),
    ).toEqual([U2]);
    const v1 = p(1, { tiers: ['vip'] });
    expect(v1.ok && segmentFilterCustomerIds(v1.filter)).toEqual([]);
  });
});
