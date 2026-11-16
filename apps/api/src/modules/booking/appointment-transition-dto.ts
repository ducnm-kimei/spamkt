import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
export const REJECT_REASON_CODES = ['customer_request', 'unavailable', 'other'] as const;
export const TRANSITION_REASON_CODES = [...REJECT_REASON_CODES, 'proposal_expired'] as const;
const version = z.number().int().positive().max(2147483646);
const id = z.uuid().transform((value) => value.toLowerCase());
export const confirmTransitionSchema = z.strictObject({
  version,
  performerUserId: id.optional(),
  resourceId: id.optional(),
});
export const rejectTransitionSchema = z.strictObject({
  version,
  reasonCode: z.enum(REJECT_REASON_CODES),
  note: z.string().max(300).optional(),
});
export class ConfirmAppointmentDto {
  @ApiProperty({ minimum: 1, maximum: 2147483646 }) version!: number;
  @ApiPropertyOptional({ format: 'uuid' }) performerUserId?: string;
  @ApiPropertyOptional({ format: 'uuid' }) resourceId?: string;
}
export class RejectAppointmentDto {
  @ApiProperty({ minimum: 1, maximum: 2147483646 }) version!: number;
  @ApiProperty({ enum: REJECT_REASON_CODES })
  reasonCode!: (typeof REJECT_REASON_CODES)[number];
  @ApiPropertyOptional({ maxLength: 300 }) note?: string;
}
