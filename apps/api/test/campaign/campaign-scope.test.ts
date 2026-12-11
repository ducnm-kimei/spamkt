// S6-07a: pure campaign branch coverage.
import type { EffectivePermissions } from '@spamkt/shared';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  campaignApproverMay,
  campaignAudienceWhere,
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

describe('campaignAudienceWhere (S15-08c, A13)', () => {
  const U = '0190a000-0000-7000-8000-0000000000c1';
  const render = (p: EffectivePermissions) =>
    new PgDialect().sqlToQuery(campaignAudienceWhere(p, U));
  const view = (scope: { all: boolean; branchIds: string[]; assigned?: boolean }) =>
    ({
      isOwner: false,
      permissions: {
        'campaign.create': { all: true, branchIds: [], assigned: false, own: false },
        'customer.view': { assigned: false, own: false, ...scope },
      },
    }) as EffectivePermissions;

  it('reaches nobody without customer.view, even with campaign.create all', () => {
    expect(render(grant({ all: true, branchIds: [] }))).toEqual({ sql: 'false', params: [] });
    expect(render(none)).toEqual({ sql: 'false', params: [] });
  });
  it('reaches every customer of the tenant (RLS) with customer.view all', () => {
    expect(render(view({ all: true, branchIds: [] }))).toEqual({ sql: 'true', params: [] });
  });
  it('narrows a branch scope by M6 membership on the unaliased customers table', () => {
    const q = render(view({ all: false, branchIds: [A] }));
    expect(q.sql).toContain('"customers"."id"');
    expect(q.sql).toContain('channel_account_branches');
    expect(q.params).toContain(A);
  });
  it("narrows an assigned scope to the user's assignee rows", () => {
    const q = render(view({ all: false, branchIds: [], assigned: true }));
    expect(q.sql).toContain('customer_assignees');
    expect(q.params).toContain(U);
  });
});
