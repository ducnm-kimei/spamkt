import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import {
  APPOINTMENT_SOURCES,
  APPOINTMENT_STATUSES,
  type AppointmentSource,
  customerListName,
  maskPhone,
  NO_SLOT_REASONS,
  type NoSlotReason,
  REMINDER_KINDS,
  START_MODES,
  type StartMode,
  WALK_IN_REFUSALS,
  type WalkInRefusal,
} from '@spamkt/shared';
import { cutOf, nameOf } from '../chat/content-mask.js';
import { APPOINTMENT_ACTIONS } from './appointment-actions.js';

export class AppointmentDto {
  @ApiProperty() id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) serviceId!: string;
  @ApiProperty({ format: 'uuid', nullable: true }) performerUserId!: string | null;
  @ApiProperty({ format: 'uuid', nullable: true }) resourceId!: string | null;
  @ApiProperty() startsAt!: string;
  @ApiProperty() endsAt!: string;
  @ApiProperty({ format: 'date-time' }) blockedUntil!: string;
  @ApiProperty({ type: 'integer' }) version!: number;
  @ApiProperty() status!: string;
  @ApiProperty({ enum: APPOINTMENT_SOURCES }) source!: AppointmentSource;
  @ApiProperty() serviceName!: string;
  @ApiProperty({ nullable: true }) performerName!: string | null;
  @ApiProperty({ nullable: true }) contactName!: string | null;
  @ApiProperty({ nullable: true }) contactPhoneE164!: string | null;
  @ApiProperty({ nullable: true }) customerNote!: string | null;
  @ApiProperty({ nullable: true }) internalNote!: string | null;
  @ApiProperty({ description: 'The automatic Zalo notice could not reach the customer.' })
  customerNotNotified!: boolean;
  @ApiProperty({ type: Object }) customer!: { id: string | null; name: string };
}
export class AppointmentListDto {
  @ApiProperty({ type: [AppointmentDto] }) items!: AppointmentDto[];
  @ApiProperty() truncated!: boolean;
}
export class AppointmentHistoryDto {
  @ApiProperty({ nullable: true }) fromStatus!: string | null;
  @ApiProperty() toStatus!: string;
  @ApiProperty() actorKind!: string;
  @ApiProperty({ nullable: true }) actorUserId!: string | null;
  @ApiProperty({ nullable: true }) reasonCode!: string | null;
  @ApiProperty() createdAt!: string;
}
export class AppointmentReminderDto {
  @ApiProperty({ enum: REMINDER_KINDS }) kind!: (typeof REMINDER_KINDS)[number];
  @ApiProperty({ enum: ['scheduled', 'queued', 'sent', 'failed', 'skipped'] })
  status!: 'scheduled' | 'queued' | 'sent' | 'failed' | 'skipped';
  @ApiProperty({ nullable: true }) reasonCode!: string | null;
  @ApiProperty({ format: 'date-time' }) dueAt!: string;
  @ApiProperty({ format: 'date-time', nullable: true }) sentAt!: string | null;
}
export class AppointmentDetailDto extends AppointmentDto {
  @ApiProperty({ type: [AppointmentHistoryDto] }) history!: AppointmentHistoryDto[];
  @ApiProperty({ type: [AppointmentReminderDto] }) reminders!: AppointmentReminderDto[];
  @ApiProperty({
    type: [String],
    enum: APPOINTMENT_ACTIONS,
    description:
      'Actions allowed for the current caller. delete means POST /appointments/:id/cancel with notifyCustomer=false.',
  })
  allowedActions!: string[];
}
export class AppointmentAvailabilityPerformerDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() name!: string;
  // This reports staff availability only; room/resource availability is reflected by slot.free.
  @ApiProperty() free!: boolean;
  @ApiProperty({
    description:
      'Not free but on shift, blocked only by another appointment: the one case a staff overlap override can use (an off-shift performer is never overlappable).',
  })
  overlappable!: boolean;
}
export class AppointmentAvailabilitySlotDto {
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
  @ApiProperty() free!: boolean;
  @ApiProperty({ type: [AppointmentAvailabilityPerformerDto] })
  performers!: AppointmentAvailabilityPerformerDto[];
}
export class AppointmentAvailabilityStaffDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() name!: string;
}
export class AppointmentAvailabilityNowDto {
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({
    type: String,
    enum: WALK_IN_REFUSALS,
    nullable: true,
    description:
      'Why a walk-in with any performer and any room is refused now; null when possible.',
  })
  refusal!: WalkInRefusal | null;
  @ApiProperty({ type: [AppointmentAvailabilityPerformerDto] })
  performers!: AppointmentAvailabilityPerformerDto[];
  @ApiProperty({ type: [String], format: 'uuid' }) freeResourceIds!: string[];
}
export class AppointmentAvailabilityDto {
  @ApiProperty({ type: [AppointmentAvailabilitySlotDto] }) slots!: AppointmentAvailabilitySlotDto[];
  @ApiProperty({ type: String, enum: NO_SLOT_REASONS, nullable: true })
  reason!: NoSlotReason | null;
  @ApiProperty({ type: [AppointmentAvailabilityStaffDto] })
  performers!: AppointmentAvailabilityStaffDto[];
  @ApiProperty() overlapOverrideAllowed!: boolean;
  @ApiProperty({ enum: START_MODES }) startMode!: StartMode;
  @ApiProperty() exactStartAllowed!: boolean;
  @ApiProperty({ type: Number, minimum: 1 }) slotStepMinutes!: number;
  @ApiPropertyOptional({
    type: AppointmentAvailabilityNowDto,
    description:
      "Only with includeNow=true and today's date in Vietnam: the state at the current minute.",
  })
  now?: AppointmentAvailabilityNowDto;
}
export const appointmentAvailabilityQuerySchema = z.strictObject({
  branchId: z.uuid(),
  serviceId: z.uuid(),
  date: z.iso.date(),
  performerUserId: z.uuid().optional(),
  excludeAppointmentId: z.uuid().optional(),
  includeNow: z.literal('true').optional(),
});
export const appointmentQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  branchId: z.string().uuid().optional(),
  performerUserId: z.string().uuid().optional(),
  status: z.union([z.enum(APPOINTMENT_STATUSES), z.array(z.enum(APPOINTMENT_STATUSES))]).optional(),
  tab: z.literal('pending').optional(),
});
export type AppointmentProjection = {
  id: string;
  branchId: string;
  serviceId: string;
  performerUserId: string | null;
  resourceId: string | null;
  startsAt: Date;
  endsAt: Date;
  blockedUntil: Date;
  version: number;
  status: string;
  source: string;
  serviceName: string;
  performerName: string | null;
  customerId: string;
  customerName: string | null;
  customerNickname: string | null;
  customerCode: string | null;
  contactName: string | null;
  contactPhoneE164: string | null;
  customerNote: string | null;
  internalNote: string | null;
  customerNotNotified: boolean;
  canViewCustomer: boolean;
  phoneFull: boolean;
};
export const maskAppointment = (row: AppointmentProjection) => {
  const full = row.phoneFull;
  return {
    id: row.id,
    branchId: row.branchId,
    serviceId: row.serviceId,
    performerUserId: row.performerUserId,
    resourceId: row.resourceId,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    blockedUntil: row.blockedUntil.toISOString(),
    version: row.version,
    status: row.status,
    source: row.source as AppointmentSource,
    serviceName: row.serviceName,
    performerName: row.performerName,
    contactName: nameOf(row.contactName, full),
    contactPhoneE164:
      row.contactPhoneE164 === null
        ? null
        : full
          ? row.contactPhoneE164
          : maskPhone(row.contactPhoneE164),
    customerNote: cutOf(500)(row.customerNote, full),
    internalNote: cutOf(1000)(row.internalNote, full),
    customerNotNotified: row.customerNotNotified,
    customer: row.canViewCustomer
      ? {
          id: row.customerId,
          name:
            customerListName(
              {
                nickname: row.customerNickname,
                fullName: row.customerName,
                customerCode: row.customerCode,
              },
              (text) => nameOf(text, full) ?? text,
            ).label ?? '',
        }
      : { id: null, name: 'Khách' },
  };
};
