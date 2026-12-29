// S6-07a: scoped segment CRUD, no-store; the service rechecks grants, plan and scope in withTenant.
import {
  applyDecorators,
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
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { SegmentPreviewService } from './segment-preview.service.js';
import { SegmentService } from './segment.service.js';

const STATUS = { enum: [...shared.SEGMENT_API_STATUSES] };
const FILTER = { type: 'object', additionalProperties: true } as const;
export class CreateSegmentBodyDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 120 }) name!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) branchId!: string | null;
  @ApiProperty({ type: 'integer', enum: [1, 2] }) filterVersion!: 1 | 2;
  @ApiProperty(FILTER) filter!: Record<string, unknown>;
}
export class PatchSegmentBodyDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 2147483647 }) version!: number;
  @ApiProperty({ type: String, minLength: 1, maxLength: 120, required: false }) name?: string;
  @ApiProperty({ type: 'integer', enum: [1, 2], required: false }) filterVersion?: 1 | 2;
  @ApiPropertyOptional(FILTER) filter?: Record<string, unknown>;
  @ApiProperty({ ...STATUS, required: false }) status?: 'active' | 'archived';
}
export class SegmentDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) branchId!: string | null;
  @ApiProperty() name!: string;
  @ApiProperty({ type: 'integer' }) filterVersion!: number;
  @ApiProperty(FILTER) filter!: Record<string, unknown>;
  @ApiProperty(STATUS) status!: 'active' | 'archived';
  @ApiProperty({ type: 'integer' }) version!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class SegmentListDto {
  @ApiProperty({ type: [SegmentDto] }) items!: SegmentDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
/** Broadcast choices that lift a protection; all false keeps every one. */
export class CampaignAudienceOptionsDto implements shared.CampaignAudienceOptions {
  @ApiProperty({
    type: Boolean,
    description: 'Also customers without a conversation, when their Zalo on the account is known.',
  })
  messageFirst!: boolean;
  @ApiProperty({ type: Boolean, description: 'Also customers with a new or open conversation.' })
  includeOpenConversations!: boolean;
  @ApiProperty({ type: Boolean, description: 'Also customers in contact in the last 24 hours.' })
  includeRecentContacts!: boolean;
  @ApiProperty({
    type: Boolean,
    description: 'With messageFirst: also customers known only by phone, looked up 25 an hour.',
  })
  lookupUnknown!: boolean;
}
export class SegmentPreviewBodyDto {
  @ApiProperty({ format: 'uuid' }) channelAccountId!: string;
  @ApiPropertyOptional({ type: String, format: 'uuid' }) segmentId?: string;
  @ApiPropertyOptional({ type: 'integer', enum: [1, 2] }) filterVersion?: 1 | 2;
  @ApiPropertyOptional(FILTER) filter?: Record<string, unknown>;
  @ApiPropertyOptional({ type: CampaignAudienceOptionsDto })
  audienceOptions?: CampaignAudienceOptionsDto;
}
export class SegmentPreviewExclusionDto {
  @ApiProperty({ enum: [...shared.SEGMENT_PREVIEW_REASONS] }) reason!: string;
  @ApiProperty({ type: 'integer' }) count!: number;
}
export class SegmentPreviewSampleDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
  @ApiProperty() greetingName!: string;
  @ApiProperty({ type: String, nullable: true }) phone!: string | null;
}
export class SegmentPreviewResponseDto {
  @ApiProperty({ type: 'integer' }) total!: number;
  @ApiProperty({ type: 'integer' }) includedAdded!: number;
  @ApiProperty({ type: 'integer' }) excludedRemoved!: number;
  @ApiProperty({ type: 'integer' }) remaining!: number;
  @ApiProperty({ type: 'integer' }) afterExclusions!: number;
  @ApiProperty({ type: [SegmentPreviewExclusionDto] }) exclusions!: SegmentPreviewExclusionDto[];
  @ApiProperty({ type: [String], enum: ['frequency_cap'] }) notEvaluated!: 'frequency_cap'[];
  @ApiProperty({ type: [SegmentPreviewSampleDto], nullable: true })
  sample!: SegmentPreviewSampleDto[] | null;
}
const problems = () =>
  applyDecorators(
    ApiProblemResponse(400, 'Invalid body, query or filter (BAD_REQUEST).'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(
      403,
      'Missing campaign.create (PERMISSION_DENIED) or plan without campaign (CAMPAIGN_DISABLED).',
    ),
    ApiProblemResponse(
      404,
      'Branch or segment outside scope, missing, inactive or in another tenant (NOT_FOUND).',
    ),
    ApiProblemResponse(
      409,
      'Stale version (VERSION_CONFLICT), active name taken (SEGMENT_NAME_TAKEN) or used by a scheduled or running campaign (SEGMENT_IN_USE).',
    ),
  );
const KEY = 'campaign.create';
const idParam = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;

@ApiTags('campaign')
@Controller('segments')
export class SegmentController {
  constructor(
    @Inject(SegmentService) private readonly svc: SegmentService,
    @Inject(SegmentPreviewService) private readonly previewSvc: SegmentPreviewService,
  ) {}

  @Get()
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'listSegments', summary: 'List segments in scope.' })
  @ApiQuery({ name: 'status', required: false, ...STATUS })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50 },
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiOkResponse({ type: SegmentListDto })
  @problems()
  async list(@Req() req: Request, @Query() query: unknown): Promise<SegmentListDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.list(actorOf(req), query));
  }

  @Post()
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'createSegment', summary: 'Create a segment.' })
  @ApiBody({ type: CreateSegmentBodyDto })
  @ApiCreatedResponse({ type: SegmentDto })
  @problems()
  async create(@Req() req: Request): Promise<SegmentDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Post('preview')
  @HttpCode(200)
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'previewSegment',
    summary: 'Count a segment after the safety exclusions; masked sample only with customer.view.',
  })
  @ApiBody({ type: SegmentPreviewBodyDto })
  @ApiOkResponse({ type: SegmentPreviewResponseDto })
  @problems()
  async preview(@Req() req: Request): Promise<SegmentPreviewResponseDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.previewSvc.preview(actorOf(req), req.body as unknown));
  }

  @Get(':id')
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ operationId: 'getSegment', summary: 'Read one segment in scope.' })
  @ApiParam(idParam)
  @ApiOkResponse({ type: SegmentDto })
  @problems()
  async get(@Req() req: Request, @Param('id') id: string): Promise<SegmentDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.get(actorOf(req), id));
  }

  @Patch(':id')
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'patchSegment',
    summary: 'Edit, archive or restore a segment using its version; no change keeps the version.',
  })
  @ApiParam(idParam)
  @ApiBody({ type: PatchSegmentBodyDto })
  @ApiOkResponse({ type: SegmentDto })
  @problems()
  async patch(@Req() req: Request, @Param('id') id: string): Promise<SegmentDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.patch(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
}
