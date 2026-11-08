// S3-00e2: platform figures on the tenant list, from subscription counters and the channel health
// overview only (no staff, customer or message data).
import { describe, expect, it } from 'vitest';
import type { components } from '../lib/api/schema';
import { tenantFigures, zaloFigures } from '../lib/platform/stats';

type Summary = components['schemas']['PlatformTenantSummaryDto'];
type Overview = components['schemas']['PlatformChannelHealthOverviewDto'];

const summary = (status: Summary['status'], usedBranches: number | null, n: number): Summary => ({
  id: `0190b2c0-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`,
  slug: `spa${n}`,
  name: `Spa ${n}`,
  status,
  defaultHostname: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  subscription:
    usedBranches === null
      ? null
      : {
          planId: '0190b2c0-0000-7000-8000-000000000090',
          planCode: 'chuoi-5',
          branchQuota: 5,
          userQuota: 30,
          usedBranches,
          usedUsers: 4,
        },
});

const overview = (connected: number, unconfirmed: number, total: number): Overview => ({
  total,
  unconfirmed,
  drops24h: 0,
  byState: {
    connected,
    connecting: 0,
    qr_required: 0,
    disconnected: 0,
    taken_over: 0,
    blocked: 0,
  },
});

describe('tenantFigures', () => {
  it('counts active, suspended and total, and sums used branches of rows with a subscription', () => {
    const items = [
      summary('active', 3, 1),
      summary('active', null, 2),
      summary('suspended', 6, 3),
      summary('active', 0, 4),
    ];
    expect(tenantFigures(items, true)).toEqual({
      total: 4,
      active: 3,
      suspended: 1,
      branches: 9,
      complete: true,
    });
    expect(tenantFigures(items, false).complete).toBe(false);
  });

  it('is all zero for an empty list', () => {
    expect(tenantFigures([], true)).toEqual({
      total: 0,
      active: 0,
      suspended: 0,
      branches: 0,
      complete: true,
    });
  });
});

describe('zaloFigures', () => {
  it('is null without an overview', () => {
    expect(zaloFigures(undefined)).toBeNull();
  });

  it('counts connected accounts that are not unconfirmed as stable', () => {
    expect(zaloFigures(overview(10, 3, 12))).toEqual({ stable: 7, total: 12 });
  });

  it('never goes below zero', () => {
    expect(zaloFigures(overview(1, 2, 4))?.stable).toBe(0);
  });
});
