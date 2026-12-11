// GET /api/roles, GET /api/roles/:id (S1-14b) and POST /api/roles (S1-14e; US-TEN-15). Role definitions are tenant-wide and
// readable with role.manage; they never carry assignees or member counts. Another tenant's or an
// unknown role is a 404 (RLS). POST creates or clones a custom role (strict body; 201 with the
// detail read and validated in the creating transaction, so nothing fallible runs after the
// commit). Malformed cursor, limit, unknown query key or id: 400.
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Header,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiNoContentResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  PERMISSION_CATALOGUE,
  type Permission,
  type Role,
  type RoleListResponse,
  ROLE_ERROR_CODES,
  roleCreateRequestSchema,
  roleListQuerySchema,
  roleListResponseSchema,
  roleSchema,
  roleUpdateRequestSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf, guarded, uuidParam } from '../auth/me-sessions.controller.js';
import { findRole, listRoles } from './roles.repository.js';
import { RoleCreateRequestDto, RoleDto, RoleListDto, RoleUpdateRequestDto } from './roles.dto.js';
import { RolesService } from './roles.service.js';

/**
 * The body without its system-only grants when that alone made it invalid, else undefined: a 422
 * candidate (the service decides AFTER the 404 / system-role checks), not a 400.
 */
function withoutSystemOnly<T>(
  body: unknown,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
): T | undefined {
  const grants = (body as { grants?: unknown } | null)?.grants;
  if (typeof body !== 'object' || body === null || !Array.isArray(grants)) return undefined;
  const isSystemOnly = (g: unknown) => {
    const key = (g as { permission?: unknown } | null)?.permission;
    return typeof key === 'string' && PERMISSION_CATALOGUE[key as Permission]?.systemOnly === true;
  };
  if (!grants.some(isSystemOnly)) return undefined;
  const stripped = schema.safeParse({ ...body, grants: grants.filter((g) => !isSystemOnly(g)) });
  return stripped.success ? stripped.data : undefined;
}
const onlySystemOnlyGrants = (body: unknown, schema: typeof roleCreateRequestSchema) =>
  withoutSystemOnly(body, schema) !== undefined;

@ApiTags('roles')
@Controller('roles')
export class RolesController {
  constructor(@Inject(RolesService) private readonly roles: RolesService) {}

