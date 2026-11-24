// S6-07a: pure campaign branch coverage.
import type { EffectivePermissions } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { campaignBranchCovered } from '../../src/modules/campaign/campaign-scope.js';

const A = '0190a000-0000-7000-8000-00000000000a';
const B = '0190a000-0000-7000-8000-00000000000b';
const grant = (scope: { all: boolean; branchIds: string[] }): EffectivePermissions => ({
  isOwner: false,
  permissions: { 'campaign.create': { ...scope, assigned: false, own: false } },
});
const none: EffectivePermissions = { isOwner: false, permissions: {} };

describe('campaignBranchCovered', () => {
  it('spa-wide (null) needs all', () => {
    expect(campaignBranchCovered(grant({ all: true, branchIds: [] }), null)).toBe(true);
    expect(campaignBranchCovered(grant({ all: false, branchIds: [A] }), null)).toBe(false);
  });
  it('a branch needs all or the branch in the set', () => {
    expect(campaignBranchCovered(grant({ all: false, branchIds: [A] }), A)).toBe(true);
    expect(campaignBranchCovered(grant({ all: false, branchIds: [A] }), B)).toBe(false);
    expect(campaignBranchCovered(grant({ all: true, branchIds: [] }), B)).toBe(true);
  });
  it('no grant covers nothing; UUID case is ignored', () => {
    expect(campaignBranchCovered(none, A)).toBe(false);
    expect(campaignBranchCovered(none, null)).toBe(false);
    expect(campaignBranchCovered(grant({ all: false, branchIds: [A.toUpperCase()] }), A)).toBe(
      true,
    );
    expect(campaignBranchCovered(grant({ all: false, branchIds: [A] }), A.toUpperCase())).toBe(
      true,
    );
  });
});
