// S5-11b: dashboard cards. One card per permission; a card without its permission is absent
// from the response (never 0). Only counts and money totals: no names, phones, texts or health data.
import { z } from 'zod';
import type { Permission } from './permissions.ts';

export const DASHBOARD_CARDS = {
  unansweredChats: 'chat.view',
  appointmentsToday: 'appointment.view',
  appointmentsPending: 'appointment.approve',
  timeOffPending: 'shift.manage',
  newCustomers7d: 'customer.view',
  zaloAlerts: 'channel.view',
  affectedAppointments: 'appointment.approve',
  unacknowledged: 'appointment.view',
  // S6-11c: any-of; the card exists for whoever holds at least one of them.
  autoPausedCampaigns: ['campaign.create', 'campaign.approve'],
  campaignBookings: ['campaign.create', 'campaign.approve'],
  inventory: ['inventory.view', 'inventory.manage'],
  revenueToday: 'customer.payment',
} as const satisfies Record<string, Permission | readonly Permission[]>;

export type DashboardCardKey = keyof typeof DASHBOARD_CARDS;

/** The permissions of a card as a list (any-of). */
export const dashboardCardAnyOf = (key: DashboardCardKey): readonly Permission[] => {
  const value: Permission | readonly Permission[] = DASHBOARD_CARDS[key];
  return typeof value === 'string' ? [value] : value;
};

const count = z.number().int().min(0);

export const dashboardResponseSchema = z.strictObject({
  date: z.iso.date(),
  cards: z.strictObject({
    unansweredChats: z
      .strictObject({
        awaiting: count,
        overdueSla: count,
        slaMinutes: z.number().int().min(1).nullable(),
      })
      .optional(),
    appointmentsToday: count.optional(),
    appointmentsPending: count.optional(),
    timeOffPending: count.optional(),
    newCustomers7d: count.optional(),
    zaloAlerts: count.optional(),
    affectedAppointments: z.strictObject({ count, capped: z.boolean() }).optional(),
    unacknowledged: count.optional(),
    autoPausedCampaigns: count.optional(),
    campaignBookings: z.strictObject({ bookings: count, completed: count }).optional(),
    inventory: z.strictObject({ lowStock: count, expiring: count }).optional(),
    // VND collected today, reversals subtracted: may be negative.
    revenueToday: z.int().optional(),
  }),
});

export type DashboardResponse = z.infer<typeof dashboardResponseSchema>;
