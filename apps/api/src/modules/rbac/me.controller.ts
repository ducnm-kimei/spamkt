// GET /api/me (S1-08i; permissions.md §4, US-TEN-17; CLAUDE.md invariants 1, 2, 3, 7): the signed-in
// user's safe profile, eligible memberships and current effective permissions (@spamkt/shared
// me.ts), for the web app to hide what the API refuses. Authenticated mode: AuthGuard has verified
// the token, the Host's tenant and a live session of an active user; the subject is ONLY that
// principal (principalOf), never a header, query or body field.
//   - Permissions come from PermissionsService, the same source as PermissionGuard (the RBAC
//     revision in PostgreSQL decides, Redis is a validated cache): a committed change shows on the
//     next call. The profile, memberships and covered branches are ONE SQL statement (one snapshot,
//     RLS on); a malformed item is dropped on its own (fail closed per item), never a 500 for all.
//   - Unreachable database: a quiet 503 with Retry-After and a rate-limited warn (nothing served
//     from Redis alone).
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
  meBranchSchema,
  type MeMembership,
  meMembershipSchema,
  type MeResponse,
  meResponseSchema,
  type Scope,
  SYSTEM_ROLE_KEYS,
  type SystemRoleKey,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { AppLogger } from '@spamkt/logger';
import type { Request } from 'express';
import { branches, roles, userBranchRoles, users } from '../../db/schema/index.js';
import { type Tx, withTenant } from '../../platform/db/index.js';
import { LOGGER } from '../../platform/logger/http-logging.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse, RETRY_AFTER_HEADER } from '../../platform/openapi/dto.js';
import { Authenticated } from '../../platform/security/route-access.js';
import { isDatabaseUnavailable, principalOf } from '../auth/auth.guard.js';
import { PermissionUnavailable } from './permission.guard.js';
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

type ProfileRow = {
  user: { id: string; fullName: string; email: string | null; phone: string | null } | null;
  memberships: {
    branchId: string | null;
    branchName: string | null;
    role: { id: string; name: string; systemKey: SystemRoleKey | null };
  }[];
  covered: { id: string; name: string }[];
};

/**
 * The active user's profile, eligible memberships and covered branches, read in ONE statement (one
 * snapshot: a branch archived meanwhile cannot show in one list and not the other); undefined if
 * the user is not active. Malformed memberships and branches (a blank name, an id that is not an
 * RFC uuid) are dropped one by one, failing closed per item like the permissions loader, so one bad
 * row cannot turn /me into a 500 for everyone it touches; the strict response parse stays the guard.
 */
async function readProfile(tx: Tx, userId: string): Promise<Profile | undefined> {
  const { rows } = await tx.execute<ProfileRow>(sql`
    WITH u AS (
      SELECT id, full_name AS "fullName", email, phone_e164 AS phone
      FROM ${users} WHERE id = ${userId}::uuid AND status = 'active'
    ), m AS (
      SELECT ubr.branch_id AS "branchId", b.name AS "branchName",
             json_build_object('id', r.id, 'name', r.name, 'systemKey', r.system_key) AS role
      FROM ${userBranchRoles} ubr
      JOIN ${roles} r ON r.tenant_id = ubr.tenant_id AND r.id = ubr.role_id
      LEFT JOIN ${branches} b ON b.tenant_id = ubr.tenant_id AND b.id = ubr.branch_id
      WHERE ubr.user_id = ${userId}::uuid AND (ubr.branch_id IS NULL OR b.status = 'active')
    ), c AS (
      SELECT id, name FROM ${branches}
      WHERE status = 'active'
        AND (EXISTS (SELECT 1 FROM m WHERE "branchId" IS NULL)
             OR id IN (SELECT "branchId" FROM m))
    )
    SELECT (SELECT row_to_json(u) FROM u) AS "user",
           COALESCE((SELECT json_agg(m) FROM m), '[]'::json) AS memberships,
           COALESCE((SELECT json_agg(c) FROM c), '[]'::json) AS covered`);
  const row = rows[0];
  if (row?.user == null) return undefined;
  const memberships = row.memberships.flatMap(({ branchId, branchName, role }) => {
    const parsed = meMembershipSchema.safeParse({
      branch: branchId === null ? null : { id: branchId, name: branchName },
      role,
    });
    return parsed.success ? [parsed.data] : [];
  });
  const chainWide = memberships.some((m) => m.branch === null);
  const branchIds = new Set(memberships.flatMap((m) => (m.branch === null ? [] : [m.branch.id])));
  const covered = row.covered.flatMap((b) => {
    // A malformed membership cannot expand the branch selector's coverage.
    if (!chainWide && !branchIds.has(b.id)) return [];
    const parsed = meBranchSchema.safeParse(b);
    return parsed.success ? [parsed.data] : [];
  });
  const { phone, ...profile } = row.user;
  return {
    user: { ...profile, phoneMasked: phone === null ? null : maskPhone(phone) },
    memberships: memberships.sort(
      (x, y) =>
        (x.branch?.id ?? '').localeCompare(y.branch?.id ?? '') ||
        x.role.name.localeCompare(y.role.name) ||
        (x.role.id < y.role.id ? -1 : 1),
    ),
    branches: covered.sort((a, b) => a.name.localeCompare(b.name, 'vi') || (a.id < b.id ? -1 : 1)),
  };
}

const unauthenticated = () => new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);

@ApiTags('me')
@ApiExtraModels(ScopeDto)
@Controller('me')
export class MeController {
  private readonly unavailable: PermissionUnavailable;

  constructor(
    @Inject(PermissionsService) private readonly permissions: PermissionsService,
    @Inject(LOGGER) logger: AppLogger,
  ) {
    this.unavailable = new PermissionUnavailable(logger);
  }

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
      throw this.unavailable.error();
    }
    if (effective === undefined || profile === undefined) throw unauthenticated();
    return meResponseSchema.parse({ ...profile, ...effective });
  }
}
