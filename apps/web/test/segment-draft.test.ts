// S6-13b: pure segment draft helpers. Client checks only help; the server still answers 400.
import { describe, expect, it } from 'vitest';
import {
  addPicked,
  defaultSegmentBranch,
  draftErrors,
  draftFromSegment,
  emptySegmentDraft,
  filterFromDraft,
  filterVersionOf,
  removePicked,
  segmentCreateBody,
  segmentPatchBody,
  toggleValue,
  type SegmentDraft,
} from '../lib/campaign/segment-draft';
import type { Segment } from '../lib/campaign/segment';
import { uid } from './helpers/api-harness';

const TIERS = ['new', 'loyal', 'vip'] as const;
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const draft = (over: Partial<SegmentDraft> = {}): SegmentDraft => ({
  ...emptySegmentDraft(null),
  name: 'VIP',
  ...over,
});
const segment = (over: Partial<Segment> = {}): Segment => ({
  id: uid(50),
  branchId: uid(2),
  name: 'Khách VIP',
  filterVersion: 1,
  filter: { tiers: ['vip'] },
  status: 'active',
  version: 3,
  createdAt: '2026-11-20T03:00:00.000Z',
  updatedAt: '2026-11-21T03:00:00.000Z',
  ...over,
});

describe('segment draft', () => {
  it('starts empty with a name error', () => {
    const d = emptySegmentDraft(uid(2));
    expect(d.branchId).toBe(uid(2));
    expect(filterFromDraft(d)).toEqual({});
    expect(draftErrors(d)).toEqual(['name']);
  });

  it('trims the name and counts code points', () => {
    expect(segmentCreateBody(draft({ name: '  VIP  ' })).name).toBe('VIP');
    expect(draftErrors(draft({ name: '😀'.repeat(120) }))).toEqual([]);
    expect(draftErrors(draft({ name: 'a'.repeat(121) }))).toEqual(['name']);
    expect(draftErrors(draft({ name: '   ' }))).toEqual(['name']);
  });

  it('toggles values in their catalogue order', () => {
    const one = toggleValue(toggleValue([], 'vip', TIERS), 'new', TIERS);
    expect(one).toEqual(['new', 'vip']);
    expect(toggleValue(one, 'vip', TIERS)).toEqual(['new']);
    expect(toggleValue(toggleValue([], 12, MONTHS), 1, MONTHS)).toEqual([1, 12]);
  });

  it('checks the created range', () => {
    expect(draftErrors(draft({ createdFrom: '2026-12-02', createdTo: '2026-12-01' }))).toEqual([
      'createdRange',
    ]);
    expect(draftErrors(draft({ createdFrom: '2026-12-01', createdTo: '2026-12-01' }))).toEqual([]);
  });

  it('needs both appointment dates', () => {
    const d = draft({ appointment: 'completed_between', apptFrom: '2026-12-01', apptTo: '' });
    expect(draftErrors(d)).toEqual(['apptRange']);
  });

  it('reports a filter the schema rejects', () => {
    const tags = Array.from({ length: 21 }, (_, i) => uid(10 + i));
    expect(draftErrors(draft({ tagIdsAny: tags }))).toEqual(['filter']);
  });

  it('builds only the set fields', () => {
    const d = draft({
      tiers: ['vip'],
      birthMonths: [1, 12],
      createdFrom: '2026-01-01',
      sale: 'no_sale',
      appointment: 'completed_between',
      apptFrom: '2026-02-01',
      apptTo: '2026-03-01',
    });
    expect(filterFromDraft(d)).toEqual({
      tiers: ['vip'],
      birthMonths: [1, 12],
      createdFrom: '2026-01-01',
      sale: { kind: 'no_sale' },
      appointment: { kind: 'completed_between', from: '2026-02-01', to: '2026-03-01' },
    });
    expect(filterFromDraft(draft({ appointment: 'never', sale: 'has_sale' }))).toEqual({
      sale: { kind: 'has_sale' },
      appointment: { kind: 'never' },
    });
  });

  it('keeps chosen Sale users and round-trips unchanged', () => {
    const filter = { sale: { kind: 'sale', userIds: [uid(9)] } };
    const { draft: d, editable } = draftFromSegment(segment({ filter }));
    expect(editable).toBe(true);
    expect(d.sale).toBe('kept');
    expect(filterFromDraft(d)).toEqual(filter);
    expect(segmentPatchBody(segment({ filter }), d, editable)).toBeNull();
  });

  it('is not editable for an unknown filter or version', () => {
    const bad = draftFromSegment(segment({ filter: { phone: 'x' } }));
    expect(bad.editable).toBe(false);
    expect(bad.draft).toEqual({ ...emptySegmentDraft(uid(2)), name: 'Khách VIP' });
    expect(draftFromSegment(segment({ filterVersion: 3 })).editable).toBe(false);
    expect(draftFromSegment(segment({ filterVersion: 2 })).editable).toBe(true);
  });

  it('builds the smallest patch', () => {
    const s = segment();
    const { draft: d } = draftFromSegment(s);
    expect(segmentPatchBody(s, d, true)).toBeNull();
    expect(segmentPatchBody(s, { ...d, name: ' Mới ' }, true)).toEqual({ version: 3, name: 'Mới' });
    expect(segmentPatchBody(s, { ...d, tiers: ['new', 'vip'] }, true)).toEqual({
      version: 3,
      filterVersion: 1,
      filter: { tiers: ['new', 'vip'] },
    });
    expect(segmentPatchBody(s, { ...d, name: 'Mới', tiers: [] }, false)).toEqual({
      version: 3,
      name: 'Mới',
    });
  });

  it('creates with filter version 1', () => {
    expect(segmentCreateBody(draft({ tiers: ['vip'] }))).toEqual({
      name: 'VIP',
      branchId: null,
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    });
  });

  it('picks the default scope', () => {
    const b = [{ id: uid(2), name: 'Q1' }];
    expect(defaultSegmentBranch({ tenantWide: true, branches: b })).toBeNull();
    expect(defaultSegmentBranch({ tenantWide: false, branches: b })).toBe(uid(2));
    expect(defaultSegmentBranch({ tenantWide: false, branches: [] })).toBeNull();
  });
});

