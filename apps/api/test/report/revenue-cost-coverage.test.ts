// S25-08a: the pure rule that decides whether the product profit block may be issued.
import { describe, expect, it } from 'vitest';
import { costCoversReport } from '../../src/modules/report/billing-report.service.js';

const A = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1b20';
const B = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1b30';
const user = '0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1c20';
const scope = (all: boolean, branchIds: string[] = []) => ({
  all,
  branchIds,
  assigned: false,
  own: false,
});

describe('costCoversReport', () => {
  it('is false without a cost_view grant', () => {
    expect(costCoversReport(null, { userId: user, scope: scope(true) })).toBe(false);
  });

  it('is true when cost_view is on all branches', () => {
    expect(
      costCoversReport({ all: true, branchIds: [] }, { userId: user, scope: scope(true) }),
    ).toBe(true);
  });

  it('is false for a branch cost grant against an all-branch report without a filter', () => {
    expect(
      costCoversReport({ all: false, branchIds: [A] }, { userId: user, scope: scope(true) }),
    ).toBe(false);
  });

  it('is true when the filter narrows the report to the covered branch', () => {
    expect(
      costCoversReport(
        { all: false, branchIds: [A] },
        { userId: user, scope: scope(true), branchFilter: [A] },
      ),
    ).toBe(true);
  });

  it('is false when the branch report scope has a branch the cost grant misses', () => {
    expect(
      costCoversReport(
        { all: false, branchIds: [A] },
        { userId: user, scope: scope(false, [A, B]) },
      ),
    ).toBe(false);
  });

  it('is true when the filter leaves only covered branches of a branch scope', () => {
    expect(
      costCoversReport(
        { all: false, branchIds: [A] },
        { userId: user, scope: scope(false, [A, B]), branchFilter: [A] },
      ),
    ).toBe(true);
  });

  it('is false for an empty set, no scope or a scope without branches', () => {
    const cov = { all: true, branchIds: [] };
    expect(costCoversReport(cov, { userId: user, scope: undefined })).toBe(false);
    expect(costCoversReport(cov, { userId: user, scope: scope(false, []) })).toBe(false);
    expect(
      costCoversReport(cov, { userId: user, scope: scope(false, [A]), branchFilter: [B] }),
    ).toBe(false);
    expect(costCoversReport(cov, { userId: user, scope: scope(true), branchFilter: [] })).toBe(
      false,
    );
  });
});
