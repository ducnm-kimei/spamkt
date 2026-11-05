// S2-12; US-CH-06/07; Q-24 (a); invariants 2, 7: bounded scoped lists, so out-of-scope or
// other-tenant accounts are absent (never 404); the guard answers 403 before any read; no-store.
// branchIds is parsed before the strict query schema; /status widens chat.view `assigned` to the
// branches through chatViewBranchScope (service). Never the Zalo ID, session, limits or a phone.
import { Controller, Get, Header, Inject, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  AUTH_ERROR_CODES,
  CHANNEL_AVAILABILITIES,
  CHANNEL_HEALTH_LIST_DEFAULT_LIMIT,
  CHANNEL_HEALTH_LIST_MAX_LIMIT,
  SESSION_STATES,
  type ChannelHealthItem,
  type ChannelHealthList,
  type ChannelStatusItem,
  type ChannelStatusList,
  type ChannelHealthQuery,
  channelHealthListSchema,
  channelStatusListSchema,
} from '@spamkt/shared';
import type { Request } from 'express';
import { AppException } from '../../platform/errors/problem.filter.js';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { principalOf } from '../auth/auth.guard.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { INVALID_BRANCH_FILTER, parseBranchFilter } from '../rbac/scope-sql.js';
import { ChannelHealthService } from './channel-health.service.js';

class ChannelHealthItemDto implements ChannelHealthItem {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ minLength: 1 }) branchName!: string;
  @ApiProperty({ type: String, nullable: true, minLength: 1, maxLength: 200 }) displayName!:
    string | null;
  @ApiProperty({ enum: [...SESSION_STATES] }) sessionState!: ChannelHealthItem['sessionState'];
  @ApiProperty({ type: String, nullable: true, pattern: '^[a-z0-9_]{1,64}$' }) statusReason!:
    string | null;
  @ApiProperty({ format: 'date-time' }) statusChangedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) lastEventAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) lastProbeAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) lastConnectedAt!:
    string | null;
  @ApiProperty({ type: 'integer', minimum: 0 }) drops24h!: number;
  @ApiProperty({ type: Boolean }) unconfirmed!: boolean;
}
class ChannelHealthListDto implements ChannelHealthList {
  @ApiProperty({ type: [ChannelHealthItemDto], maxItems: CHANNEL_HEALTH_LIST_MAX_LIMIT })
  items!: ChannelHealthItemDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
  @ApiProperty({ format: 'date-time' }) asOf!: string;
}
class ChannelStatusItemDto implements ChannelStatusItem {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ minLength: 1 }) branchName!: string;
  @ApiProperty({ enum: [...CHANNEL_AVAILABILITIES] }) status!: ChannelStatusItem['status'];
}
class ChannelStatusListDto implements ChannelStatusList {
  @ApiProperty({ type: [ChannelStatusItemDto], maxItems: CHANNEL_HEALTH_LIST_MAX_LIMIT })
  items!: ChannelStatusItemDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
  @ApiProperty({ format: 'date-time' }) asOf!: string;
}
export const CHANNEL_HEALTH_MODELS = {
  ChannelHealthItemDto,
  ChannelHealthListDto,
  ChannelStatusItemDto,
  ChannelStatusListDto,
};

function actorOf(req: Request) {
  const principal = principalOf(req);
  if (principal === undefined) throw new AppException(401, AUTH_ERROR_CODES.AUTH_UNAUTHENTICATED);
  return { tenantId: principal.tenantId, userId: principal.userId };
}
function queryOf(query: unknown) {
  const raw: Record<string, unknown> = { ...(query && typeof query === 'object' ? query : {}) };
  const filter = parseBranchFilter(raw);
  delete raw.branchIds;
  return { raw, filter };
}

@ApiTags('channel-accounts')
@Controller('channel-accounts')
export class ChannelHealthController {
  constructor(@Inject(ChannelHealthService) private readonly health: ChannelHealthService) {}

  @Get('health')
  @RequirePermission('channel.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getChannelAccountHealth',
    summary: 'List scoped channel account health.',
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      type: 'integer',
      minimum: 1,
      maximum: CHANNEL_HEALTH_LIST_MAX_LIMIT,
      default: CHANNEL_HEALTH_LIST_DEFAULT_LIMIT,
    },
  })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    schema: { type: 'string', description: 'Comma-separated UUIDs or all.' },
  })
  @ApiOkResponse({ type: ChannelHealthListDto })
  @ApiProblemResponse(
    400,
    `Invalid query (${API_ERROR_CODES.BAD_REQUEST}, ${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing channel.view (PERMISSION_DENIED).')
  async healthList(@Req() req: Request, @Query() query: unknown): Promise<ChannelHealthList> {
    const { raw, filter } = queryOf(query);
    const access = scopeAccessOf(req, 'channel.view', filter);
    return channelHealthListSchema.parse(
      await guarded(this.health.health(actorOf(req).tenantId, access, raw as ChannelHealthQuery)),
    );
  }

  @Get('status')
  @RequirePermission('chat.view')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getChannelAccountStatus',
    summary: 'List scoped channel availability.',
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      type: 'integer',
      minimum: 1,
      maximum: CHANNEL_HEALTH_LIST_MAX_LIMIT,
      default: CHANNEL_HEALTH_LIST_DEFAULT_LIMIT,
    },
  })
  @ApiQuery({
    name: 'branchIds',
    required: false,
    schema: { type: 'string', description: 'Comma-separated UUIDs or all.' },
  })
  @ApiOkResponse({ type: ChannelStatusListDto })
  @ApiProblemResponse(
    400,
    `Invalid query (${API_ERROR_CODES.BAD_REQUEST}, ${INVALID_BRANCH_FILTER}).`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing chat.view (PERMISSION_DENIED).')
  async statusList(@Req() req: Request, @Query() query: unknown): Promise<ChannelStatusList> {
    const actor = actorOf(req);
    const { raw, filter } = queryOf(query);
    const access = scopeAccessOf(req, 'chat.view', filter);
    return channelStatusListSchema.parse(
      await guarded(
        this.health.status(actor.tenantId, actor.userId, access, raw as ChannelHealthQuery),
      ),
    );
  }
}
