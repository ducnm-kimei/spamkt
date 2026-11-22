// S5-11b: dashboard contract; a card is present only with its permission.
import { describe, expect, it } from 'vitest';
import { DASHBOARD_CARDS, dashboardResponseSchema } from './dashboard.ts';
import { PERMISSIONS } from './permissions.ts';

describe('dashboard contract', () => {
  it('maps every card to a permission of the catalogue', () => {
    expect(Object.keys(DASHBOARD_CARDS)).toHaveLength(8);
    for (const permission of Object.values(DASHBOARD_CARDS)) {
      expect(PERMISSIONS).toContain(permission);
    }
  });
  it('accepts absent cards', () => {
    expect(dashboardResponseSchema.parse({ date: '2026-11-22', cards: {} }).cards).toEqual({});
  });
  it('accepts a full set', () => {
    const cards = {
      unansweredChats: { awaiting: 2, overdueSla: 1, slaMinutes: null },
      appointmentsToday: 3,
      appointmentsPending: 0,
      timeOffPending: 1,
      newCustomers7d: 4,
      zaloAlerts: 0,
      affectedAppointments: { count: 2, capped: false },
      unacknowledged: 1,
    };
    expect(dashboardResponseSchema.parse({ date: '2026-11-22', cards }).cards).toEqual(cards);
  });
  it.each([
    { date: '2026-11-22', cards: { other: 1 } },
    { date: '2026-11-22', cards: { appointmentsToday: -1 } },
    { date: '2026-11-22', cards: {}, extra: 1 },
    { date: '22/11/2026', cards: {} },
  ])('rejects %j', (value) => {
    expect(dashboardResponseSchema.safeParse(value).success).toBe(false);
  });
});
