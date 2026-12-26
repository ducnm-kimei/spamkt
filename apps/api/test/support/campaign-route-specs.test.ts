import { describe, expect, it } from 'vitest';
import {
  CAMPAIGN_ROUTE_TABLE,
  isCampaignRoute,
  missingRows,
  staleRows,
} from './campaign-route-specs.js';

describe('S6 handwritten route table', () => {
  it('has exactly 25 campaign, segment and settings routes', () => {
    expect(Object.keys(CAMPAIGN_ROUTE_TABLE)).toHaveLength(25);
    for (const [route, row] of Object.entries(CAMPAIGN_ROUTE_TABLE)) {
      expect(isCampaignRoute({ route }), route).toBe(true);
      expect(row.needs, route).toBe('any');
      expect(row.permission.length, route).toBeGreaterThan(0);
    }
  });

  it('reports a newly mounted campaign route that has no handwritten row', () => {
    expect(missingRows([{ route: 'GET /campaigns/:id/x' }])).toEqual(['GET /campaigns/:id/x']);
  });

  it('reports every row as stale when no routes are mounted', () => {
    expect(staleRows([])).toEqual(Object.keys(CAMPAIGN_ROUTE_TABLE).sort());
    expect(staleRows([])).toHaveLength(25);
  });

  it('has no missing or stale rows when its routes are mounted', () => {
    const rows = Object.keys(CAMPAIGN_ROUTE_TABLE).map((route) => ({ route }));
    expect(missingRows(rows)).toEqual([]);
    expect(staleRows(rows)).toEqual([]);
  });

  it.each(['GET /customers/:id', 'POST /customers/:id/opt-out', 'GET /campaigns-other'])(
    'does not classify %s as a campaign route',
    (route) => {
      expect(isCampaignRoute({ route })).toBe(false);
      expect(missingRows([{ route }])).toEqual([]);
    },
  );
});
