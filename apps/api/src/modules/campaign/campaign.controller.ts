// S6-08a: campaign drafts (create, list, detail), no-store; the service rechecks grants, plan and
// scope in withTenant. Reading needs campaign.create or campaign.approve, checked by the service.
import {
  applyDecorators,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { CampaignService } from './campaign.service.js';

const STATUS = { type: String, enum: [...shared.CAMPAIGN_STATUSES] };
const OBJECT = { type: 'object', additionalProperties: true, nullable: true } as const;
const uuidOrNull = { type: String, format: 'uuid', nullable: true } as const;
const timeOrNull = { type: String, format: 'date-time', nullable: true } as const;
export class CreateCampaignBodyDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 120 }) name!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ format: 'uuid' }) segmentId!: string;
  @ApiProperty({ type: String, maxLength: 4000 }) template!: string;
  @ApiProperty(timeOrNull) startsAt!: string | null;
  @ApiPropertyOptional({ type: String, maxLength: 40, enum: ['broadcast'] }) kind?: string;
}
export class CampaignDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiProperty({ type: String, enum: ['broadcast'] }) kind!: string;
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty(STATUS) status!: string;
  @ApiProperty({ format: 'uuid' }) segmentId!: string;
  @ApiProperty({ type: String }) template!: string;
  @ApiProperty(OBJECT) filterSnapshot!: Record<string, unknown> | null;
  @ApiProperty({ type: 'integer', nullable: true }) filterVersion!: number | null;
  @ApiProperty(OBJECT) rulesSnapshot!: Record<string, unknown> | null;
  @ApiProperty(timeOrNull) startsAt!: string | null;
  @ApiProperty({ format: 'uuid' }) createdBy!: string;
  @ApiProperty(uuidOrNull) approvedBy!: string | null;
  @ApiProperty(timeOrNull) approvedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) rejectionReason!: string | null;
  @ApiProperty(uuidOrNull) pausedBy!: string | null;
  @ApiProperty({ type: String, enum: [...shared.CAMPAIGN_PAUSE_REASONS], nullable: true })
  pauseReason!: string | null;
  @ApiProperty(timeOrNull) pausedAt!: string | null;
  @ApiProperty({ type: Boolean }) editedSinceApproval!: boolean;
  @ApiProperty(timeOrNull) completedAt!: string | null;
  @ApiProperty(timeOrNull) cancelledAt!: string | null;
  @ApiProperty({ type: 'integer' }) version!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class CampaignListDto {
  @ApiProperty({ type: [CampaignDto] }) items!: CampaignDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
const problems = () =>
  applyDecorators(
    ApiProblemResponse(400, 'Invalid body or query (BAD_REQUEST).'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(
      403,
      'Missing campaign.create or campaign.approve (PERMISSION_DENIED) or plan without campaign (CAMPAIGN_DISABLED).',
    ),
    ApiProblemResponse(
      404,
      'Campaign, branch or segment outside scope, missing, inactive or in another tenant (NOT_FOUND).',
    ),
    ApiProblemResponse(409, 'Too many recipient candidates (CAMPAIGN_LIMIT_REACHED).'),
    ApiProblemResponse(
      422,
      'Invalid template (TEMPLATE_INVALID), start outside the send window (OUTSIDE_SEND_WINDOW), kind other than broadcast (CAMPAIGN_KIND_UNAVAILABLE) or Zalo account not active at the branch (CAMPAIGN_CHANNEL_UNAVAILABLE).',
    ),
  );
const KEY = 'campaign.create';

@ApiTags('campaign')
@Controller('campaigns')
export class CampaignController {
  constructor(@Inject(CampaignService) private readonly svc: CampaignService) {}

  @Get()
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listCampaigns', summary: 'List campaigns in scope, newest first.' })
  @ApiQuery({ name: 'status', required: false, ...STATUS })
  @ApiQuery({ name: 'branchId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50 },
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiOkResponse({ type: CampaignListDto })
  @problems()
  async list(@Req() req: Request, @Query() query: unknown): Promise<CampaignListDto> {
    return guarded(this.svc.list(actorOf(req), query));
  }

  @Post()
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createCampaign', summary: 'Create a broadcast campaign draft.' })
  @ApiBody({ type: CreateCampaignBodyDto })
  @ApiCreatedResponse({ type: CampaignDto })
  @problems()
  async create(@Req() req: Request): Promise<CampaignDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Get(':id')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getCampaign', summary: 'Read one campaign in scope.' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: CampaignDto })
  @problems()
  async get(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    return guarded(this.svc.get(actorOf(req), id));
  }
}