  @Post()
  @RequirePermission('role.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createRole',
    summary: 'Create a custom role from scratch or clone one (system roles stay read-only).',
  })
  @ApiBody({ type: RoleCreateRequestDto })
  @ApiCreatedResponse({ type: RoleDto })
  @ApiProblemResponse(
    400,
    `Not a role creation body: unknown permission, unsupported scope for a permission, duplicate permission, bad name (${API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(
    403,
    `Missing role.manage (PERMISSION_DENIED), grants beyond the caller (${ROLE_ERROR_CODES.ROLE_ESCALATION}), or cloning the owner role (${ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE}).`,
  )
  @ApiProblemResponse(
    404,
    `Clone source missing or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(409, `The name is taken (${ROLE_ERROR_CODES.ROLE_NAME_TAKEN}).`)
  @ApiProblemResponse(
    422,
    `The body is otherwise valid but grants a system-only permission, or chat.send wider than chat.view (${ROLE_ERROR_CODES.INVALID_GRANT}).`,
  )
  async create(@Req() req: Request, @Body() body: unknown): Promise<Role> {
    const parsed = roleCreateRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw onlySystemOnlyGrants(body, roleCreateRequestSchema)
        ? new AppException(422, ROLE_ERROR_CODES.INVALID_GRANT)
        : new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    }
    return guarded(this.roles.create(actorOf(req), parsed.data, auditContextOf(req)));
  }

  @Patch(':id')
  @RequirePermission('role.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateRole',
    summary: 'Rename a custom role and/or replace its grants (optimistic `version`).',
  })
  @ApiBody({ type: RoleUpdateRequestDto })
  @ApiOkResponse({ type: RoleDto })
  @ApiProblemResponse(
    400,
    `Malformed id or body, or no field to change (${API_ERROR_CODES.BAD_REQUEST}).`,
  )
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(
    403,
    `Missing role.manage (PERMISSION_DENIED), a system role (${ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE}), or a change beyond the caller for any holder (${ROLE_ERROR_CODES.ROLE_ESCALATION}).`,
  )
  @ApiProblemResponse(
    404,
    `Missing, another tenant's, or a holder out of scope (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(
    409,
    `Stale version (${ROLE_ERROR_CODES.VERSION_CONFLICT}) or name taken (${ROLE_ERROR_CODES.ROLE_NAME_TAKEN}).`,
  )
  @ApiProblemResponse(
    422,
    `System-only permission in grants, or chat.send wider than chat.view (${ROLE_ERROR_CODES.INVALID_GRANT}).`,
  )
  async update(@Req() req: Request, @Param('id') id: string, @Body() body: unknown): Promise<Role> {
    const roleId = uuidParam(id);
    const parsed = roleUpdateRequestSchema.safeParse(body);
    if (!parsed.success) {
      // System-only grants: the service answers 404 / 403 SYSTEM_ROLE_IMMUTABLE first, then 422.
      const stripped = withoutSystemOnly(body, roleUpdateRequestSchema);
      if (stripped === undefined) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
      return guarded(
        this.roles.update(actorOf(req), roleId, stripped, auditContextOf(req), {
          ownerOnlyGrants: true,
        }),
      );
    }
    return guarded(this.roles.update(actorOf(req), roleId, parsed.data, auditContextOf(req)));
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('role.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'deleteRole',
    summary: 'Delete an unused custom role (a second delete of the same id is a 404).',
  })
  @ApiNoContentResponse({ description: 'Deleted; no body.' })
  @ApiProblemResponse(400, `Malformed role id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, `Not signed in (${AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED}).`)
  @ApiProblemResponse(
    403,
    `Missing role.manage (PERMISSION_DENIED) or a system role (${ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE}).`,
  )
  @ApiProblemResponse(
    404,
    `Missing, already deleted or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(409, `Some user still holds the role (${ROLE_ERROR_CODES.ROLE_IN_USE}).`)
  async remove(@Req() req: Request, @Param('id') id: string): Promise<void> {
    await guarded(this.roles.delete(actorOf(req), uuidParam(id), auditContextOf(req)));
  }

  @Get()
  @RequirePermission('role.manage')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: PAGE_LIMIT_MAX, default: PAGE_LIMIT_DEFAULT },
  })
  @ApiOperation({
    operationId: 'listRoles',
    summary: "The tenant's role definitions (system roles flagged), by id.",
  })
  @ApiOkResponse({ type: RoleListDto })
  @ApiProblemResponse(400, `Malformed cursor, limit or query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing role.manage (PERMISSION_DENIED).')
  async list(@Req() req: Request, @Query() query: unknown): Promise<RoleListResponse> {
    const parsed = roleListQuerySchema.safeParse(query ?? {});
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const { tenantId } = actorOf(req);
    return roleListResponseSchema.parse(
      await guarded(withTenant(tenantId, (tx) => listRoles(tx, parsed.data))),
    );
  }

  @Get(':id')
  @RequirePermission('role.manage')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getRole', summary: 'One role definition with its grants.' })
  @ApiOkResponse({ type: RoleDto })
  @ApiProblemResponse(400, `Malformed role id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing role.manage (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Missing or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`)
  async get(@Req() req: Request, @Param('id') id: string): Promise<Role> {
    const roleId = uuidParam(id);
    const { tenantId } = actorOf(req);
    const role = await guarded(withTenant(tenantId, (tx) => findRole(tx, roleId)));
    if (role === undefined) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
    return roleSchema.parse(role);
  }
}