const cid = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const many = (count: number) => Array.from({ length: count }, (_, i) => cid(i + 1));

describe('segment draft v2 customers', () => {
  const a = cid(1);
  const b = cid(2);
  const c = cid(3);

  it('sets onlyIncluded when including customers without conditions', () => {
    const f = filterFromDraft(draft({ includeIds: [a] }));
    expect(f).toEqual({ includeCustomerIds: [a], onlyIncluded: true });
    expect(filterVersionOf(f)).toBe(2);
  });

  it('keeps conditions with include and never flags exclude-only', () => {
    const withTiers = filterFromDraft(draft({ tiers: ['vip'], includeIds: [a] }));
    expect(withTiers).toEqual({ tiers: ['vip'], includeCustomerIds: [a] });
    expect('onlyIncluded' in withTiers).toBe(false);
    expect(filterVersionOf(withTiers)).toBe(2);
    const excluded = filterFromDraft(draft({ excludeIds: [b] }));
    expect(excluded).toEqual({ excludeCustomerIds: [b] });
    expect('onlyIncluded' in excluded).toBe(false);
    expect(filterVersionOf(excluded)).toBe(2);
  });

  it('omits empty lists and stays version 1', () => {
    const f = filterFromDraft(draft({ includeIds: [], excludeIds: [] }));
    expect(f).toEqual({});
    expect(filterVersionOf(f)).toBe(1);
  });

  it('moves picked ids between lists, ignores duplicates and caps at 200', () => {
    const base = draft({ includeIds: [a], excludeIds: [b] });
    expect(addPicked(base, 'exclude', a)).toMatchObject({
      includeIds: [],
      excludeIds: [b, a],
    });
    expect(addPicked(base, 'include', a)).toBe(base);
    expect(removePicked(base, 'include', a)).toMatchObject({
      includeIds: [],
      excludeIds: [b],
    });
    const capped = draft({ includeIds: many(199) });
    const full = addPicked(capped, 'include', cid(500));
    expect(full.includeIds).toHaveLength(200);
    expect(addPicked(full, 'include', cid(501))).toBe(full);
  });

  it('round-trips a v2 filter regardless of id order', () => {
    const s = segment({
      filterVersion: 2,
      filter: { tiers: ['vip'], includeCustomerIds: [b, a], excludeCustomerIds: [c] },
    });
    const { draft: d, editable } = draftFromSegment(s);
    expect(editable).toBe(true);
    expect(d.includeIds).toEqual([b, a]);
    expect(segmentPatchBody(s, d, editable)).toBeNull();
    expect(segmentPatchBody(s, { ...d, includeIds: [a, b] }, editable)).toBeNull();
  });

  it('patches with version 2 when adding, and version 1 when clearing lists', () => {
    const s = segment({
      filterVersion: 2,
      filter: { tiers: ['vip'], includeCustomerIds: [a], excludeCustomerIds: [b] },
    });
    const { draft: d } = draftFromSegment(s);
    expect(segmentPatchBody(s, addPicked(d, 'include', c), true)).toEqual({
      version: 3,
      filterVersion: 2,
      filter: { tiers: ['vip'], includeCustomerIds: [a, c], excludeCustomerIds: [b] },
    });
    expect(segmentPatchBody(s, { ...d, includeIds: [], excludeIds: [] }, true)).toEqual({
      version: 3,
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    });
  });

  it('flags overlapping lists and more than 200 ids', () => {
    expect(draftErrors(draft({ includeIds: [a], excludeIds: [a] }))).toContain('filter');
    expect(draftErrors(draft({ includeIds: many(201) }))).toContain('filter');
  });
});
