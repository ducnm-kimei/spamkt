// Swagger classes of the role reads (S1-14b), checked against the shared zod contracts by the tests.
import { ApiProperty, ApiSchema } from '@nestjs/swagger';
import {
  PAGE_LIMIT_MAX,
  PERMISSION_SCOPES,
  PERMISSIONS,
  type Permission,
  type PermissionCatalogueEntry,
  type PermissionCatalogueResponse,
  type PermissionScope,
  type Role,
  type RoleListResponse,
  type RoleSummary,
  ROLE_NAME_MAX_LENGTH,
  SYSTEM_ROLE_KEYS,
  type SystemRoleKey,
} from '@spamkt/shared';

class PermissionCatalogueEntryDto implements PermissionCatalogueEntry {
  @ApiProperty({ enum: [...PERMISSIONS] })
  permission!: Permission;

  @ApiProperty({ minLength: 1 })
  module!: string;

  @ApiProperty({ enum: [...PERMISSION_SCOPES], isArray: true, minItems: 1 })
  scopes!: PermissionScope[];

  @ApiProperty()
  sensitive!: boolean;

  @ApiProperty({ description: 'Only the owner role holds it; custom roles cannot grant it.' })
  ownerOnly!: boolean;

  @ApiProperty({ enum: [1, 2] })
  phase!: 1 | 2;

  @ApiProperty({ minLength: 1, description: 'i18n message key of the permission.' })
  labelKey!: string;

  @ApiProperty({ minLength: 1, description: 'i18n message key of its module.' })
  moduleLabelKey!: string;
}

class PermissionCatalogueDto implements PermissionCatalogueResponse {
  @ApiProperty({ type: [PermissionCatalogueEntryDto], maxItems: PERMISSIONS.length })
  items!: PermissionCatalogueEntryDto[];
}

class RoleGrantDto {
  @ApiProperty({ enum: [...PERMISSIONS] })
  permission!: Permission;

  @ApiProperty({ enum: [...PERMISSION_SCOPES] })
  scope!: PermissionScope;
}

class RoleSummaryDto implements RoleSummary {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  name!: string;

  @ApiProperty({ enum: [...SYSTEM_ROLE_KEYS], nullable: true, description: 'System roles only.' })
  systemKey!: SystemRoleKey | null;

  @ApiProperty({ description: 'System roles are read-only.' })
  isSystem!: boolean;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  basedOnRoleId!: string | null;

  @ApiProperty({ type: 'integer', minimum: 1, maximum: 2147483647 })
  version!: number;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;
}

class RoleDto extends RoleSummaryDto implements Role {
  @ApiProperty({ type: [RoleGrantDto], maxItems: PERMISSIONS.length })
  grants!: RoleGrantDto[];
}

class RoleListDto implements RoleListResponse {
  @ApiProperty({ type: [RoleSummaryDto], maxItems: PAGE_LIMIT_MAX })
  items!: RoleSummaryDto[];

  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'Next `cursor`.' })
  nextCursor!: string | null;
}

@ApiSchema({
  description:
    'Without basedOnRoleId, grants are required (an empty array is explicit). With it, omitted grants copy the source (owner cannot be cloned) and supplied grants replace them. Owner-only permissions are refused (422).',
})
export class RoleCreateRequestDto {
  @ApiProperty({
    minLength: 1,
    maxLength: ROLE_NAME_MAX_LENGTH,
    description:
      'Trimmed, printable text only (no control, zero-width or bidi characters), at most the max length; unique per tenant, case-insensitive.',
  })
  name!: string;

  @ApiProperty({ required: false, format: 'uuid', description: 'Role to clone.' })
  basedOnRoleId?: string;

  @ApiProperty({
    required: false,
    type: [RoleGrantDto],
    maxItems: PERMISSIONS.length,
    description:
      'At most one grant per permission (duplicates: 400); each scope must be one the permission supports (else 400).',
  })
  grants?: RoleGrantDto[];
}

@ApiSchema({
  description:
    'At least one of name or grants. grants REPLACE the role grants for every holder. A stale version is 409 VERSION_CONFLICT; an identical edit changes nothing (200, same version).',
})
export class RoleUpdateRequestDto {
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    maximum: 2147483647,
    description: 'Version last read.',
  })
  version!: number;

  @ApiProperty({ required: false, minLength: 1, maxLength: ROLE_NAME_MAX_LENGTH })
  name?: string;

  @ApiProperty({ required: false, type: [RoleGrantDto], maxItems: PERMISSIONS.length })
  grants?: RoleGrantDto[];
}

export const ROLE_MODELS = {
  RoleUpdateRequestDto,
  PermissionCatalogueEntryDto,
  PermissionCatalogueDto,
  RoleGrantDto,
  RoleSummaryDto,
  RoleDto,
  RoleListDto,
  RoleCreateRequestDto,
};
export { PermissionCatalogueDto, RoleDto, RoleListDto };
