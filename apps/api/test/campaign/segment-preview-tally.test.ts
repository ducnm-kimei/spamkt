// S18-06c: pure tally of the segment preview rows (no database). D5: a listed friend-list
// (zalo_sync) customer is never added by an include list, so it counts as added and removed.
import { describe, expect, it } from 'vitest';
import {
  type PreviewRow,
  tallyPreviewRows,
} from '../../src/modules/campaign/segment-preview.repository.js';

const row = (id: string, flags: Partial<PreviewRow>): PreviewRow => ({
  id,
  matched: false,
  included: false,
  excluded: false,
  synced: false,
  ...flags,
});

describe('tallyPreviewRows', () => {
  it('counts a matched customer in total and keeps it', () => {
    expect(tallyPreviewRows([row('a', { matched: true })])).toEqual({
      ids: ['a'],
      total: 1,
      includedAdded: 0,
      excludedRemoved: 0,
    });
  });
  it('matched and excluded: total 1, removed 1, not kept', () => {
    expect(tallyPreviewRows([row('a', { matched: true, excluded: true })])).toEqual({
      ids: [],
      total: 1,
      includedAdded: 0,
      excludedRemoved: 1,
    });
  });
  it('included only: added 1 and kept', () => {
    expect(tallyPreviewRows([row('a', { included: true })])).toEqual({
      ids: ['a'],
      total: 0,
      includedAdded: 1,
      excludedRemoved: 0,
    });
  });
  it('included and synced: added 1, removed 1, not kept', () => {
    expect(tallyPreviewRows([row('a', { included: true, synced: true })])).toEqual({
      ids: [],
      total: 0,
      includedAdded: 1,
      excludedRemoved: 1,
    });
  });
  it('included and excluded: added 1, removed 1, not kept', () => {
    expect(tallyPreviewRows([row('a', { included: true, excluded: true })])).toEqual({
      ids: [],
      total: 0,
      includedAdded: 1,
      excludedRemoved: 1,
    });
  });
  it('remaining = total + includedAdded - excludedRemoved for every flag combination', () => {
    for (let mask = 0; mask < 16; mask++) {
      const flags = {
        matched: (mask & 1) !== 0,
        included: (mask & 2) !== 0,
        excluded: (mask & 4) !== 0,
        synced: (mask & 8) !== 0,
      };
      if (!flags.matched && !flags.included) continue; // such rows never leave the query
      const t = tallyPreviewRows([row('a', flags)]);
      expect(t.ids.length, JSON.stringify(flags)).toBe(
        t.total + t.includedAdded - t.excludedRemoved,
      );
    }
  });
  it('sums over several rows', () => {
    const t = tallyPreviewRows([
      row('m1', { matched: true }),
      row('m2', { matched: true, excluded: true }),
      row('x', { included: true }),
      row('z', { included: true, synced: true }),
    ]);
    expect(t).toEqual({ ids: ['m1', 'x'], total: 2, includedAdded: 2, excludedRemoved: 2 });
    expect(t.ids.length).toBe(t.total + t.includedAdded - t.excludedRemoved);
  });
});
