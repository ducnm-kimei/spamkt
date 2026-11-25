// S6-13a: who sees which segment scopes and edit buttons. Display only; the server decides.
import { describe, expect, it } from 'vitest';
import type { Me } from '../lib/auth/use-me';
import { canEditSegment, parseSegmentStatus, segmentScopes } from '../lib/campaign/segment';
import { managerMe, ownerMe, uid } from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL },
} as unknown as Me;
const manager = {
  ...managerMe,
  branches: [
    { id: uid(2), name: 'Cơ sở Q1' },
    { id: uid(3), name: 'Cơ sở Q3' },
  ],
  permissions: {
    ...managerMe.permissions,
    'campaign.create': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
} as unknown as Me;
const revoked = { ...ownerMe, permissions: { ...ownerMe.permissions } } as unknown as Me;

describe('segmentScopes', () => {
  it('gives the owner the whole spa and every branch', () => {
    expect(segmentScopes(owner)).toEqual({ tenantWide: true, branches: owner.branches });
  });
  it('gives a branch manager only the branches of the scope', () => {
    expect(segmentScopes(manager)).toEqual({
      tenantWide: false,
      branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
    });
  });
  it('gives nothing when campaign.create is revoked', () => {
    expect(segmentScopes(revoked)).toEqual({ tenantWide: false, branches: [] });
    expect(canEditSegment({ branchId: uid(2) }, revoked)).toBe(false);
  });
});

describe('canEditSegment', () => {
  it.each([
    ['owner, tenant-wide', owner, null, true],
    ['owner, branch', owner, uid(3), true],
    ['manager, own branch', manager, uid(2), true],
    ['manager, tenant-wide', manager, null, false],
    ['manager, other branch', manager, uid(3), false],
  ])('%s', (_label, me, branchId, expected) => {
    expect(canEditSegment({ branchId }, me)).toBe(expected);
  });
});

describe('parseSegmentStatus', () => {
  it.each([
    ['luu-tru', 'archived'],
    [null, 'active'],
    ['archived', 'active'],
  ])('%s → %s', (raw, expected) => {
    expect(parseSegmentStatus(raw)).toBe(expected);
  });
});
