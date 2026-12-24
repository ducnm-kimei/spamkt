// S31-06: domain events of customer packages, written to the outbox. Payloads carry ids, a number
// and a date only.
import { z } from 'zod';

export const PACKAGE_EXPIRING_EVENT = 'package.expiring';
export const PACKAGE_EXPIRING_VERSION = 1;

export const packageExpiringEventSchema = z.strictObject({
  packageId: z.uuid(),
  customerId: z.uuid(),
  daysBefore: z.union([z.literal(7), z.literal(1)]),
  expiresOn: z.iso.date(),
});
export type PackageExpiringEvent = z.infer<typeof packageExpiringEventSchema>;
