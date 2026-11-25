// S6-07a: pure campaign branch coverage.
import type { EffectivePermissions } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import {
  campaignApproverMay,
  campaignBranchCovered,
} from '../../src/modules/campaign/campaign-scope.js';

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

describe('campaignApproverMay', () => {
  const U = '0190a000-0000-7000-8000-0000000000c1';
  const C = '0190a000-0000-7000-8000-0000000000c2';
  const approve = (scope: { all: boolean; branchIds: string[] }): EffectivePermissions => ({
    isOwner: false,
    permissions: { 'campaign.approve': { ...scope, assigned: false, own: false } },
  });
  const row = { branchId: A, createdBy: C };
  const all = { all: true, branchIds: [] };
  it('all approves when approval is required or not, never as creator', () => {
    expect(campaignApproverMay(approve(all), U, row, true)).toBe(true);
    expect(campaignApproverMay(approve(all), C.toUpperCase(), row, true)).toBe(false);
    expect(campaignApproverMay(approve(all), C, row, false)).toBe(false);
  });
  it('branch approver only when approval is not required', () => {
    const branch = approve({ all: false, branchIds: [A] });
    expect(campaignApproverMay(branch, U, row, true)).toBe(false);
    expect(campaignApproverMay(branch, U, row, false)).toBe(true);
    expect(campaignApproverMay(approve({ all: false, branchIds: [B] }), U, row, false)).toBe(false);
  });
  it('create only never approves', () => {
    expect(campaignApproverMay(grant(all), U, row, false)).toBe(false);
  });
});
