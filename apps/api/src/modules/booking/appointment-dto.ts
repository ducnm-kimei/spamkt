import { ApiProperty } from '@nestjs/swagger';
import { z } from 'zod';
import { APPOINTMENT_STATUSES, maskPhone } from '@spamkt/shared';
import { cutOf, nameOf } from '../chat/content-mask.js';

export class AppointmentDto {
  @ApiProperty() id!: string;
  @ApiProperty() startsAt!: string;
  @ApiProperty() endsAt!: string;
  @ApiProperty() status!: string;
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
export class AppointmentDetailDto extends AppointmentDto {
  @ApiProperty({ type: [AppointmentHistoryDto] }) history!: AppointmentHistoryDto[];
}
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
  startsAt: Date;
  endsAt: Date;
  status: string;
  serviceName: string;
  performerName: string | null;
  customerId: string;
  customerName: string | null;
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
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    status: row.status,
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
      ? { id: row.customerId, name: nameOf(row.customerName, full) ?? '' }
      : { id: null, name: 'Khách' },
  };
};
