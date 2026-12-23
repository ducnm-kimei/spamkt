// US-CMP-17, -19, -21; Q-58, Q-60. Pure campaign enrollment rules; no DB, jobs or clock.
import { DAY_MS } from './campaign-rules.ts';
import type { CampaignStatus } from './campaign-status.ts';
import { daysUntilExpiry, type PackageExpiringMark } from './customer-package.ts';

export type EnrollmentTriggerType =
  | 'appointment_completed'
  | 'birthday'
  | 'new_customer'
  | 'segment_entry'
  | 'reactivation'
  | 'package_expiring';

/** erd.md campaign_enrollments.stop_reason without `baseline` (excluded rows only). */
export const ENROLLMENT_STOP_REASONS = [
  'opted_out',
  'replied',
  'booked',
  'left_segment',
  'merged',
  'appointment_reverted',
  'rebooked',
  'campaign_ended',
  'campaign_cancelled',
  'steps_changed',
  'package_changed',
] as const;
export type EnrollmentStopReason = (typeof ENROLLMENT_STOP_REASONS)[number];

type EnrollmentSource =
  | { trigger: 'birthday'; year: number }
  | { trigger: 'package_expiring'; packageId: string; daysBefore: PackageExpiringMark }
  | { trigger: Exclude<EnrollmentTriggerType, 'birthday' | 'package_expiring'> };

export function enrollmentSourceKey(source: EnrollmentSource): string {
  if (source.trigger === 'package_expiring') {
    return `package:${source.packageId.toLowerCase()}:${source.daysBefore}`;
  }
  if (source.trigger !== 'birthday') return 'customer';
  if (!Number.isInteger(source.year) || source.year < 1000 || source.year > 9999) {
    throw new RangeError('birthday year must be an integer from 1000 through 9999');
  }
  return `birthday:${source.year}`;
}

const PACKAGE_SOURCE_KEY =
  /^package:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(7|1)$/;

export function parsePackageSourceKey(
  key: string,
): { packageId: string; daysBefore: PackageExpiringMark } | null {
  const match = PACKAGE_SOURCE_KEY.exec(key);
  return match ? { packageId: match[1]!, daysBefore: match[2] === '7' ? 7 : 1 } : null;
}

/** A package reminder is still worth sending: the campaign still reminds at the mark that created
 * it, and the package is active, not past its last day and inside that mark. */
export function packageStillDue(input: {
  status: string;
  expiresOn: string | null;
  vnToday: string;
  daysBefore: PackageExpiringMark;
  /** `daysBefore` of the campaign's trigger now; null when it is not `package_expiring`. */
  currentMark: number | null;
}): boolean {
  if (input.currentMark !== input.daysBefore) return false;
  if (input.status !== 'active' || input.expiresOn === null) return false;
  const days = daysUntilExpiry(input.expiresOn, input.vnToday);
  return days >= 0 && days <= input.daysBefore;
}

export function wasRunningAt(
  history: readonly { toStatus: CampaignStatus; at: number }[],
  eventAt: number,
): boolean {
  const eligible = history.filter((row) => row.at < eventAt);
  if (eligible.length === 0) return false;

  let latestAt = eligible[0]!.at;
  for (const row of eligible.slice(1)) {
    if (row.at > latestAt) latestAt = row.at;
  }
  return eligible.filter((row) => row.at === latestAt).every((row) => row.toStatus === 'running');
}

export function appointmentSourceMatches(
  appointment: {
    status: string;
    branchId: string;
    serviceId: string;
    completedAt: number | null;
  },
  campaign: { branchId: string; serviceIds: readonly string[] | null },
): boolean {
  return (
    appointment.status === 'completed' &&
    appointment.completedAt !== null &&
    appointment.branchId === campaign.branchId &&
    (campaign.serviceIds === null || campaign.serviceIds.includes(appointment.serviceId))
  );
}

export type EnrollmentPlan =
  | { enroll: true; customerId: string; sourceKey: string; dueAt: number }
  | {
      enroll: false;
      reason:
        'not_running' | 'campaign_ended' | 'ends_before_due' | 'too_late' | 'already_enrolled';
    };

