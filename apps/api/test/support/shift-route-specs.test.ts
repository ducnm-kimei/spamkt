// S5-16a: the pure checker of the S5 permission matrix (no DB, no server).
import { describe, expect, it } from 'vitest';
import {
  addDays,
  isShiftRoute,
  missingRows,
  planDays,
  SHIFT_ROUTE_TABLE,
  staleRows,
} from './shift-route-specs.js';

const BRANCH = '/branches/:branchId';

describe('SHIFT_ROUTE_TABLE', () => {
  it('is not empty and every key is METHOD /path', () => {
    const keys = Object.keys(SHIFT_ROUTE_TABLE);
    expect(keys.length).toBeGreaterThanOrEqual(22);
    for (const key of keys) expect(key).toMatch(/^(GET|POST|PUT) \/\S+$/);
  });

  it('lists every route of the task: templates, shifts, time-off, swaps, today, schedule, dashboard, report', () => {
    for (const key of [
      `GET ${BRANCH}/shift-templates`,
      `POST ${BRANCH}/shift-templates/suggested`,
      `PUT ${BRANCH}/shifts/:userId/:workDate`,
      `PUT ${BRANCH}/shifts/bulk`,
      `POST ${BRANCH}/shifts/copy-week`,
      `POST ${BRANCH}/time-off/:id/approve`,
      `POST ${BRANCH}/shift-swaps/:id/reject`,
      'GET /me/today',
      'GET /me/schedule',
      'GET /dashboard',
      'GET /reports/appointments',
    ])
      expect(SHIFT_ROUTE_TABLE, key).toHaveProperty([key]);
  });

  it('keeps every row consistent with its kind', () => {
    for (const [key, row] of Object.entries(SHIFT_ROUTE_TABLE)) {
      expect(isShiftRoute({ route: key }), key).toBe(true);
      if (row.kind === 'dashboard') expect(row.permission).toEqual([]);
      else expect(row.permission.length, key).toBeGreaterThan(0);
    }
  });
});

describe('isShiftRoute', () => {
  it('accepts S5 routes', () => {
    for (const route of [
      `GET ${BRANCH}/shifts`,
      `POST ${BRANCH}/time-off/:id/cancel`,
      `GET ${BRANCH}/shift-swaps/:id`,
      'GET /me/today',
      'GET /dashboard',
      'GET /reports/appointments',
    ])
      expect(isShiftRoute({ route }), route).toBe(true);
  });

  it('rejects routes of other sprints', () => {
    for (const route of [
      'GET /appointments',
      'GET /appointments/affected',
      'GET /reports/response-times',
      `GET ${BRANCH}/services`,
      'GET /customers',
      'GET /me/sessions',
    ])
      expect(isShiftRoute({ route }), route).toBe(false);
  });
});

describe('missingRows / staleRows', () => {
  it('reports a mounted S5 route that has no row', () => {
    expect(missingRows([{ route: `GET ${BRANCH}/shifts/brand-new` }])).toEqual([
      `GET ${BRANCH}/shifts/brand-new`,
    ]);
  });

  it('ignores routes outside S5 and routes that have a row', () => {
    expect(missingRows([{ route: 'GET /customers' }, { route: 'GET /dashboard' }])).toEqual([]);
  });

  it('reports a listed route that is not mounted', () => {
    expect(staleRows([], { 'GET /branches/:branchId/gone': {} })).toEqual([
      'GET /branches/:branchId/gone',
    ]);
    expect(staleRows([{ route: 'GET /dashboard' }], { 'GET /dashboard': {} })).toEqual([]);
  });
});

describe('planDays', () => {
  it('for every weekday of today: an ISO Monday, free days clear of it and of the week after', () => {
    for (let i = 0; i < 14; i++) {
      const today = addDays('2026-11-23', i);
      const { monday, firstFree } = planDays(today);
      expect(new Date(Date.parse(monday)).getUTCDay(), today).toBe(1);
      expect(Date.parse(monday)).toBeGreaterThanOrEqual(Date.parse(addDays(today, 10)));
      const free = Array.from({ length: 50 }, (_, k) => addDays(today, firstFree + k));
      expect(free).not.toContain(monday);
      expect(free).not.toContain(addDays(monday, 7));
    }
  });
});
