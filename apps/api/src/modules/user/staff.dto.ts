// Swagger models of the staff read API (S1-13c). The zod schemas in @spamkt/shared are the source;
// openapi.test.ts checks that each class here lists the same fields, required ones and constraints.
import { ApiProperty, ApiSchema } from '@nestjs/swagger';
import {
  CURSOR_MAX_LENGTH,
  STAFF_ASSIGNMENTS_MAX,
  STAFF_NAME_MAX_LENGTH,
  STAFF_PAGE_LIMIT_MAX,
  STAFF_STATUSES,
  SYSTEM_ROLE_KEYS,
  type StaffListResponse,
  type StaffStatus,
  type SystemRoleKey,
} from '@spamkt/shared';
import { CredentialLinkResponseDto } from '../auth/credential-link.http.js';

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
    description: 'The full E.164 number, shown to every user.manage reader; null when none.',
  })
  phone!: string | null;

  @ApiProperty({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty({ enum: STAFF_STATUSES })
  status!: StaffStatus;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastLoginAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({
    type: [StaffMembershipDto],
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

class StaffAssignmentDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'null: chain-wide.' })
  branchId!: string | null;

  @ApiProperty({ format: 'uuid' })
  roleId!: string;
}

export class StaffCreateRequestDto {
  @ApiProperty({ minLength: 1, maxLength: STAFF_NAME_MAX_LENGTH })
  fullName!: string;

  @ApiProperty({ required: false, description: 'Normalized to E.164; phone or email is required.' })
  phone?: string;

  @ApiProperty({ required: false, description: 'Normalized; phone or email is required.' })
  email?: string;

  @ApiProperty({
    type: [StaffAssignmentDto],
    minItems: 1,
    maxItems: STAFF_ASSIGNMENTS_MAX,
    description: 'One role per location (at most one chain-wide, branchId null).',
  })
  assignments!: StaffAssignmentDto[];
}

@ApiSchema({ description: 'At least one of fullName, phone, email is required (otherwise 400).' })
export class StaffUpdateRequestDto {
  @ApiProperty({
    required: false,
    minLength: 1,
    maxLength: STAFF_NAME_MAX_LENGTH,
    description: 'Must not be blank after trimming.',
  })
  fullName?: string;

  @ApiProperty({
    type: String,
    required: false,
    nullable: true,
    description: 'null clears; normalized to E.164.',
  })
  phone?: string | null;

  @ApiProperty({
    type: String,
    required: false,
    nullable: true,
    description: 'null clears; normalized.',
  })
  email?: string | null;
}

@ApiSchema({ description: 'Replaces only the assignments the caller may manage; empty is valid.' })
export class StaffAssignmentsReplaceRequestDto {
  @ApiProperty({
    type: [StaffAssignmentDto],
    maxItems: STAFF_ASSIGNMENTS_MAX,
    description: 'One role per location (at most one chain-wide, branchId null).',
  })
  assignments!: StaffAssignmentDto[];
}

export class StaffCreateResponseDto {
  @ApiProperty({ type: StaffDto })
  user!: StaffDto;

  @ApiProperty({
    type: CredentialLinkResponseDto,
    description: 'The one-time activation link: shown once, never retrievable again.',
  })
  activation!: CredentialLinkResponseDto;
}

export const STAFF_MODELS = {
  StaffAssignmentDto,
  StaffCreateRequestDto,
  StaffUpdateRequestDto,
  StaffAssignmentsReplaceRequestDto,
  StaffCreateResponseDto,
  StaffBranchDto,
  StaffRoleDto,
  StaffMembershipDto,
  StaffDto,
  StaffListDto,
};
