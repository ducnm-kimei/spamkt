// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  appointmentReportSchema,
  balanceReportBalanced,
  campaignTotalsReportSchema,
  customerBalanceReportSchema,
  customerDebtReportSchema,
  dashboardResponseSchema,
  responseTimeReportSchema,
  revenueReportSchema,
} from '@spamkt/shared';
import {
  OVERVIEW_FIXTURE_PATTERNS,
  overviewFixture,
  REPORT_FIXTURE_FROM,
  REPORT_FIXTURE_TO,
} from './ui-shots-overview-fixtures.mjs';

const paths = [
  '/api/dashboard',
  '/api/appointments',
  '/api/reports/appointments',
  '/api/reports/response-times',
  '/api/reports/campaigns',
  '/api/reports/revenue',
  '/api/reports/customer-balance',
  '/api/reports/returns-conversions',
  '/api/reports/customer-debt',
];

describe('overview fixtures', () => {
  it('lists exactly the nine patterns', () => {
    expect(OVERVIEW_FIXTURE_PATTERNS).toEqual([
      '**/api/dashboard',
      '**/api/reports/appointments**',
      '**/api/reports/response-times**',
      '**/api/reports/campaigns**',
      '**/api/reports/revenue**',
      '**/api/reports/customer-balance**',
      '**/api/reports/returns-conversions**',
      '**/api/reports/customer-debt**',
      '**/api/appointments**',
    ]);
  });

  it('serves a valid dashboard', () => {
    const res = overviewFixture('/api/dashboard', 'GET');
    expect(res.status).toBe(200);
    expect(dashboardResponseSchema.parse(res.body).cards.inventory).toEqual({
      lowStock: 3,
      expiring: 2,
    });
    expect(dashboardResponseSchema.parse(res.body).cards.campaignBookings).toEqual({
      bookings: 3,
      completed: 2,
    });
    expect(dashboardResponseSchema.parse(res.body).cards.revenueToday).toBe(12_500_000);
  });

  it('serves four overview appointments with three visible statuses and no phone', () => {
    const res = overviewFixture('/api/appointments?from=ignored&to=ignored', 'GET');
    expect(res.status).toBe(200);
    const body = res.body as {
      items: Array<Record<string, unknown>>;
      truncated: boolean;
    };
    expect(body.truncated).toBe(false);
    expect(body.items).toHaveLength(4);
    expect(body.items.map((item) => item.status)).toEqual([
      'confirmed',
      'in_progress',
      'checked_in',
      'pending',
    ]);
    expect(body.items.map((item) => item.startsAt)).toEqual([
      '2026-11-03T02:00:00.000Z',
      '2026-11-03T02:30:00.000Z',
      '2026-11-03T03:00:00.000Z',
      '2026-11-03T01:00:00.000Z',
    ]);
    for (const item of body.items) {
      expect(item.contactPhoneE164).toBeNull();
      expect(item.contactName).toBeNull();
      expect(item.customerNote).toBeNull();
      expect(item.internalNote).toBeNull();
    }
  });

  it('echoes the requested range of the appointments report', () => {
    const res = overviewFixture('/api/reports/appointments?from=2026-10-01&to=2026-10-07', 'GET');
    const body = res.body as { from: string; to: string };
    expect(appointmentReportSchema.safeParse(body).success).toBe(true);
    expect([body.from, body.to]).toEqual(['2026-10-01', '2026-10-07']);
  });

  it.each(['/api/reports/appointments', '/api/reports/appointments?from=abc&to=x'])(
    'falls back to the constants for %s',
    (path) => {
      const body = overviewFixture(path, 'GET').body as { from: string; to: string };
      expect([body.from, body.to]).toEqual(['2026-10-28', '2026-11-03']);
    },
  );

  it('keeps totals equal to the branch rows and covers a null no-show rate', () => {
    const body = overviewFixture('/api/reports/appointments', 'GET').body as {
      totals: { byStatus: Record<string, number> };
      byBranch: { byStatus: Record<string, number> }[];
      byPerformer: { noShowRate: number | null }[];
    };
    for (const [status, value] of Object.entries(body.totals.byStatus)) {
      expect(body.byBranch.reduce((sum, row) => sum + row.byStatus[status]!, 0)).toBe(value);
    }
    expect(body.byPerformer.some((row) => row.noShowRate === null)).toBe(true);
  });

  it('serves a valid response-time report with an other_device row', () => {
    const body = overviewFixture('/api/reports/response-times', 'GET').body as {
      byResponder: { origin: string; userId: string | null }[];
    };
    expect(responseTimeReportSchema.safeParse(body).success).toBe(true);
    expect(body.byResponder).toContainEqual(
      expect.objectContaining({ origin: 'other_device', userId: null }),
    );
  });

  it('serves a valid campaign totals report for the fixture range', () => {
    const res = overviewFixture('/api/reports/campaigns', 'GET');
    expect(res.status).toBe(200);
    expect(campaignTotalsReportSchema.parse(res.body)).toMatchObject({
      from: REPORT_FIXTURE_FROM,
      to: REPORT_FIXTURE_TO,
      sent: 300,
      unknown: 7,
      bookings: 3,
      bookingsCompleted: 2,
    });
  });

  it('serves valid revenue and debt reports', () => {
    const revenue = overviewFixture('/api/reports/revenue', 'GET');
    const debt = overviewFixture('/api/reports/customer-debt?limit=1', 'GET');
    expect(revenueReportSchema.parse(revenue.body).totalVnd).toBe(12_500_000);
    expect(customerDebtReportSchema.parse(debt.body)).toMatchObject({
      items: [],
      count: 3,
      totalDebtVnd: 4_200_000,
    });
  });

  it('serves a balanced grant balance report whose branches add up', () => {
    const res = overviewFixture('/api/reports/customer-balance', 'GET');
    expect(res.status).toBe(200);
    const report = customerBalanceReportSchema.parse(res.body);
    expect(balanceReportBalanced(report)).toBe(true);
    expect(report).toMatchObject({ openingVnd: 12_000_000, closingVnd: 18_000_000 });
    expect(report.byBranch).toHaveLength(2);
    for (const row of report.byBranch) expect(balanceReportBalanced(row)).toBe(true);
    const keys = [
      'openingVnd',
      'issuedVnd',
      'spentVnd',
      'expiredVnd',
      'voidedVnd',
      'closingVnd',
    ] as const;
    for (const key of keys) {
      expect(report.byBranch.reduce((sum, row) => sum + row[key], 0)).toBe(report[key]);
    }
  });

  it.each(paths.flatMap((p) => ['POST', 'PUT', 'DELETE'].map((m) => [p, m] as const)))(
    'refuses %s %s',
    (path, method) => {
      expect(overviewFixture(path, method)).toEqual({
        status: 409,
        body: { code: 'UI_SHOTS_READ_ONLY' },
      });
    },
  );

  it.each(['/api/reports/other', '/api/dashboard/x'])('404 on %s', (path) => {
    expect(overviewFixture(path, 'GET')).toEqual({
      status: 404,
      body: { code: 'UI_SHOTS_NOT_FOUND' },
    });
  });

  it('is deterministic', () => {
    for (const path of paths) {
      expect(overviewFixture(path, 'GET')).toEqual(overviewFixture(path, 'GET'));
    }
  });
});
