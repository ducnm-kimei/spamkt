import {
  clinicalNoteCreateSchema,
  CLINICAL_TEXT_MAX,
  OVERLAP_OVERRIDE_REASON_CODES,
  type OverlapOverrideReasonCode,
} from '@spamkt/shared';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import { overlapOverrideFields, overridePaired } from './appointment-overlap.js';
import { AppointmentWriteResultDto } from './appointment-write-dto.js';
export const REJECT_REASON_CODES = ['customer_request', 'unavailable', 'other'] as const;
export const TRANSITION_REASON_CODES = [
  ...REJECT_REASON_CODES,
  'proposal_expired',
  'appointment_expired',
  'appointment_auto_no_show',
] as const;
const version = z.number().int().positive().max(2147483646);
const id = z.uuid().transform((value) => value.toLowerCase());
export const confirmTransitionSchema = z
  .strictObject({
    version,
    performerUserId: id.optional(),
    resourceId: id.optional(),
    ...overlapOverrideFields,
  })
  .refine(overridePaired);
export const rejectTransitionSchema = z.strictObject({
  version,
  reasonCode: z.enum(REJECT_REASON_CODES),
  note: z.string().max(300).optional(),
});
export class ConfirmAppointmentDto {
  @ApiProperty({ minimum: 1, maximum: 2147483646 }) version!: number;
  @ApiPropertyOptional({ format: 'uuid' }) performerUserId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) resourceId?: string;
  @ApiPropertyOptional({ type: Boolean, enum: [true] }) overrideOverlap?: true;
  @ApiPropertyOptional({ enum: OVERLAP_OVERRIDE_REASON_CODES })
  overrideReasonCode?: OverlapOverrideReasonCode;
}
export class RejectAppointmentDto {
  @ApiProperty({ minimum: 1, maximum: 2147483646 }) version!: number;
  @ApiProperty({ enum: REJECT_REASON_CODES })
  reasonCode!: (typeof REJECT_REASON_CODES)[number];
  @ApiPropertyOptional({ maxLength: 300 }) note?: string;
}

export const proposeSchema = z.strictObject({
  version,
  startsAt: z.iso.datetime({ offset: true }),
});
export class ProposeAppointmentDto {
  @ApiProperty({ minimum: 1, maximum: 2147483646 }) version!: number;
  @ApiProperty({ format: 'date-time' }) startsAt!: string;
}
export class ProposeAppointmentResultDto extends AppointmentWriteResultDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'One-time base64url proposal bearer token; null when no customer 1-1 conversation exists.',
  })
  proposalLink!: string | null;
}

export const spaVersionSchema = z.strictObject({ version });
export const cancelTransitionSchema = z.strictObject({
  version,
  reasonCode: z.enum(REJECT_REASON_CODES),
  note: z.string().max(300).optional(),
  notifyCustomer: z.boolean().optional(),
});
export const completeTransitionSchema = z.strictObject({
  version,
  clinicalNote: clinicalNoteCreateSchema
    .partial({ branchId: true })
    .extend({ kind: z.literal('session_note') })
    .optional(),
});
export class SpaVersionDto {
  @ApiProperty({ minimum: 1, maximum: 2147483646 }) version!: number;
}
export class CancelAppointmentDto extends RejectAppointmentDto {
  @ApiPropertyOptional({
    type: Boolean,
    description:
      'Defaults to true. Set false to cancel without sending the customer a notification.',
  })
  notifyCustomer?: boolean;
}
export class SessionNoteDto {
  @ApiProperty({ enum: ['session_note'] }) kind!: 'session_note';
  @ApiProperty({ minLength: 1, maxLength: CLINICAL_TEXT_MAX }) body!: string;
  @ApiPropertyOptional({ format: 'uuid' }) branchId?: string;
}
export class CompleteAppointmentDto extends SpaVersionDto {
  @ApiPropertyOptional({ type: SessionNoteDto }) clinicalNote?: SessionNoteDto;
}
export class SessionNoteResultDto {
  @ApiProperty() saved!: boolean;
  @ApiPropertyOptional({ enum: ['permission', 'consent'] }) reason?: 'permission' | 'consent';
}
export class CompleteAppointmentResultDto extends AppointmentWriteResultDto {
  @ApiPropertyOptional({ type: SessionNoteResultDto }) clinicalNote?: SessionNoteResultDto;
}
