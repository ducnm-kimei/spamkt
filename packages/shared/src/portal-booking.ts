// S12-01a: customer portal booking contract (hold, request, list, accept proposal). Pure zod,
// shared by the API (phase b) and the customer web (phase c). Customer-facing: no performer,
// internal note or contact fields.
import { z } from 'zod';
import { APPOINTMENT_STATUSES } from './appointment-status.ts';

export const PORTAL_BOOKING_ERROR_CODES = {
  SLOT_TAKEN: 'SLOT_TAKEN',
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  TOO_MANY_PENDING: 'TOO_MANY_PENDING',
  PROPOSAL_EXPIRED: 'PROPOSAL_EXPIRED',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  NOT_FOUND: 'NOT_FOUND',
  START_NOT_ON_STEP: 'START_NOT_ON_STEP',
} as const;

/** Most appointments a customer may have waiting for staff (pending) at once. */
export const PORTAL_BOOKING_MAX_PENDING = 3;
export const PORTAL_BOOKING_NOTE_MAX = 500;

export const PORTAL_APPOINTMENT_TABS = ['upcoming', 'history'] as const;
export type PortalAppointmentTab = (typeof PORTAL_APPOINTMENT_TABS)[number];

export const PORTAL_APPOINTMENT_TAB_STATUSES = {
  upcoming: ['pending', 'proposed', 'confirmed', 'checked_in', 'in_progress'],
  history: ['completed', 'cancelled', 'rejected', 'no_show'],
} as const satisfies Record<PortalAppointmentTab, readonly (typeof APPOINTMENT_STATUSES)[number][]>;

export const portalHoldBodySchema = z.strictObject({
  branchId: z.uuid(),
  serviceId: z.uuid(),
  startsAt: z.iso.datetime(),
});
export type PortalHoldBody = z.infer<typeof portalHoldBodySchema>;

export const portalHoldResponseSchema = z.strictObject({
  holdId: z.uuid(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type PortalHoldResponse = z.infer<typeof portalHoldResponseSchema>;

export const portalBookingRequestBodySchema = z.strictObject({
  holdId: z.uuid(),
  serviceId: z.uuid(),
  note: z.string().max(PORTAL_BOOKING_NOTE_MAX).optional(),
});
export type PortalBookingRequestBody = z.infer<typeof portalBookingRequestBodySchema>;

export const portalAppointmentSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(APPOINTMENT_STATUSES),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  serviceName: z.string(),
  branchName: z.string(),
  version: z.int().min(1),
  proposal: z
    .strictObject({
      startsAt: z.iso.datetime(),
      endsAt: z.iso.datetime(),
      expiresAt: z.iso.datetime(),
    })
    .nullable(),
  /** S28-06: the system closed it because its day passed. */
  closedReason: z.enum(['past_due']).nullable(),
});
export type PortalAppointment = z.infer<typeof portalAppointmentSchema>;

export const portalAppointmentListQuerySchema = z.strictObject({
  tab: z.enum(PORTAL_APPOINTMENT_TABS).default('upcoming'),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type PortalAppointmentListQuery = z.infer<typeof portalAppointmentListQuerySchema>;

export const portalAppointmentListSchema = z.strictObject({
  items: z.array(portalAppointmentSchema),
  nextCursor: z.string().nullable(),
});
export type PortalAppointmentList = z.infer<typeof portalAppointmentListSchema>;

export const portalAcceptProposalBodySchema = z.strictObject({
  version: z.int().min(1),
});
export type PortalAcceptProposalBody = z.infer<typeof portalAcceptProposalBodySchema>;

export const portalAcceptProposalResponseSchema = z.strictObject({
  status: z.literal('confirmed'),
  startsAt: z.iso.datetime(),
  version: z.int().min(1),
});
export type PortalAcceptProposalResponse = z.infer<typeof portalAcceptProposalResponseSchema>;
