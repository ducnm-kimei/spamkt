import { z } from 'zod';

export const PUBLIC_BOOKING_ERROR_CODES = {
  BOOKING_LINK_INVALID: 'BOOKING_LINK_INVALID',
  BOOKING_DISABLED: 'BOOKING_DISABLED',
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
});
export type PublicBookingView = z.infer<typeof publicBookingViewSchema>;
export type PublicSlotsResponse = z.infer<typeof publicSlotsResponseSchema>;
