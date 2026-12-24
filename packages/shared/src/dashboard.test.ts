// S5-11b: dashboard contract; a card is present only with its permission.
import { describe, expect, it } from 'vitest';
import {
  DASHBOARD_CARDS,
  type DashboardCardKey,
  dashboardCardAnyOf,
  dashboardResponseSchema,
} from './dashboard.ts';
import { PERMISSIONS } from './permissions.ts';

describe('dashboard contract', () => {
  it('maps every card to a permission of the catalogue', () => {
    expect(Object.keys(DASHBOARD_CARDS)).toHaveLength(12);
    for (const key of Object.keys(DASHBOARD_CARDS) as DashboardCardKey[]) {
      for (const permission of dashboardCardAnyOf(key)) expect(PERMISSIONS).toContain(permission);
    }
  });
  it('maps a card to one permission or any-of a list', () => {
    expect(dashboardCardAnyOf('zaloAlerts')).toEqual(['channel.view']);
    expect(dashboardCardAnyOf('autoPausedCampaigns')).toEqual([
      'campaign.create',
      'campaign.approve',
    ]);
    expect(dashboardCardAnyOf('campaignBookings')).toEqual(['campaign.create', 'campaign.approve']);
    expect(dashboardCardAnyOf('inventory')).toEqual(['inventory.view', 'inventory.manage']);
    expect(dashboardCardAnyOf('revenueToday')).toEqual(['customer.payment']);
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
      autoPausedCampaigns: 2,
      campaignBookings: { bookings: 2, completed: 1 },
      inventory: { lowStock: 2, expiring: 1 },
      revenueToday: -5000,
    };
    expect(dashboardResponseSchema.parse({ date: '2026-11-22', cards }).cards).toEqual(cards);
  });
  it('accepts a zero revenue', () => {
    const cards = { revenueToday: 0 };
    expect(dashboardResponseSchema.parse({ date: '2026-11-22', cards }).cards).toEqual(cards);
  });
  it.each([
    { date: '2026-11-22', cards: { revenueToday: 1.5 } },
    { date: '2026-11-22', cards: { revenueToday: '1' } },
    { date: '2026-11-22', cards: { autoPausedCampaigns: -1 } },
    { date: '2026-11-22', cards: { autoPausedCampaigns: 1.5 } },
    ...[
      { lowStock: -1, expiring: 0 },
      { lowStock: 1, expiring: 0.5 },
      { lowStock: 0 },
      { lowStock: 0, expiring: 0, extra: 1 },
    ].map((inventory) => ({ date: '2026-11-22', cards: { inventory } })),
    ...[
      { bookings: -1, completed: 0 },
      { bookings: 1.5, completed: 0 },
      { bookings: 1, completed: -1 },
      { bookings: 1, completed: 1.5 },
      { bookings: 1 },
      { bookings: 1, completed: 0, extra: 1 },
    ].map((campaignBookings) => ({ date: '2026-11-22', cards: { campaignBookings } })),
    { date: '2026-11-22', cards: { other: 1 } },
    { date: '2026-11-22', cards: { appointmentsToday: -1 } },
    { date: '2026-11-22', cards: {}, extra: 1 },
    { date: '22/11/2026', cards: {} },
  ])('rejects %j', (value) => {
    expect(dashboardResponseSchema.safeParse(value).success).toBe(false);
  });
});
