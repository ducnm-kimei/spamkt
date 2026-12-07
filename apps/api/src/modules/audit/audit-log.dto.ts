// Swagger models of the audit log read API (S1-23a). The zod schemas in @spamkt/shared are the
// source; openapi.test.ts checks that each class lists the same fields and required ones.
import { ApiProperty } from '@nestjs/swagger';
import {
  AUDIT_LOG_PAGE_LIMIT_MAX,
  CURSOR_MAX_LENGTH,
  type AuditLogEntry,
  type AuditLogListResponse,
} from '@spamkt/shared';

class AuditLogActorDto {
  @ApiProperty({ enum: ['user', 'system', 'gateway', 'anonymous', 'platform', 'customer'] })
  kind!: AuditLogEntry['actor']['kind'];

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  id!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Current name of a staff actor.' })
  name!: string | null;
}

class AuditLogEntryDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: AuditLogActorDto })
  actor!: AuditLogActorDto;

  @ApiProperty()
  action!: string;

  @ApiProperty()
  objectType!: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  objectId!: string | null;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: 'Ids, counts, flags and closed codes only; a personal field is "changed".',
  })
  before!: Record<string, unknown> | null;

  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true })
  after!: Record<string, unknown> | null;

  @ApiProperty({ type: String, nullable: true })
  ip!: string | null;

  @ApiProperty({ type: String, nullable: true })
  device!: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  requestId!: string | null;
}

export class AuditLogListDto implements AuditLogListResponse {
  @ApiProperty({ type: [AuditLogEntryDto], maxItems: AUDIT_LOG_PAGE_LIMIT_MAX })
  items!: AuditLogEntryDto[];

  @ApiProperty({
    type: String,
    minLength: 1,
    maxLength: CURSOR_MAX_LENGTH,
    nullable: true,
    description: 'Next `cursor`.',
  })
  nextCursor!: string | null;
}

export const AUDIT_LOG_MODELS = { AuditLogActorDto, AuditLogEntryDto, AuditLogListDto };
