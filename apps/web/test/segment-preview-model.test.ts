// S6-13c: pure helpers of the segment preview panel.
import { describe, expect, it } from 'vitest';
import { accountOptions, exclusionRows, previewBody } from '../lib/campaign/preview';
import type { ChannelHealthRow } from '../lib/channel/queries';
import { uid } from './helpers/api-harness';

const row = (
  n: number,
  branchId: string,
  branchName: string,
  displayName: string | null,
): ChannelHealthRow =>
  ({
    id: uid(n),
    branchId,
    branchName,
    displayName,
    sessionState: 'connected',
  }) as ChannelHealthRow;

const q3 = row(11, uid(3), 'Cơ sở Q3', 'Zalo Q3');
const q1 = row(10, uid(2), 'Cơ sở Q1', 'Zalo Q1');

describe('accountOptions', () => {
  it('keeps only the rows of the branch', () => {
    expect(accountOptions([q3, q1], uid(2))).toEqual([
      { id: uid(10), label: 'Zalo Q1', branchName: 'Cơ sở Q1', state: 'connected' },
    ]);
  });
  it('lists every row sorted by branch for a tenant-wide segment', () => {
    expect(accountOptions([q3, q1], null).map((o) => o.id)).toEqual([uid(10), uid(11)]);
  });
  it('returns nothing for an unknown branch', () => {
    expect(accountOptions([q3, q1], uid(9))).toEqual([]);
  });
  it('falls back to the branch name without a display name', () => {
    expect(accountOptions([row(12, uid(2), 'Cơ sở Q1', null)], uid(2))[0]?.label).toBe('Cơ sở Q1');
  });
});

describe('previewBody', () => {
  it('sends a saved segment by id only', () => {
    expect(previewBody(uid(10), { segmentId: uid(50) })).toEqual({
      channelAccountId: uid(10),
      segmentId: uid(50),
    });
  });
  it('sends a draft filter with its version only', () => {
    const body = previewBody(uid(10), { filter: { tiers: ['vip'] } });
    expect(body).toEqual({
      channelAccountId: uid(10),
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    });
    expect('segmentId' in body).toBe(false);
  });
  it('sends a v2 draft filter with its version', () => {
    const filter = { includeCustomerIds: [uid(70)], onlyIncluded: true };
    expect(previewBody(uid(10), { filter, filterVersion: 2 })).toEqual({
      channelAccountId: uid(10),
      filterVersion: 2,
      filter,
    });
  });
});

describe('exclusionRows', () => {
  it('keeps the shared reason order and drops zero counts', () => {
    expect(
      exclusionRows({
        exclusions: [
          { reason: 'recent_contact', count: 2 },
          { reason: 'no_thread', count: 41 },
          { reason: 'opted_out', count: 0 },
        ],
      }),
    ).toEqual([
      { reason: 'no_thread', count: 41 },
      { reason: 'recent_contact', count: 2 },
    ]);
  });
});
