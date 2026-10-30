// /api/branches (S1-12c; US-TEN-09). Reads are @Authenticated with membership coverage (the
// catalogue has no branch.view); PATCH needs tenant.settings (scope all). Out-of-scope, missing and
// foreign-tenant branches are one 404.
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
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
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  BRANCH_ERROR_CODES,
  BRANCH_LIST_DEFAULT_LIMIT,
  BRANCH_LIST_MAX_LIMIT,
  BRANCH_STATUS_FILTERS,
  type Branch,
  type BranchList,
  branchListSchema,
  branchCreateRequestSchema,
  branchSchema,
  branchUpdateRequestSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { auditContextOf, guarded, uuidParam } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { INVALID_BRANCH_FILTER, parseBranchFilter } from '../rbac/scope-sql.js';
import { BranchService } from './branch.service.js';

class BranchDto implements Branch {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ minLength: 1 })
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  address!: string | null;

  @ApiProperty({ type: String, nullable: true, example: '+842838123456', description: 'E.164.' })
  phone!: string | null;

  @ApiProperty({ enum: ['active', 'archived'] })
  status!: 'active' | 'archived';
}

class BranchListDto implements BranchList {
  @ApiProperty({ type: [BranchDto], maxItems: BRANCH_LIST_MAX_LIMIT })
  items!: BranchDto[];

  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'Next `cursor`.' })
  nextCursor!: string | null;
}

class BranchUpdateDto {
  @ApiProperty({
    required: false,
    minLength: 1,
    maxLength: 120,
    description: 'Unique among active branches, case-insensitive.',
  })
  name?: string;

  @ApiProperty({ required: false, type: String, nullable: true, minLength: 1, maxLength: 300 })
  address?: string | null;

  @ApiProperty({
    required: false,
    type: String,
    nullable: true,
    pattern: '^\\+[1-9][0-9]{6,14}$',
    description: 'E.164, null clears.',
  })
  phone?: string | null;
}

class BranchCreateDto {
  @ApiProperty({ minLength: 1, maxLength: 120, description: 'Unique among active branches.' })
  name!: string;

  @ApiProperty({ required: false, type: String, nullable: true, minLength: 1, maxLength: 300 })
  address?: string | null;

  @ApiProperty({
    required: false,
    type: String,
    nullable: true,
    pattern: '^\\+[1-9][0-9]{6,14}$',
    description: 'E.164.',
  })
  phone?: string | null;
}

/** Swagger classes of this controller, checked against the zod contracts by the tests. */
export const BRANCH_MODELS = { BranchDto, BranchListDto, BranchUpdateDto, BranchCreateDto };

function actorOf(req: Request) {
  const principal = principalOf(req);
  if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return { tenantId: principal.tenantId, userId: principal.userId };
}

@ApiTags('branches')
@Controller('branches')
export class BranchController {
  constructor(@Inject(BranchService) private readonly branches: BranchService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      type: 'integer',
      minimum: 1,
      maximum: BRANCH_LIST_MAX_LIMIT,
      default: BRANCH_LIST_DEFAULT_LIMIT,
    },
  })
  @ApiQuery({
    name: 'status',
    required: false,
    schema: { type: 'string', enum: [...BRANCH_STATUS_FILTERS], default: 'active' },
  })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    description: 'Comma-separated branch ids (or repeated); only narrows the covered branches.',
    schema: { type: 'string' },
  })
  @ApiOperation({
    operationId: 'listBranches',
    summary: 'Branches the caller covers through their memberships, by id.',
  })
  @ApiOkResponse({ type: BranchListDto })
  @ApiProblemResponse(
    400,
    `Malformed cursor, limit or status (${API_ERROR_CODES.BAD_REQUEST}), or malformed branchIds (${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Not signed in (AUTH_UNAUTHENTICATED).')
  async list(@Req() req: Request, @Query() query: unknown): Promise<BranchList> {
    const filter = parseBranchFilter((query ?? {}) as Record<string, unknown>);
    const { branchIds: _ignored, ...rest } = (query ?? {}) as Record<string, unknown>;
    void _ignored;
    return branchListSchema.parse(await guarded(this.branches.list(actorOf(req), rest, filter)));
  }

  @Get(':id')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getBranch', summary: 'One covered branch.' })
  @ApiOkResponse({ type: BranchDto })
  @ApiProblemResponse(
    404,
    `Outside the caller's coverage, missing or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  async get(@Req() req: Request, @Param('id') id: string): Promise<Branch> {
    return branchSchema.parse(await guarded(this.branches.get(actorOf(req), uuidParam(id))));
  }

  @Patch(':id')
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateBranch',
    summary: 'Edit name, address and/or phone of a branch (only the keys sent).',
  })
  @ApiBody({ type: BranchUpdateDto })
  @ApiOkResponse({ type: BranchDto })
  @ApiProblemResponse(400, `Unknown, invalid or empty body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  @ApiProblemResponse(
    404,
    `Outside the scope, missing or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(
    409,
    `An active branch already has this name (${BRANCH_ERROR_CODES.BRANCH_NAME_TAKEN}), or the branch is archived (${BRANCH_ERROR_CODES.BRANCH_ARCHIVED}).`,
  )
  async update(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<Branch> {
    const branchId = uuidParam(id);
    const parsed = branchUpdateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    const access = scopeAccessOf(req, 'tenant.settings');
    return branchSchema.parse(
      await guarded(
        this.branches.update(actorOf(req), access, branchId, parsed.data, auditContextOf(req)),
      ),
    );
  }

  @Post()
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createBranch',
    summary: 'Create an active branch within the plan quota.',
  })
  @ApiBody({ type: BranchCreateDto })
  @ApiCreatedResponse({ type: BranchDto })
  @ApiProblemResponse(400, `Unknown or invalid body (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  @ApiProblemResponse(
    409,
    `Name taken (${BRANCH_ERROR_CODES.BRANCH_NAME_TAKEN}), quota used up (${BRANCH_ERROR_CODES.BRANCH_QUOTA_EXCEEDED}) or no subscription (${BRANCH_ERROR_CODES.BRANCH_SUBSCRIPTION_MISSING}).`,
  )
  async create(@Req() req: Request, @Body() body: unknown): Promise<Branch> {
    const parsed = branchCreateRequestSchema.safeParse(body);
    if (!parsed.success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
    return branchSchema.parse(
      await guarded(this.branches.create(actorOf(req), parsed.data, auditContextOf(req))),
    );
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('tenant.settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'archiveBranch',
    summary: 'Archive an active branch (idempotent; assignments and history are kept).',
  })
  @ApiOkResponse({ type: BranchDto })
  @ApiProblemResponse(400, `Malformed branch id (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(403, 'Missing tenant.settings (PERMISSION_DENIED).')
  @ApiProblemResponse(
    404,
    `Outside the scope, missing or of another tenant (${API_ERROR_CODES.NOT_FOUND}).`,
  )
  @ApiProblemResponse(
    409,
    `The last active branch cannot be archived (${BRANCH_ERROR_CODES.BRANCH_LAST_ACTIVE}).`,
  )
  async archive(@Req() req: Request, @Param('id') id: string): Promise<Branch> {
    const branchId = uuidParam(id);
    const access = scopeAccessOf(req, 'tenant.settings');
    return branchSchema.parse(
      await guarded(this.branches.archive(actorOf(req), access, branchId, auditContextOf(req))),
    );
  }
}
