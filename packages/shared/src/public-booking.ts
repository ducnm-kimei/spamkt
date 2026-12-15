import { z } from 'zod';
import { START_MODES } from './booking-availability.ts';

export const PUBLIC_BOOKING_ERROR_CODES = {
  BOOKING_LINK_INVALID: 'BOOKING_LINK_INVALID',
  BOOKING_DISABLED: 'BOOKING_DISABLED',
  SLOT_TAKEN: 'SLOT_TAKEN',
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  BOOKING_ALREADY_OPEN: 'BOOKING_ALREADY_OPEN',
  CONSENT_TEXT_CHANGED: 'CONSENT_TEXT_CHANGED',
  INVALID_PHONE: 'INVALID_PHONE',
  START_NOT_ON_STEP: 'START_NOT_ON_STEP',
} as const;
export const publicBookingTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const publicSlotsQuerySchema = z.strictObject({
  service: z.uuid(),
  date: z.iso.date(),
  performer: z.uuid().optional(),
});
const tenant = z.strictObject({ name: z.string(), logoUrl: z.url().optional() });
const branch = z.strictObject({
  name: z.string(),
  phone: z.string().optional(),
  openingHoursToday: z.array(z.strictObject({ opensAt: z.string(), closesAt: z.string() })),
});
export const publicBookingViewSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('booking'),
    tenant,
    branch,
    customer: z.strictObject({ displayName: z.string(), phoneMasked: z.string().optional() }),
    services: z.array(
      z.strictObject({
        id: z.uuid(),
        name: z.string(),
        durationMinutes: z.int().positive(),
        requiresDoctor: z.boolean(),
        referencePriceVnd: z.int().nonnegative().optional(),
      }),
    ),
    performers: z.array(z.strictObject({ id: z.uuid(), displayName: z.string() })),
    consent: z.strictObject({ version: z.string().nullable(), text: z.string() }),
    booking: z.strictObject({ minDate: z.iso.date(), maxDate: z.iso.date() }),
    link: z.strictObject({ expiresAt: z.iso.datetime() }),
  }),
  z.strictObject({
    kind: z.literal('proposal'),
    tenant,
    branch,
    service: z.strictObject({ name: z.string(), durationMinutes: z.int().positive() }),
    originalStartsAt: z.iso.datetime(),
    proposedStartsAt: z.iso.datetime(),
    confirmBefore: z.iso.datetime(),
  }),
]);
export const publicSlotsResponseSchema = z.strictObject({
  slots: z.array(z.strictObject({ startsAt: z.iso.datetime(), endsAt: z.iso.datetime() })),
  startMode: z.enum(START_MODES),
  exactStartAllowed: z.boolean(),
  slotStepMinutes: z.int().positive(),
});
export type PublicBookingView = z.infer<typeof publicBookingViewSchema>;
export type PublicSlotsResponse = z.infer<typeof publicSlotsResponseSchema>;

export const publicHoldBodySchema = z.strictObject({
  serviceId: z.uuid(),
  startsAt: z.iso.datetime(),
  performerUserId: z.uuid().optional(),
});
export const publicHoldResponseSchema = z.strictObject({
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export const publicBookingRequestBodySchema = z.strictObject({
  serviceId: z.uuid(),
  consent: z.literal(true),
  consentTextVersion: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/),
  contactName: z.string().min(1).max(200).optional(),
  contactPhone: z.string().optional(),
  note: z.string().max(500).optional(),
});
export const publicBookingRequestResponseSchema = z.strictObject({
  status: z.literal('pending'),
  startsAt: z.iso.datetime(),
  serviceName: z.string(),
});
