import { z } from 'zod';
import { BOOKING_RESOURCE_KIND_CODES } from './booking-config.ts';
import type { NoSlotReason } from './booking-availability.ts';

export const BOOKING_SETUP_GAP_CODES = [
  'no_opening_hours',
  'no_service',
  'no_resource',
  'no_doctor',
  'no_performer',
  'no_shift',
] as const satisfies readonly (NoSlotReason | 'no_service')[];

type ResourceKind = (typeof BOOKING_RESOURCE_KIND_CODES)[number];
type ServiceSummary = { id: string; name: string };

export interface BookingSetupInput {
  hasOpeningHours: boolean;
  useShifts: boolean;
  services: {
    id: string;
    name: string;
    requiresDoctor: boolean;
    resourceKind: ResourceKind | null;
  }[];
  resourceKinds: string[];
  performers: { isDoctor: boolean; serviceIds: string[]; hasShift: boolean }[];
}

export type BookingSetupGap = {
  code: (typeof BOOKING_SETUP_GAP_CODES)[number];
  resourceKind: ResourceKind | null;
  services: ServiceSummary[];
};

export function findBookingSetupGaps(input: BookingSetupInput): BookingSetupGap[] {
  const gaps: BookingSetupGap[] = [];
  if (!input.hasOpeningHours)
    gaps.push({ code: 'no_opening_hours', resourceKind: null, services: [] });
  if (input.services.length === 0) {
    gaps.push({ code: 'no_service', resourceKind: null, services: [] });
    return gaps;
  }

  const missingResources = new Map<ResourceKind, ServiceSummary[]>();
  const missingDoctors: ServiceSummary[] = [];
  const missingPerformers: ServiceSummary[] = [];
  const missingShifts: ServiceSummary[] = [];

  for (const service of input.services) {
    const summary = { id: service.id, name: service.name };
    if (service.resourceKind !== null && !input.resourceKinds.includes(service.resourceKind)) {
      const grouped = missingResources.get(service.resourceKind) ?? [];
      grouped.push(summary);
      missingResources.set(service.resourceKind, grouped);
    }

    const eligible = input.performers.filter(
      (performer) =>
        performer.serviceIds.includes(service.id) &&
        (!service.requiresDoctor || performer.isDoctor),
    );
    if (eligible.length === 0) {
      (service.requiresDoctor ? missingDoctors : missingPerformers).push(summary);
    } else if (input.useShifts && !eligible.some((performer) => performer.hasShift)) {
      missingShifts.push(summary);
    }
  }

  for (const resourceKind of BOOKING_RESOURCE_KIND_CODES) {
    const services = missingResources.get(resourceKind);
    if (services?.length) gaps.push({ code: 'no_resource', resourceKind, services });
  }
  if (missingDoctors.length)
    gaps.push({ code: 'no_doctor', resourceKind: null, services: missingDoctors });
  if (missingPerformers.length)
    gaps.push({ code: 'no_performer', resourceKind: null, services: missingPerformers });
  if (missingShifts.length)
    gaps.push({ code: 'no_shift', resourceKind: null, services: missingShifts });
  return gaps;
}

export const bookingSetupChecklistSchema = z.strictObject({
  branchId: z.uuid(),
  items: z.array(
    z.strictObject({
      code: z.enum(BOOKING_SETUP_GAP_CODES),
      resourceKind: z.enum(BOOKING_RESOURCE_KIND_CODES).nullable(),
      services: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
    }),
  ),
});

export type BookingSetupChecklist = z.infer<typeof bookingSetupChecklistSchema>;
