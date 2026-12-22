// S4-16b; permissions.md §2, §7.2, §8 and Q-40. This table is independent of route metadata
// and of permission-specs.ts (the generic matrix remains a separate gate).
import type { Permission } from '@spamkt/shared';
import { v7 as uuid } from 'uuid';
import type { AppointmentTransition } from './appointment-access.js';

export interface AppointmentBodyContext {
  readonly customerId: string;
  readonly branchId: string;
  readonly serviceId: string;
  readonly startsAt: string;
  readonly version: number;
}

export interface AppointmentRouteRow {
  readonly permission: Permission[];
  readonly kind:
    'appointment' | 'transition' | 'settings' | 'customer' | 'conversation' | 'public' | 'none';
  // The model's union, deliberately not imported from the production transition policy.
  readonly transition?: AppointmentTransition;
  readonly body?: (c: AppointmentBodyContext) => unknown;
}

const version = (c: AppointmentBodyContext) => ({ version: c.version });
const reason = (c: AppointmentBodyContext) => ({ ...version(c), reasonCode: 'other' });

export const APPOINTMENT_ROUTE_TABLE: Record<string, AppointmentRouteRow> = {
  'GET /appointments': { permission: ['appointment.view'], kind: 'appointment' },
  'GET /appointments/pending-count': {
    permission: ['appointment.view', 'appointment.approve'],
    kind: 'appointment',
  },
  'GET /appointments/affected': {
    permission: ['appointment.view', 'appointment.approve'],
    kind: 'none',
  },
  'GET /appointments/availability': {
    permission: ['appointment.create', 'appointment.approve'],
    kind: 'none',
  },
  'GET /appointments/:id': { permission: ['appointment.view'], kind: 'appointment' },
  'POST /appointments/:id/ack': { permission: ['appointment.view'], kind: 'appointment' },
  'POST /appointments': {
    permission: ['appointment.create', 'customer.view'],
    kind: 'appointment',
    body: ({ customerId, branchId, serviceId, startsAt }) => ({
      customerId,
      branchId,
      serviceId,
      startsAt,
    }),
  },
  'PATCH /appointments/:id': {
    permission: ['appointment.approve'],
    kind: 'appointment',
    body: (c) => ({ ...version(c), internalNote: 'matrix' }),
  },
  'POST /appointments/:id/confirm': {
    permission: ['appointment.approve'],
    kind: 'transition',
    transition: 'confirm',
    body: version,
  },
  'POST /appointments/:id/propose': {
    permission: ['appointment.approve'],
    kind: 'transition',
    transition: 'propose',
    body: (c) => ({
      ...version(c),
      startsAt: new Date(Date.parse(c.startsAt) + 3600000).toISOString(),
    }),
  },
  'POST /appointments/:id/reject': {
    permission: ['appointment.approve'],
    kind: 'transition',
    transition: 'reject',
    body: reason,
  },
  'POST /appointments/:id/check-in': {
    permission: ['appointment.approve', 'appointment.create', 'appointment.view'],
    kind: 'transition',
    transition: 'check-in',
    body: version,
  },
  'POST /appointments/:id/no-show': {
    permission: ['appointment.approve', 'appointment.create'],
    kind: 'transition',
    transition: 'no-show',
    body: version,
  },
  'POST /appointments/:id/cancel': {
    permission: ['appointment.approve', 'appointment.create'],
    kind: 'transition',
    transition: 'cancel',
    body: reason,
  },
  'POST /appointments/:id/start': {
    permission: ['appointment.approve', 'appointment.view'],
    kind: 'transition',
    transition: 'start',
    body: version,
  },
  'POST /appointments/:id/complete': {
    permission: ['appointment.approve', 'appointment.view'],
    kind: 'transition',
    transition: 'complete',
    body: version,
  },
  'GET /customers/:id/appointments': {
    permission: ['customer.view', 'appointment.view'],
    kind: 'customer',
  },
  'POST /conversations/:id/booking-link': {
    permission: ['appointment.create', 'chat.send', 'customer.view'],
    kind: 'conversation',
    body: () => ({ externalMessageId: uuid() }),
  },
  // S15-05c (ADR 0003 M10): real scopes and choices are in booking-link-http.test.ts.
  'GET /conversations/:id/booking-link/branches': {
    permission: ['appointment.create', 'chat.send', 'customer.view'],
    kind: 'conversation',
  },
  'GET /tenant/booking': { permission: ['booking.settings'], kind: 'settings' },
  'PATCH /tenant/booking': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: () => ({ publicEnabled: true, consentTextVersion: 'v1' }),
  },
  'GET /services': {
    permission: ['booking.settings', 'appointment.view', 'appointment.create'],
    kind: 'settings',
  },
  'POST /services': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: () => ({ name: `Matrix ${uuid()}`, durationMinutes: 30 }),
  },
  'PATCH /services/:id': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: (c) => ({ ...version(c), sortOrder: 1 }),
  },
  // S28-02b: image upload, associate and remove are `booking.settings` writes at scope `all`.
  'POST /services/image-uploads': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: () => ({ contentType: 'image/png' }),
  },
  'POST /services/:id/image': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: (c) => ({ uploadKey: 'x', ...version(c) }),
  },
  'POST /services/:id/image/remove': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: version,
  },
  'GET /branches/:branchId/services': {
    permission: ['booking.settings', 'appointment.view', 'appointment.create'],
    kind: 'settings',
  },
  'PUT /branches/:branchId/services/:serviceId': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: () => ({ enabled: true }),
  },
  'GET /branches/:branchId/resources': { permission: ['booking.settings'], kind: 'settings' },
  'POST /branches/:branchId/resources': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: () => ({ name: `Matrix ${uuid()}`, kind: 'room' }),
  },
  'POST /branches/:branchId/resources/bulk': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: () => ({ counts: { room: 1 } }),
  },
  'PATCH /branches/:branchId/resources/:resourceId': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: (c) => ({ ...version(c), capacity: 2 }),
  },
  'GET /branches/:branchId/booking-settings': {
    permission: ['booking.settings'],
    kind: 'settings',
  },
  'GET /branches/:branchId/booking-settings/shift-coverage': {
    permission: ['booking.settings'],
    kind: 'settings',
  },
  'GET /branches/:branchId/booking-settings/checklist': {
    permission: ['booking.settings'],
    kind: 'settings',
  },
  'PUT /branches/:branchId/booking-settings': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: (c) => ({
      ...version(c),
      minLeadMinutes: 0,
      maxAdvanceDays: 90,
      slotStepMinutes: 15,
      openingHours: [],
      closures: [],
    }),
  },
  'GET /branches/:branchId/staff-skills': { permission: ['booking.settings'], kind: 'settings' },
  'PUT /branches/:branchId/staff-skills/:userId': {
    permission: ['booking.settings'],
    kind: 'settings',
    body: () => ({ isDoctor: false, status: 'active', serviceIds: [] }),
  },
  // Anonymous unusable tokens have one uniform 404. Usable token flows live in public-booking-*-http.
  'GET /public/booking/:token': { permission: [], kind: 'public' },
  'GET /public/booking/:token/slots': { permission: [], kind: 'public' },
  'POST /public/booking/:token/hold': { permission: [], kind: 'public' },
  'POST /public/booking/:token/requests': { permission: [], kind: 'public' },
  'POST /public/booking/:token/proposal/confirm': { permission: [], kind: 'public' },
};

export const isAppointmentRoute = ({ route }: { readonly route: string }): boolean =>
  /^(?:\S+) \/(?:appointments(?:\/|$)|services(?:\/|$)|public\/booking(?:\/|$)|tenant\/booking(?:\/|$)|customers\/[^/]+\/appointments(?:\/|$)|conversations\/[^/]+\/booking-link(?:\/|$)|branches\/[^/]+\/(?:services|resources|staff-skills|booking-settings)(?:\/|$))/.test(
    route,
  );

export function missingRows(
  rows: readonly { readonly route: string; readonly access?: string }[],
  table: Readonly<Record<string, unknown>> = APPOINTMENT_ROUTE_TABLE,
): string[] {
  return rows
    .filter(isAppointmentRoute)
    .map((r) => r.route)
    .filter((r) => !(r in table))
    .sort();
}

export function staleRows(
  rows: readonly { readonly route: string }[],
  table: Readonly<Record<string, unknown>> = APPOINTMENT_ROUTE_TABLE,
): string[] {
  const mounted = new Set(rows.map((r) => r.route));
  return Object.keys(table)
    .filter((r) => !mounted.has(r))
    .sort();
}
