// Super Admin channel health API (S2-18c; US-ADM-07; Q-25 (b); CLAUDE.md invariants 1 (exception
// 3), 2, 3, 7, 8). GET /api/platform/channel-health and GET /api/platform/channel-health/tenants/:id,
// served only on the raw PLATFORM_HOST by AuthGuard + PlatformGuard (404 elsewhere); both routes are
// @Platform(). There is no write route: the Super Admin never connects, rescans or removes a Zalo
// account (only the tenant's owner does). Strict query (400), no body, no audit row (viewing touches
// no personal data). A malformed or unknown tenant id is the 404 of GET /platform/tenants/:id.
import { Controller, Get, Header, Inject, Param, Query } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import {
  API_ERROR_CODES,
  CHANNEL_HEALTH_LIST_DEFAULT_LIMIT,
  CHANNEL_HEALTH_LIST_MAX_LIMIT,
  CHANNEL_KINDS,
  PLATFORM_CHANNEL_HEALTH_FILTERS,
  type PlatformChannelHealthAccount,
  type PlatformChannelHealthList,
  platformChannelHealthQuerySchema,
  type PlatformChannelHealthTenant,
  type PlatformChannelHealthTenantDetail,
  platformChannelHealthTenantQuerySchema,
  SESSION_STATES,
  TENANT_SEARCH_MAX_LENGTH,
  TENANT_STATUSES,
} from '@spamkt/shared';
import { z } from 'zod';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { guarded } from '../../../platform/http/request.js';
import { ApiProblemResponse } from '../../../platform/openapi/dto.js';
import { Platform } from '../auth/platform.decorator.js';
import { PlatformChannelHealthService } from './channel-health.service.js';

type State = (typeof SESSION_STATES)[number];
const count = { type: 'integer', minimum: 0 } as const;
const instant = { type: String, format: 'date-time', nullable: true } as const;

class PlatformChannelStateCountsDto implements Record<State, number> {
  @ApiProperty(count) qr_required!: number;
  @ApiProperty(count) connecting!: number;
  @ApiProperty(count) connected!: number;
  @ApiProperty(count) disconnected!: number;
  @ApiProperty(count) taken_over!: number;
  @ApiProperty(count) blocked!: number;
}
class PlatformChannelHealthOverviewDto {
  @ApiProperty({ ...count, description: 'Accounts of the whole platform.' }) total!: number;
  @ApiProperty({ type: PlatformChannelStateCountsDto }) byState!: PlatformChannelStateCountsDto;
  @ApiProperty({ ...count, description: 'Drops from connected in (asOf - 24 h, asOf].' })
  drops24h!: number;
  @ApiProperty({ ...count, description: 'Connected, but no answered probe for 3 minutes.' })
  unconfirmed!: number;
}
class PlatformChannelHealthTenantDto implements PlatformChannelHealthTenant {
  @ApiProperty({ format: 'uuid' }) tenantId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ maxLength: 64 }) slug!: string;
  @ApiProperty({ enum: TENANT_STATUSES }) status!: PlatformChannelHealthTenant['status'];
  @ApiProperty(count) accounts!: number;
  @ApiProperty({ type: PlatformChannelStateCountsDto }) byState!: PlatformChannelStateCountsDto;
  @ApiProperty(count) unconfirmed!: number;
  @ApiProperty(count) drops24h!: number;
  @ApiProperty(instant) lastEventNewest!: string | null;
  @ApiProperty(instant) lastEventOldest!: string | null;
}
class PlatformChannelHealthListDto implements PlatformChannelHealthList {
  @ApiProperty({ format: 'date-time' }) asOf!: string;
  @ApiProperty({ type: PlatformChannelHealthOverviewDto })
  overview!: PlatformChannelHealthOverviewDto;
  @ApiProperty({ type: [PlatformChannelHealthTenantDto], maxItems: CHANNEL_HEALTH_LIST_MAX_LIMIT })
  items!: PlatformChannelHealthTenantDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'A tenant id.' })
  nextCursor!: string | null;
}
class PlatformChannelHealthAccountDto implements PlatformChannelHealthAccount {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ enum: CHANNEL_KINDS }) kind!: PlatformChannelHealthAccount['kind'];
  @ApiProperty({ enum: SESSION_STATES }) sessionState!: State;
  @ApiProperty({ type: String, nullable: true, pattern: '^[a-z0-9_]{1,64}$' })
  statusReason!: string | null;
  @ApiProperty({ type: 'integer', nullable: true, minimum: 1000, maximum: 4999 })
  closeCode!: number | null;
  @ApiProperty({ format: 'date-time' }) statusChangedAt!: string;
  @ApiProperty({ ...instant, description: 'Copied when it advanced by 60 s or more.' })
  lastEventAt!: string | null;
  @ApiProperty(instant) lastProbeAt!: string | null;
  @ApiProperty() unconfirmed!: boolean;
  @ApiProperty(count) drops24h!: number;
}
class PlatformChannelHealthTenantRefDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ maxLength: 64 }) slug!: string;
  @ApiProperty({ enum: TENANT_STATUSES }) status!: PlatformChannelHealthTenant['status'];
}
class PlatformChannelHealthTenantDetailDto implements PlatformChannelHealthTenantDetail {
  @ApiProperty({ format: 'date-time' }) asOf!: string;
  @ApiProperty({ type: PlatformChannelHealthTenantRefDto })
  tenant!: PlatformChannelHealthTenantRefDto;
  @ApiProperty({ type: [PlatformChannelHealthAccountDto], maxItems: CHANNEL_HEALTH_LIST_MAX_LIMIT })
  items!: PlatformChannelHealthAccountDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true, description: 'An account id.' })
  nextCursor!: string | null;
}

