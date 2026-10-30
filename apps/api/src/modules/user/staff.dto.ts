// Swagger models of the staff read API (S1-13c). The zod schemas in @spamkt/shared are the source;
// openapi.test.ts checks that each class here lists the same fields, required ones and constraints.
import { ApiProperty } from '@nestjs/swagger';
import {
  CURSOR_MAX_LENGTH,
  EMAIL_MAX_LENGTH,
  E164_PHONE_PATTERN,
  STAFF_ASSIGNMENTS_MAX,
  STAFF_PAGE_LIMIT_MAX,
  STAFF_STATUSES,
  SYSTEM_ROLE_KEYS,
  type StaffListResponse,
  type StaffStatus,
  type SystemRoleKey,
} from '@spamkt/shared';

class StaffBranchDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  name!: string;
}

class StaffRoleDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  name!: string;

  @ApiProperty({ enum: SYSTEM_ROLE_KEYS, nullable: true, description: 'null: a custom role.' })
  systemKey!: SystemRoleKey | null;
}

class StaffMembershipDto {
  @ApiProperty({ type: StaffBranchDto, nullable: true, description: 'null: chain-wide.' })
  branch!: StaffBranchDto | null;

  @ApiProperty({ type: StaffRoleDto })
  role!: StaffRoleDto;
}

export class StaffDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  fullName!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    pattern: E164_PHONE_PATTERN.source,
    description: 'The full E.164 number, shown to every user.manage reader; null when none.',
  })
  phone!: string | null;

  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: EMAIL_MAX_LENGTH })
  email!: string | null;

  @ApiProperty({ enum: STAFF_STATUSES })
  status!: StaffStatus;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastLoginAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({
    type: [StaffMembershipDto],
    maxItems: STAFF_ASSIGNMENTS_MAX,
    description: 'Memberships inside the reader scope only.',
  })
  memberships!: StaffMembershipDto[];

  @ApiProperty({
    description: 'Some memberships are outside the reader scope ("other branch"); not listed.',
  })
  hasHiddenMemberships!: boolean;
}

export class StaffListDto implements StaffListResponse {
  @ApiProperty({ type: [StaffDto], maxItems: STAFF_PAGE_LIMIT_MAX })
  items!: StaffDto[];

  @ApiProperty({
    type: String,
    minLength: 1,
    maxLength: CURSOR_MAX_LENGTH,
    nullable: true,
    description: 'Next `cursor`.',
  })
  nextCursor!: string | null;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    description: 'Users matching the visibility and filters, ignoring the cursor.',
  })
  total!: number;
}

export const STAFF_MODELS = {
  StaffBranchDto,
  StaffRoleDto,
  StaffMembershipDto,
  StaffDto,
  StaffListDto,
};
