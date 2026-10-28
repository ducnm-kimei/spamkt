// GET /api/me (S1-08i; permissions.md §4, US-TEN-17; CLAUDE.md invariants 1, 2, 3, 7): the signed-in
// user's safe profile, eligible memberships and current effective permissions (@spamkt/shared
// me.ts), for the web app to hide what the API refuses. Authenticated mode: AuthGuard has verified
// the token, the Host's tenant and a live session of an active user; the subject is ONLY that
// principal (principalOf), never a header, query or body field.
//   - Permissions come from PermissionsService, the same source as PermissionGuard (the RBAC
//     revision in PostgreSQL decides, Redis is a validated cache): a committed change shows on the
//     next call. The profile and memberships are read in one withTenant statement set (RLS on).
//   - Unreachable database: a quiet 503 with Retry-After (nothing served from Redis alone).
//   - The user gone or no longer active since AuthGuard's check: 401, as AuthGuard would answer.
//   - The answer is parsed with meResponseSchema (strict): no other field leaves the server.
import { Controller, Get, Header, Inject, Req } from '@nestjs/common';
import {
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  maskPhone,
  type MeBranch,
  type MeMembership,
  type MeResponse,
  meResponseSchema,
  type Scope,
  SYSTEM_ROLE_KEYS,
  type SystemRoleKey,
} from '@spamkt/shared';
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import type { Request } from 'express';
import { branches, roles, userBranchRoles, users } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { isDatabaseUnavailable, principalOf } from '../auth/auth.guard.js';
import { PERMISSION_CHECK_RETRY_AFTER_S } from './permission.guard.js';
import { PermissionsService } from './permissions.service.js';

class ScopeDto implements Scope {
  @ApiProperty({ description: 'The whole tenant; absorbs every other part.' })
  all!: boolean;

  @ApiProperty({ type: [String], format: 'uuid', description: 'Branches covered (sorted).' })
  branchIds!: string[];

  @ApiProperty({ description: 'Records assigned to the user, at any branch.' })
  assigned!: boolean;

  @ApiProperty({ description: 'Records of the user, at any branch.' })
  own!: boolean;
}

class MeBranchDto implements MeBranch {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  name!: string;
}

class MeRoleDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  name!: string;

  @ApiProperty({ enum: SYSTEM_ROLE_KEYS, nullable: true, description: 'null: a custom role.' })
  systemKey!: SystemRoleKey | null;
}

class MeMembershipDto implements MeMembership {
  @ApiProperty({ type: MeBranchDto, nullable: true, description: 'null: chain-wide.' })
  branch!: MeBranchDto | null;

  @ApiProperty({ type: MeRoleDto })
  role!: MeRoleDto;
}

class MeUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  fullName!: string;

  @ApiProperty({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '09xx xxx 123',
    description: 'The own phone number, masked; never the full number.',
  })
  phoneMasked!: string | null;
}

class MeResponseDto implements MeResponse {
  @ApiProperty({ type: MeUserDto })
  user!: MeUserDto;

  @ApiProperty({ description: 'Holds an eligible owner-role assignment.' })
  isOwner!: boolean;

  @ApiProperty({ type: [MeMembershipDto], description: 'Eligible role assignments.' })
  memberships!: MeMembershipDto[];

  @ApiProperty({ type: [MeBranchDto], description: 'Active branches the memberships cover.' })
  branches!: MeBranchDto[];

  @ApiProperty({
    type: 'object',
    additionalProperties: { $ref: getSchemaPath(ScopeDto) },
    description: 'Effective scope per granted permission (module.action); absent = not granted.',
  })
  permissions!: Partial<Record<string, ScopeDto>>;
}

/** Swagger classes of this controller, checked against the zod contracts by the tests. */
export const ME_MODELS = {
  MeResponseDto,
  MeUserDto,
  MeMembershipDto,
  MeRoleDto,
  MeBranchDto,
  ScopeDto,
};

type Profile = Pick<MeResponse, 'user' | 'memberships' | 'branches'>;

/** The active user's profile, eligible memberships and covered branches; undefined if not active. */
async function readProfile(tx: Tx, userId: string): Promise<Profile | undefined> {
  const [user] = await tx
    .select({
      id: users.id,
      fullName: users.fullName,
      email: users.email,
      phone: users.phoneE164,
    })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, 'active')));
  if (user === undefined) return undefined;
  const rows = await tx
    .select({
      branchId: userBranchRoles.branchId,
      branchName: branches.name,
      role: { id: roles.id, name: roles.name, systemKey: roles.systemKey },
    })
    .from(userBranchRoles)
    .innerJoin(
      roles,
      and(eq(roles.tenantId, userBranchRoles.tenantId), eq(roles.id, userBranchRoles.roleId)),
    )
    .leftJoin(
      branches,
      and(
        eq(branches.tenantId, userBranchRoles.tenantId),
        eq(branches.id, userBranchRoles.branchId),
      ),
    )
    .where(
      and(
        eq(userBranchRoles.userId, userId),
        or(isNull(userBranchRoles.branchId), eq(branches.status, 'active')),
      ),
    )
    .orderBy(sql`${userBranchRoles.branchId} NULLS FIRST`, asc(roles.name), asc(roles.id));
  const memberships = rows.map(({ branchId, branchName, role }) => ({
    branch: branchId === null ? null : { id: branchId, name: branchName! },
    role,
  }));
  const covered = memberships.some((m) => m.branch === null)
    ? await tx
        .select({ id: branches.id, name: branches.name })
        .from(branches)
        .where(eq(branches.status, 'active'))
    : [
        ...new Map(
          memberships.flatMap((m) => (m.branch ? [[m.branch.id, m.branch]] : [])),
        ).values(),
      ];
  const { phone, ...profile } = user;
  return {
    user: { ...profile, phoneMasked: phone === null ? null : maskPhone(phone) },
    memberships,
    branches: covered.sort((a, b) => a.name.localeCompare(b.name, 'vi') || (a.id < b.id ? -1 : 1)),
  };
}

const unauthenticated = () => new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);

@ApiTags('me')
@ApiExtraModels(ScopeDto)
@Controller('me')
export class MeController {
  constructor(@Inject(PermissionsService) private readonly permissions: PermissionsService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getMe',
    summary: 'The signed-in user: safe profile, eligible memberships and effective permissions.',
  })
  @ApiOkResponse({ type: MeResponseDto, description: 'The token owner, never another user.' })
  @ApiProblemResponse(503, `Database unreachable (${API_ERROR_CODES.SERVICE_UNAVAILABLE}).`, {
    headers: RETRY_AFTER_HEADER('Seconds to wait before retrying.'),
  })
  async me(@Req() req: Request): Promise<MeResponse> {
    const principal = principalOf(req);
    if (principal === undefined) throw unauthenticated();
    const { tenantId, userId } = principal;
    let effective;
    let profile;
    try {
      effective = await this.permissions.effectivePermissions(tenantId, userId);
      profile = await withTenant(tenantId, (tx) => readProfile(tx, userId));
    } catch (error) {
      if (!isDatabaseUnavailable(error)) throw error;
      throw new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
        retryAfter: PERMISSION_CHECK_RETRY_AFTER_S,
        quiet: true,
      });
    }
    if (effective === undefined || profile === undefined) throw unauthenticated();
    return meResponseSchema.parse({ ...profile, ...effective });
  }
}
