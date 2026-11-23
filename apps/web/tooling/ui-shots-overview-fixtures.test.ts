// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  appointmentReportSchema,
  dashboardResponseSchema,
  responseTimeReportSchema,
} from '@spamkt/shared';
import { OVERVIEW_FIXTURE_PATTERNS, overviewFixture } from './ui-shots-overview-fixtures.mjs';

const paths = ['/api/dashboard', '/api/reports/appointments', '/api/reports/response-times'];

describe('overview fixtures', () => {
  it('lists exactly the three patterns', () => {
    expect(OVERVIEW_FIXTURE_PATTERNS).toEqual([
      '**/api/dashboard',
      '**/api/reports/appointments**',
      '**/api/reports/response-times**',
    ]);
  });

  it('serves a valid dashboard', () => {
    const res = overviewFixture('/api/dashboard', 'GET');
    expect(res.status).toBe(200);
    expect(dashboardResponseSchema.safeParse(res.body).success).toBe(true);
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
