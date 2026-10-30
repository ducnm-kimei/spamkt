// GET /api/users and GET /api/users/:id (S1-13c; US-TEN-07). user.manage with scope: a staff member
// is visible through at least one covered active-branch assignment (staff-read.repository.ts); an
// out-of-scope, missing or foreign-tenant user is one 404. Memberships outside the scope are only a
// boolean. The staff phone is the full number for every reader of this route. No credential,
// session or token field exists in the projection. Sessions and links keep their S1-09/10 routes.
import { Controller, Get, Header, Param, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  CURSOR_MAX_LENGTH,
  STAFF_PAGE_LIMIT_DEFAULT,
  STAFF_PAGE_LIMIT_MAX,
  STAFF_SEARCH_MAX_LENGTH,
  STAFF_STATUSES,
  type Staff,
  type StaffListResponse,
  staffListQuerySchema,
  staffListResponseSchema,
  staffSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { guarded, uuidParam } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { INVALID_BRANCH_FILTER, parseBranchFilter, scopedNotFound } from '../rbac/scope-sql.js';
import { StaffListDto, StaffDto } from './staff.dto.js';
import { findStaff, listStaff } from './staff-read.repository.js';

const DENIED = 'Missing user.manage (PERMISSION_DENIED).';

function tenantOf(req: Request): string {
  const principal = principalOf(req);
  if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return principal.tenantId;
}

@ApiTags('users')
@Controller('users')
@RequirePermission('user.manage')
export class StaffReadController {
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: [...STAFF_STATUSES] },
  })
  @ApiQuery({ name: 'branchId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'roleId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Name, email or phone; blank means no filter.',
    schema: { type: 'string', maxLength: STAFF_SEARCH_MAX_LENGTH },
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    schema: { type: 'string', minLength: 1, maxLength: CURSOR_MAX_LENGTH },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      type: 'integer',
      minimum: 1,
      maximum: STAFF_PAGE_LIMIT_MAX,
      default: STAFF_PAGE_LIMIT_DEFAULT,
    },
  })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description:
      'UI branch selector: comma-separated ids (or repeated); only narrows, never widens.',
    schema: { type: 'string' },
  })
  @ApiOperation({
    operationId: 'listUsers',
    summary: 'Staff visible through a covered active-branch assignment, newest id first.',
  })
  @ApiOkResponse({ type: StaffListDto })
  @ApiProblemResponse(
    400,
    `Unknown or malformed query (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, DENIED)
  async list(@Req() req: Request, @Query() query: unknown): Promise<StaffListResponse> {
    const raw = { ...((query ?? {}) as Record<string, unknown>) };
    const filter = parseBranchFilter(raw);
    delete raw.branchIds;
    const parsed = staffListQuerySchema.safeParse(raw);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'user.manage', filter);
    const page = await guarded(
      withTenant(tenantOf(req), (tx) => listStaff(tx, access, parsed.data)),
    );
    return staffListResponseSchema.parse(page);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getUser', summary: 'One staff member visible to the reader.' })
  @ApiOkResponse({ type: StaffDto })
  @ApiProblemResponse(400, `Malformed user id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  @ApiProblemResponse(403, DENIED)
  @ApiProblemResponse(
    404,
    `Outside the scope, missing or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  async get(@Req() req: Request, @Param('id') id: string): Promise<Staff> {
    const userId = uuidParam(id);
    const access = scopeAccessOf(req, 'user.manage');
    const found = await guarded(withTenant(tenantOf(req), (tx) => findStaff(tx, access, userId)));
    if (found === undefined) throw scopedNotFound();
    return staffSchema.parse(found);
  }
}