/** Swagger classes of this controller (component names checked by the OpenAPI tests). */
export const PLATFORM_CHANNEL_HEALTH_MODELS = {
  PlatformChannelStateCountsDto,
  PlatformChannelHealthOverviewDto,
  PlatformChannelHealthTenantDto,
  PlatformChannelHealthListDto,
  PlatformChannelHealthAccountDto,
  PlatformChannelHealthTenantRefDto,
  PlatformChannelHealthTenantDetailDto,
};

const bad = () => new AppException(400, API_ERROR_CODES.BAD_REQUEST);
const uuid = z.uuid();
/** A malformed id names no tenant: the same 404 as an unknown one (D5). */
const tenantIdParam = (id: string): string => {
  if (!uuid.safeParse(id).success) throw new AppException(404, API_ERROR_CODES.NOT_FOUND);
  return id.toLowerCase();
};
const CURSOR = { name: 'cursor', required: false, schema: { type: 'string', format: 'uuid' } };
const LIMIT = {
  name: 'limit',
  required: false,
  schema: {
    type: 'integer',
    minimum: 1,
    maximum: CHANNEL_HEALTH_LIST_MAX_LIMIT,
    default: CHANNEL_HEALTH_LIST_DEFAULT_LIMIT,
  },
};

@ApiTags('platform')
@Controller('platform/channel-health')
@Platform()
export class PlatformChannelHealthController {
  constructor(
    @Inject(PlatformChannelHealthService) private readonly health: PlatformChannelHealthService,
  ) {}

  @Get()
  @Platform()
  @Header('Cache-Control', 'no-store')
  @ApiQuery(CURSOR)
  @ApiQuery(LIMIT)
  @ApiQuery({
    name: 'q',
    required: false,
    description: `Tenant name or slug contains this text (1 to ${TENANT_SEARCH_MAX_LENGTH} characters).`,
    schema: { type: 'string', minLength: 1, maxLength: TENANT_SEARCH_MAX_LENGTH },
  })
  @ApiQuery({
    name: 'filter',
    required: false,
    description: 'unhealthy: a tenant with an account not connected, or connected but unconfirmed.',
    schema: { type: 'string', enum: [...PLATFORM_CHANNEL_HEALTH_FILTERS], default: 'unhealthy' },
  })
  @ApiOperation({
    operationId: 'platformListChannelHealth',
    summary: 'Zalo session health of the whole platform and per tenant, newest tenant first.',
  })
  @ApiOkResponse({ type: PlatformChannelHealthListDto })
  @ApiProblemResponse(400, `Malformed query (${API_ERROR_CODES.BAD_REQUEST}).`)
  list(@Query() query: unknown): Promise<PlatformChannelHealthList> {
    const parsed = platformChannelHealthQuerySchema.safeParse(query);
    if (!parsed.success) throw bad();
    return guarded(this.health.list(parsed.data));
  }

  @Get('tenants/:id')
  @Platform()
  @Header('Cache-Control', 'no-store')
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery(CURSOR)
  @ApiQuery(LIMIT)
  @ApiOperation({
    operationId: 'platformGetTenantChannelHealth',
    summary: 'Zalo session health of one tenant’s accounts, in id order.',
  })
  @ApiOkResponse({ type: PlatformChannelHealthTenantDetailDto })
  @ApiProblemResponse(400, `Malformed query (${API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(404, `Unknown or malformed tenant id (${API_ERROR_CODES.NOT_FOUND}).`)
  tenant(
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<PlatformChannelHealthTenantDetail> {
    const tenantId = tenantIdParam(id);
    const parsed = platformChannelHealthTenantQuerySchema.safeParse(query);
    if (!parsed.success) throw bad();
    return guarded(this.health.tenant(tenantId, parsed.data));
  }
}
