import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { OVERLAP_OVERRIDE_REASON_CODES, type OverlapOverrideReasonCode } from '@spamkt/shared';
import { z } from 'zod';
import { overlapOverrideFields, overridePaired } from './appointment-overlap.js';
const id = z.uuid().transform((value) => value.toLowerCase());
const fields = {
  startsAt: z.iso.datetime({ offset: true }),
  performerUserId: id.optional(),
  resourceId: id.optional(),
  internalNote: z.string().max(1000).nullable().optional(),
};
export const createAppointmentSchema = z
  .strictObject({
    ...fields,
    customerId: id,
    branchId: id,
    serviceId: id,
    status: z.enum(['pending', 'confirmed']).default('pending'),
    ...overlapOverrideFields,
  })
  .refine(overridePaired);
export const updateAppointmentSchema = z
  .strictObject({
    ...fields,
    startsAt: fields.startsAt.optional(),
    version: z.number().int().positive().max(2147483646),
    ...overlapOverrideFields,
  })
  .refine(overridePaired);
/** S30-01c: no startsAt, status or source: the server decides them. */
export const walkInSchema = z
  .strictObject({
    customerId: id,
    branchId: id,
    serviceId: id,
    performerUserId: id.optional(),
    resourceId: id.optional(),
    internalNote: fields.internalNote,
    customerPackageItemId: id.optional(),
    finish: z.enum(['start', 'complete']),
    ...overlapOverrideFields,
  })
  .refine(overridePaired);
export const idempotencySchema = z.string().min(8).max(64);
export type CreateAppointment = z.output<typeof createAppointmentSchema>;
export type WalkIn = z.output<typeof walkInSchema>;
export type UpdateAppointment = z.output<typeof updateAppointmentSchema>;
export class CreateAppointmentDto {
  @ApiProperty({ format: 'uuid' }) customerId!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) serviceId!: string;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiPropertyOptional({ format: 'uuid' }) performerUserId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) resourceId?: string;
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 1000 }) internalNote?:
    string | null;
  @ApiPropertyOptional({ enum: ['pending', 'confirmed'], default: 'pending' }) status?:
    'pending' | 'confirmed';
  @ApiPropertyOptional({ type: Boolean, enum: [true] }) overrideOverlap?: true;
  @ApiPropertyOptional({ enum: OVERLAP_OVERRIDE_REASON_CODES })
  overrideReasonCode?: OverlapOverrideReasonCode;
}
/** S30-02a: the customer comes from the path, never from the body. */
export class CreateWalkInDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) serviceId!: string;
  @ApiPropertyOptional({ format: 'uuid' }) performerUserId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) resourceId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) customerPackageItemId?: string;
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 1000 }) internalNote?:
    string | null;
  @ApiProperty({ enum: ['start', 'complete'] }) finish!: 'start' | 'complete';
  @ApiPropertyOptional({ type: Boolean, enum: [true] }) overrideOverlap?: true;
  @ApiPropertyOptional({ enum: OVERLAP_OVERRIDE_REASON_CODES })
  overrideReasonCode?: OverlapOverrideReasonCode;
}
export class UpdateAppointmentDto {
  @ApiProperty({ minimum: 1 }) version!: number;
  @ApiPropertyOptional({ format: 'date-time' }) startsAt?: string;
  @ApiPropertyOptional({ format: 'uuid' }) performerUserId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) resourceId?: string;
  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 1000 }) internalNote?:
    string | null;
  @ApiPropertyOptional({ type: Boolean, enum: [true] }) overrideOverlap?: true;
  @ApiPropertyOptional({ enum: OVERLAP_OVERRIDE_REASON_CODES })
  overrideReasonCode?: OverlapOverrideReasonCode;
}
export class AppointmentWriteResultDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() status!: string;
  @ApiProperty() version!: number;
  @ApiProperty({ format: 'uuid', type: String, nullable: true }) performerUserId!: string | null;
  @ApiProperty({ format: 'uuid', type: String, nullable: true }) resourceId!: string | null;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
  @ApiProperty({ format: 'date-time' }) endsAt!: string;
  @ApiProperty({ format: 'date-time' }) blockedUntil!: string;
}
