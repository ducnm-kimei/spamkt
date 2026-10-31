// GET /api/roles and GET /api/roles/:id (S1-14b; US-TEN-15). Role definitions are tenant-wide and
// readable with role.manage; they never carry assignees or member counts. Another tenant's or an
// unknown role is a 404 (RLS). Malformed cursor, limit, unknown query key or id: 400.
import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  type Role,
  type RoleListResponse,
  roleListQuerySchema,
  roleListResponseSchema,
  roleSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, guarded, uuidParam } from '../auth/me-sessions.controller.js';
import { findRole, listRoles } from './roles.repository.js';
import { RoleDto, RoleListDto } from './roles.dto.js';

@ApiTags('roles')
@Controller('roles')
export class RolesController {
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
