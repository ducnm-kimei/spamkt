// S6-13b: pure segment draft helpers. Client checks only help; the server still answers 400.
import { describe, expect, it } from 'vitest';
import {
  defaultSegmentBranch,
  draftErrors,
  draftFromSegment,
  emptySegmentDraft,
  filterFromDraft,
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
    expect(draftFromSegment(segment({ filterVersion: 2 })).editable).toBe(false);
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