export function planEnrollment(input: {
  now: number;
  dueAt: number;
  endsAt: number;
  campaignId: string;
  campaignStatus: CampaignStatus;
  sourceKey: string;
  survivorCustomerId: string;
  chainCustomerIds: readonly string[];
  existing: readonly { campaignId: string; customerId: string; sourceKey: string }[];
}): EnrollmentPlan {
  if (![input.now, input.dueAt, input.endsAt].every(Number.isFinite)) {
    throw new RangeError('enrollment times must be finite');
  }
  if (input.campaignStatus !== 'running') return { enroll: false, reason: 'not_running' };
  if (input.now >= input.endsAt) return { enroll: false, reason: 'campaign_ended' };
  if (input.dueAt >= input.endsAt) return { enroll: false, reason: 'ends_before_due' };
  if (input.now > input.dueAt + DAY_MS) return { enroll: false, reason: 'too_late' };

  const chainCustomerIds = new Set([input.survivorCustomerId, ...input.chainCustomerIds]);
  const alreadyEnrolled = input.existing.some(
    (row) =>
      row.campaignId === input.campaignId &&
      row.sourceKey === input.sourceKey &&
      chainCustomerIds.has(row.customerId),
  );
  if (alreadyEnrolled) return { enroll: false, reason: 'already_enrolled' };

  return {
    enroll: true,
    customerId: input.survivorCustomerId,
    sourceKey: input.sourceKey,
    dueAt: input.dueAt,
  };
}

export function decideEnrollmentStop(input: {
  now: number;
  dueAt: number | null;
  campaignStatus: CampaignStatus;
  endsAt: number;
  enrollment: {
    id: string;
    createdAt: number;
    sourceKey: string;
    triggerType: EnrollmentTriggerType;
  };
  chainEnrollments: readonly { id: string; createdAt: number; sourceKey: string }[];
  optedOut: boolean;
  lastSentAt: number | null;
  inboundAts: readonly number[];
  campaignLinkBookingAts: readonly number[];
  sourceAppointmentStatus: string | null;
  newAppointmentAts: readonly number[];
  matchesFilter: boolean | null;
  packageDue?: boolean | null;
}): EnrollmentStopReason | null {
  if (!Number.isFinite(input.now) || !Number.isFinite(input.endsAt)) {
    throw new RangeError('enrollment times must be finite');
  }
  if (input.campaignStatus === 'cancelled') return 'campaign_cancelled';
  if (input.campaignStatus === 'completed' || input.now >= input.endsAt) return 'campaign_ended';
  if (input.optedOut) return 'opted_out';
  if (input.lastSentAt !== null) {
    const lastSentAt = input.lastSentAt;
    if (input.inboundAts.some((at) => at >= lastSentAt)) return 'replied';
  }
  if (input.campaignLinkBookingAts.some((at) => at >= input.enrollment.createdAt)) return 'booked';
  if (input.matchesFilter === false && input.dueAt !== null && input.now >= input.dueAt) {
    return 'left_segment';
  }

  const hasOlderSameSource = input.chainEnrollments.some(
    (candidate) =>
      candidate.id !== input.enrollment.id &&
      candidate.sourceKey === input.enrollment.sourceKey &&
      (candidate.createdAt < input.enrollment.createdAt ||
        (candidate.createdAt === input.enrollment.createdAt && candidate.id < input.enrollment.id)),
  );
  if (hasOlderSameSource) return 'merged';
  if (
    input.enrollment.triggerType === 'appointment_completed' &&
    input.sourceAppointmentStatus !== 'completed'
  ) {
    return 'appointment_reverted';
  }
  if (input.enrollment.triggerType === 'package_expiring' && input.packageDue !== true) {
    return 'package_changed';
  }
  if (
    input.enrollment.triggerType === 'reactivation' &&
    input.newAppointmentAts.some((at) => at >= input.enrollment.createdAt)
  ) {
    return 'rebooked';
  }
  return null;
}
