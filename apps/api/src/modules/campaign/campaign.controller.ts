// S6-08a/b/c/d: campaign drafts (create, list, detail), edit/submit/pause/cancel,
// approve/reject/schedule/resume, recipients and history, no-store; the services recheck grants, plan and scope in
// withTenant. Reading, pausing, cancelling and resuming need campaign.create or campaign.approve,
// checked by the service.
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
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  type ApiPropertyOptions,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request, Response } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { Authenticated, RequirePermission } from '../../platform/security/route-access.js';
import { SameOriginBodyType } from '../../platform/security/same-origin.guard.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { readReplyImageBody } from '../chat/send/image-upload.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { CampaignEligibilityService } from './campaign-eligibility.service.js';
import { CampaignRecipientsService } from './campaign-recipients.service.js';
import { CampaignTransitionService } from './campaign-transition.service.js';
import { CampaignService } from './campaign.service.js';
import { CampaignAudienceOptionsDto, SegmentPreviewSampleDto } from './segment.controller.js';

const STATUS = { type: String, enum: [...shared.CAMPAIGN_STATUSES] };
const KIND = { type: String, enum: ['broadcast', 'event', 'drip', 'reactivation'] };
const OBJECT = { type: 'object', additionalProperties: true, nullable: true } as const;
const uuidOrNull = { type: String, format: 'uuid', nullable: true } as const;
const timeOrNull = { type: String, format: 'date-time', nullable: true } as const;
const TRIGGER_TYPES = [
  'appointment_completed',
  'birthday',
  'new_customer',
  'segment_entry',
  'reactivation',
  'package_expiring',
];
/** S7-06c: one object per trigger type; each type accepts only its own parameters. */
export class CampaignTriggerInputDto {
  @ApiProperty({ type: String, enum: TRIGGER_TYPES }) type!: string;
  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string', format: 'uuid' },
    minItems: 1,
    maxItems: 50,
    nullable: true,
    description: 'appointment_completed: services enabled at the branch; null = every service.',
  })
  serviceIds?: string[] | null;
  @ApiPropertyOptional({
    type: 'integer',
    minimum: 60,
    maximum: 43200,
    description: 'appointment_completed 60-43200, new_customer 60-10080.',
  })
  delayMinutes?: number;
  @ApiPropertyOptional({
    type: 'integer',
    minimum: 30,
    maximum: 365,
    description: 'reactivation only; 60 when omitted.',
  })
  inactiveDays?: number;
  @ApiPropertyOptional({ type: 'integer', enum: [7, 1], description: 'package_expiring only.' })
  daysBefore?: number;
}
export class CampaignStepInputDto {
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 60 }) delayDays!: number;
  @ApiProperty({ type: String, minLength: 1, maxLength: 1000 }) template!: string;
}
const TRIGGER_INPUT = { type: CampaignTriggerInputDto } as const;
const STEPS_INPUT: ApiPropertyOptions = {
  type: CampaignStepInputDto,
  isArray: true,
  minItems: 1,
  maxItems: 5,
  description: 'drip 2-5 steps; event and reactivation exactly 1 step with delayDays 0.',
};
const ENDS_AT = {
  type: String,
  format: 'date-time',
  description: 'Required for continuous kinds: after activation, at most 90 days from it.',
} as const;
/** Broadcast (kind omitted or broadcast: segmentId, template, startsAt) or continuous (event,
 * drip, reactivation: trigger, steps, endsAt, optional segmentId, no start time). */
export class CreateCampaignBodyDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 120 }) name!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Single sending account (legacy form); exactly one of this or channelAccountIds.',
  })
  channelAccountId?: string;
  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string', format: 'uuid' },
    minItems: 1,
    maxItems: shared.CAMPAIGN_LIMITS.channelAccountsPerCampaign,
    uniqueItems: true,
    description:
      'Sending accounts, the first is the primary. Each must be active and linked to an active ' +
      'branch in the caller campaign.create scope, else 422 CAMPAIGN_CHANNEL_UNAVAILABLE.',
  })
  channelAccountIds?: string[];
  @ApiPropertyOptional({ ...uuidOrNull, description: 'Required for broadcast and segment_entry.' })
  segmentId?: string | null;
  @ApiPropertyOptional({ type: String, maxLength: 4000, description: 'Broadcast only.' })
  template?: string;
  @ApiPropertyOptional({ ...timeOrNull, description: 'Broadcast only (required there).' })
  startsAt?: string | null;
  @ApiPropertyOptional({ type: String, maxLength: 40, enum: KIND.enum }) kind?: string;
  @ApiPropertyOptional({ type: CampaignAudienceOptionsDto, description: 'Broadcast only.' })
  audienceOptions?: CampaignAudienceOptionsDto;
  @ApiPropertyOptional(TRIGGER_INPUT) trigger?: CampaignTriggerInputDto;
  @ApiPropertyOptional(STEPS_INPUT) steps?: CampaignStepInputDto[];
  @ApiPropertyOptional(ENDS_AT) endsAt?: string;
  @ApiPropertyOptional({
    ...uuidOrNull,
    description: 'Broadcast only: an imageId of POST /campaigns/images for the same branch.',
  })
  imageId?: string | null;
}
export class CampaignActionBodyDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 2147483647 }) version!: number;
}
export class RejectCampaignBodyDto extends CampaignActionBodyDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 500 }) reason!: string;
}
/** Broadcast rows: name, segmentId, template, startsAt. Continuous rows: name, segmentId (null
 * clears it), trigger, steps, endsAt; merged with the stored row, then validated whole. */
export class PatchCampaignBodyDto extends CampaignActionBodyDto {
  @ApiPropertyOptional({ type: String, minLength: 1, maxLength: 120 }) name?: string;
  @ApiPropertyOptional({ ...uuidOrNull, description: 'Null only on a continuous campaign.' })
  segmentId?: string | null;
  @ApiPropertyOptional({ type: String, maxLength: 4000 }) template?: string;
  @ApiPropertyOptional(timeOrNull) startsAt?: string | null;
  @ApiPropertyOptional({ type: CampaignAudienceOptionsDto, description: 'Broadcast only.' })
  audienceOptions?: CampaignAudienceOptionsDto;
  @ApiPropertyOptional(TRIGGER_INPUT) trigger?: CampaignTriggerInputDto;
  @ApiPropertyOptional(STEPS_INPUT) steps?: CampaignStepInputDto[];
  @ApiPropertyOptional(ENDS_AT) endsAt?: string;
  @ApiPropertyOptional({
    ...uuidOrNull,
    description: 'Broadcast only; absent keeps the image, null removes it.',
  })
  imageId?: string | null;
}
export class CampaignImageMetaDto implements shared.CampaignImageDto {
  @ApiProperty({ type: String, enum: [...shared.CAMPAIGN_IMAGE_MIME_TYPES] })
  mimeType!: shared.CampaignImageMimeType;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: shared.MAX_CAMPAIGN_IMAGE_BYTES })
  sizeBytes!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) width!: number;
  @ApiProperty({ type: 'integer', minimum: 1 }) height!: number;
}
export class CampaignImageUploadDto extends CampaignImageMetaDto {
  @ApiProperty({ format: 'uuid' }) imageId!: string;
}
export class CampaignImageUrlDto {
  @ApiProperty({ type: String, description: 'Signed, short-lived.' }) url!: string;
}
const COUNT = { type: 'integer', minimum: 0 } as const;
export class CampaignEligibilityTriggerDto {
  @ApiProperty({ type: String, enum: ['reactivation', 'segment_entry'] }) type!: string;
  @ApiPropertyOptional({
    type: 'integer',
    minimum: 30,
    maximum: 365,
    default: 60,
    description: 'Reactivation only; segment_entry accepts only type.',
  })
  inactiveDays?: number;
}
export class CampaignEligibilityPreviewBodyDto {
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Single account (legacy form); exactly one of this or channelAccountIds.',
  })
  channelAccountId?: string;
  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string', format: 'uuid' },
    minItems: 1,
    maxItems: shared.CAMPAIGN_LIMITS.channelAccountsPerCampaign,
    uniqueItems: true,
    description:
      'Accounts of the set; each must be active and linked to an active branch in the caller ' +
      'campaign.create scope, else 404. A customer with a 1-1 thread on any of them counts once.',
  })
  channelAccountIds?: string[];
  @ApiProperty({
    type: String,
    enum: ['reactivation', 'drip'],
    description: 'reactivation requires its matching trigger; drip requires segment_entry.',
  })
  kind!: string;
  @ApiProperty({ type: CampaignEligibilityTriggerDto }) trigger!: CampaignEligibilityTriggerDto;
  @ApiPropertyOptional({ ...uuidOrNull, description: 'Required and non-null for segment_entry.' })
  segmentId?: string | null;
}
export class CampaignEligibilityExclusionDto {
  @ApiProperty({ type: String, enum: [...shared.CAMPAIGN_PREVIEW_REASONS] })
  reason!: shared.CampaignPreviewReason;
  @ApiProperty(COUNT) count!: number;
}
export class CampaignEligibilityPreviewDto implements shared.CampaignEligibilityPreviewDto {
  @ApiProperty(COUNT) total!: number;
  @ApiProperty(COUNT) afterExclusions!: number;
  @ApiProperty({
    type: [CampaignEligibilityExclusionDto],
    maxItems: shared.CAMPAIGN_PREVIEW_REASONS.length,
  })
  exclusions!: CampaignEligibilityExclusionDto[];
  @ApiProperty({
    type: [SegmentPreviewSampleDto],
    nullable: true,
    maxItems: shared.SEGMENT_PREVIEW_SAMPLE_MAX,
    description: 'Null outside customer.view; scoped names sanitized and phones always masked.',
  })
  sample!: SegmentPreviewSampleDto[] | null;
}
export class CampaignRecipientCountsDto {
  @ApiProperty(COUNT) pending!: number;
  @ApiProperty(COUNT) queued!: number;
  @ApiProperty(COUNT) sent!: number;
  @ApiProperty(COUNT) unknown!: number;
  @ApiProperty(COUNT) failed!: number;
  @ApiProperty(COUNT) skipped!: number;
}
export class CampaignDto {
  @ApiPropertyOptional({
    type: CampaignImageMetaDto,
    nullable: true,
    description: 'Broadcast only; the link is GET /campaigns/{id}/image.',
  })
  image?: CampaignImageMetaDto | null;
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) branchId!: string;
  @ApiProperty({ format: 'uuid', description: 'The primary account (first of channelAccountIds).' })
  channelAccountId!: string;
  @ApiProperty({
    type: 'array',
    items: { type: 'string', format: 'uuid' },
    minItems: 1,
    maxItems: shared.CAMPAIGN_LIMITS.channelAccountsPerCampaign,
    description: 'The campaign account set, primary first; immutable after creation.',
  })
  channelAccountIds!: string[];
  @ApiProperty(KIND) kind!: shared.CampaignDto['kind'];
  @ApiProperty({ type: String }) name!: string;
  @ApiProperty(STATUS) status!: string;
  @ApiProperty({ ...uuidOrNull }) segmentId!: string | null;
  @ApiProperty({ type: String, nullable: true }) template!: string | null;
  @ApiPropertyOptional({ type: CampaignAudienceOptionsDto, description: 'Broadcast only.' })
  audienceOptions?: CampaignAudienceOptionsDto;
  @ApiPropertyOptional({
    type: Boolean,
    description: 'Broadcast only: the uploaded list of its segment is still being looked up.',
  })
  listGrowing?: boolean;
  @ApiPropertyOptional(OBJECT) trigger?: shared.CampaignTrigger | null;
  @ApiPropertyOptional({ type: 'array', items: { type: 'object' }, nullable: true })
  steps?: shared.CampaignStep[] | null;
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
  @ApiPropertyOptional(timeOrNull) endsAt?: string | null;
  @ApiPropertyOptional(timeOrNull) segmentBaselineAt?: string | null;
  @ApiPropertyOptional(timeOrNull) lastTickAt?: string | null;
  @ApiProperty({ type: CampaignRecipientCountsDto }) recipientCounts!: CampaignRecipientCountsDto;
}
const RECIPIENT_STATUS = { type: String, enum: [...shared.CAMPAIGN_RECIPIENT_VIEW_STATUSES] };
export class CampaignRecipientDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) customerId!: string;
  @ApiProperty({ type: String, minLength: 4, maxLength: 4 }) shortId!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Null outside customer.view.' })
  name!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Always masked; null outside customer.view.',
  })
  phone!: string | null;
  @ApiProperty({ ...uuidOrNull, description: 'Null outside chat.view / chat.queue.' })
  conversationId!: string | null;
  @ApiProperty(RECIPIENT_STATUS) status!: string;
  @ApiProperty({ type: String, nullable: true }) reasonCode!: string | null;
  @ApiProperty(timeOrNull) queuedAt!: string | null;
  @ApiProperty(timeOrNull) decidedAt!: string | null;
  @ApiPropertyOptional(uuidOrNull) enrollmentId?: string | null;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 5 }) stepNo?: number;
  @ApiPropertyOptional(timeOrNull) dueAt?: string | null;
  @ApiPropertyOptional(timeOrNull) repliedAt?: string | null;
}
export class CampaignRecipientListDto {
  @ApiProperty({ type: [CampaignRecipientDto] }) items!: CampaignRecipientDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
export class CampaignReplyDto implements shared.CampaignReplyDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, minLength: 4, maxLength: 4 }) shortId!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
  @ApiProperty({ type: String, nullable: true }) phone!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 5 }) stepNo!: number;
  @ApiProperty({ format: 'date-time' }) repliedAt!: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) conversationId!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) messageId!: string | null;
  @ApiProperty({ type: String, nullable: true }) contentKind!: string | null;
  @ApiProperty({ type: String, nullable: true }) text!: string | null;
  @ApiProperty() recalled!: boolean;
}
export class CampaignReplyListDto {
  @ApiProperty({ type: [CampaignReplyDto] }) items!: CampaignReplyDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
/** Enrollment reads expose only scoped, sanitized PII and public lifecycle fields. */
export class CampaignEnrollmentReadDto implements shared.CampaignEnrollmentReadDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) customerId!: string;
  @ApiProperty({ type: String, minLength: 4, maxLength: 4 }) shortId!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Null outside customer.view.' })
  name!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Always masked; null outside customer.view.',
  })
  phone!: string | null;
  @ApiProperty({ type: String, enum: TRIGGER_TYPES }) triggerType!: shared.CampaignTriggerType;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 5 }) currentStep!: number;
  @ApiProperty({ type: String, enum: [...shared.CAMPAIGN_ENROLLMENT_STATUSES] })
  status!: shared.CampaignEnrollmentStatus;
  @ApiProperty({ type: String, enum: [...shared.ENROLLMENT_STOP_REASONS], nullable: true })
  stopReason!: shared.CampaignEnrollmentReadDto['stopReason'];
  @ApiProperty({ ...timeOrNull, description: 'Null outside customer.view.' })
  anchorAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: string;
  @ApiProperty(timeOrNull) endedAt!: string | null;
}
export class CampaignEnrollmentListDto {
  @ApiProperty({ type: [CampaignEnrollmentReadDto] }) items!: CampaignEnrollmentReadDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
export class CampaignHistoryDto {
  @ApiProperty({ ...STATUS, nullable: true }) fromStatus!: string | null;
  @ApiProperty(STATUS) toStatus!: string;
  @ApiProperty(uuidOrNull) actorUserId!: string | null;
  @ApiProperty({ type: String, nullable: true }) reasonCode!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class CampaignHistoryListDto {
  @ApiProperty({ type: [CampaignHistoryDto] }) items!: CampaignHistoryDto[];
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
      'Image not uploaded for this branch (CAMPAIGN_IMAGE_UNAVAILABLE), invalid template or step text (TEMPLATE_INVALID), start outside the send window (OUTSIDE_SEND_WINDOW), invalid trigger or its services (TRIGGER_INVALID), invalid steps (STEPS_INVALID), missing or invalid end date (END_DATE_REQUIRED, END_DATE_INVALID), kind or trigger not available yet (CAMPAIGN_KIND_UNAVAILABLE) or Zalo account not active at the branch (CAMPAIGN_CHANNEL_UNAVAILABLE).',
    ),
  );
/** One edit/submit/pause/cancel route: 200 with the saved campaign, body carries the version. */
const move = (
  operationId: string,
  summary: string,
  body: typeof CampaignActionBodyDto = CampaignActionBodyDto,
) =>
  applyDecorators(
    HttpCode(200),
    Header('Cache-Control', 'no-store'),
    ApiOperation({ operationId, summary }),
    ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } }),
    ApiBody({ type: body }),
    ApiOkResponse({ type: CampaignDto }),
    ApiProblemResponse(400, 'Invalid body or unknown key (BAD_REQUEST).'),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(
      403,
      'Missing permission (PERMISSION_DENIED), plan without campaign (CAMPAIGN_DISABLED) or self approval (CAMPAIGN_SELF_APPROVAL).',
    ),
    ApiProblemResponse(404, 'Campaign or segment outside scope, missing or in another tenant.'),
    ApiProblemResponse(
      409,
      'Stale version (VERSION_CONFLICT), status that does not allow it (INVALID_TRANSITION) or too many recipient candidates (CAMPAIGN_LIMIT_REACHED).',
    ),
    ApiProblemResponse(
      422,
      'Image not uploaded for this branch (CAMPAIGN_IMAGE_UNAVAILABLE), invalid template or step text (TEMPLATE_INVALID), missing start or outside the send window (OUTSIDE_SEND_WINDOW), invalid trigger, steps or end date (TRIGGER_INVALID, STEPS_INVALID, END_DATE_REQUIRED, END_DATE_INVALID), continuous kind or trigger not available yet (CAMPAIGN_KIND_UNAVAILABLE), Zalo account not active (CAMPAIGN_CHANNEL_UNAVAILABLE) or archived segment (CAMPAIGN_SEGMENT_UNAVAILABLE).',
    ),
  );
const KEY = 'campaign.create';
const APPROVE = 'campaign.approve';
const continuousReadProblems = (preview = false) =>
  applyDecorators(
    ApiProblemResponse(
      400,
      preview
        ? 'Invalid body or unknown key (BAD_REQUEST), invalid preview kind, trigger or required segment (TRIGGER_INVALID).'
        : 'Invalid query, unknown key or malformed cursor (BAD_REQUEST).',
    ),
    ApiProblemResponse(401, 'Unauthenticated.'),
    ApiProblemResponse(
      403,
      preview
        ? 'Missing campaign.create (PERMISSION_DENIED) or plan without campaign (CAMPAIGN_DISABLED).'
        : 'Missing campaign.create or campaign.approve (PERMISSION_DENIED) or plan without campaign (CAMPAIGN_DISABLED).',
    ),
    ApiProblemResponse(
      404,
      preview
        ? 'Branch, active account or segment missing, outside scope or in another tenant (NOT_FOUND).'
        : 'Campaign missing, outside scope or in another tenant (NOT_FOUND).',
    ),
    ...(preview
      ? [ApiProblemResponse(422, 'Archived segment (CAMPAIGN_SEGMENT_UNAVAILABLE).')]
      : []),
  );
/** As booking-link.controller: TenantMiddleware accepted this Host and SameOriginGuard checked its
 * single value; the protocol follows the TRUST_PROXY policy, never a forwarded host header. */
const originOf = (req: Request): string => {
  const origin = new URL(`${req.protocol}://${req.headers.host!}`);
  origin.hostname = origin.hostname.replace(/\.$/, '');
  return origin.origin;
};

@ApiTags('campaign')
@Controller('campaigns')
export class CampaignController {
  constructor(
    @Inject(CampaignService) private readonly svc: CampaignService,
    @Inject(CampaignTransitionService) private readonly moves: CampaignTransitionService,
    @Inject(CampaignRecipientsService) private readonly recipients: CampaignRecipientsService,
    @Inject(CampaignEligibilityService) private readonly eligibility: CampaignEligibilityService,
  ) {}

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
  @ApiOperation({
    operationId: 'createCampaign',
    summary: 'Create a broadcast or continuous campaign draft.',
  })
  @ApiBody({ type: CreateCampaignBodyDto })
  @ApiCreatedResponse({ type: CampaignDto })
  @problems()
  async create(@Req() req: Request): Promise<CampaignDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.svc.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Post('images')
  @RequirePermission(KEY)
  @Header('Cache-Control', 'no-store')
  @SameOriginBodyType(...shared.CAMPAIGN_IMAGE_MIME_TYPES)
  @ApiOperation({
    operationId: 'uploadCampaignImage',
    summary: 'Store one image for a broadcast campaign of a branch.',
    description:
      'Raw body, image/jpeg or image/png, at most 5 MB; checked by content and stored without metadata. Attach the returned imageId with create or patch.',
  })
  @ApiQuery({ name: 'branchId', required: true, schema: { type: 'string', format: 'uuid' } })
  @ApiConsumes(...shared.CAMPAIGN_IMAGE_MIME_TYPES)
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiCreatedResponse({ type: CampaignImageUploadDto })
  @ApiProblemResponse(400, 'Unreadable image (IMAGE_INVALID) or invalid branchId (BAD_REQUEST).')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing campaign.create or plan without campaign.')
  @ApiProblemResponse(404, 'Branch outside scope, inactive or in another tenant (NOT_FOUND).')
  @ApiProblemResponse(413, 'Image over 5 MB (IMAGE_TOO_LARGE).')
  @ApiProblemResponse(415, 'Not a JPEG or PNG (IMAGE_UNSUPPORTED).')
  @ApiProblemResponse(503, 'Media storage unavailable (SERVICE_UNAVAILABLE).')
  async uploadImage(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query('branchId') branchId: unknown,
  ): Promise<CampaignImageUploadDto> {
    scopeAccessOf(req, KEY);
    let branch: string;
    let bytes: Uint8Array;
    try {
      branch = await guarded(this.svc.checkImageUpload(actorOf(req), branchId));
      bytes = await readReplyImageBody(
        req,
        shared.CAMPAIGN_IMAGE_MIME_TYPES,
        shared.MAX_CAMPAIGN_IMAGE_BYTES,
      );
    } catch (error) {
      // The rest of the body is never read.
      res.setHeader('Connection', 'close');
      throw error;
    }
    return guarded(this.svc.uploadImage(actorOf(req), branch, bytes));
  }

  @Get(':id/image')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCampaignImage',
    summary: 'Signed link to the image of a campaign in scope.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: CampaignImageUrlDto })
  @problems()
  async image(@Req() req: Request, @Param('id') id: string): Promise<CampaignImageUrlDto> {
    return guarded(this.svc.imageUrl(actorOf(req), id));
  }

  @Post('eligibility-preview')
  @RequirePermission(KEY)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'previewCampaignEligibility',
    summary: 'Preview continuous eligibility and safety exclusions without activating a campaign.',
  })
  @ApiBody({ type: CampaignEligibilityPreviewBodyDto })
  @ApiOkResponse({ type: CampaignEligibilityPreviewDto })
  @continuousReadProblems(true)
  async eligibilityPreview(@Req() req: Request): Promise<CampaignEligibilityPreviewDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.eligibility.preview(actorOf(req), req.body as unknown));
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

  @Get(':id/replies')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCampaignReplies',
    summary: 'Recipients of one campaign who replied, newest reply first; phones masked.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50 },
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiOkResponse({ type: CampaignReplyListDto })
  @problems()
  async replyList(
    @Req() req: Request,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<CampaignReplyListDto> {
    return guarded(this.recipients.replies(actorOf(req), id, query));
  }

  @Get(':id/recipients')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCampaignRecipients',
    summary: 'Recipients of one campaign in scope, newest first; phones masked.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({ name: 'status', required: false, ...RECIPIENT_STATUS })
  @ApiQuery({ name: 'step', required: false, schema: { type: 'integer', minimum: 1, maximum: 5 } })
  @ApiQuery({ name: 'enrollmentId', required: false, schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'reason',
    required: false,
    schema: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' },
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50 },
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiOkResponse({ type: CampaignRecipientListDto })
  @problems()
  async recipientList(
    @Req() req: Request,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<CampaignRecipientListDto> {
    return guarded(this.recipients.list(actorOf(req), id, query));
  }

  @Get(':id/enrollments')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCampaignEnrollments',
    summary:
      'List public enrollments of one campaign in scope, newest first; phones always masked.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiQuery({
    name: 'currentStep',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 5 },
  })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    enum: [...shared.CAMPAIGN_ENROLLMENT_STATUSES],
  })
  @ApiQuery({
    name: 'reason',
    required: false,
    type: String,
    enum: [...shared.ENROLLMENT_STOP_REASONS],
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
  })
  @ApiQuery({ name: 'cursor', required: false, schema: { type: 'string', maxLength: 200 } })
  @ApiOkResponse({ type: CampaignEnrollmentListDto })
  @continuousReadProblems()
  async enrollmentList(
    @Req() req: Request,
    @Param('id') id: string,
    @Query() query: unknown,
  ): Promise<CampaignEnrollmentListDto> {
    return guarded(this.recipients.enrollments(actorOf(req), id, query));
  }

  @Get(':id/history')
  @Authenticated()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCampaignHistory',
    summary: 'Status transitions of one campaign in scope, oldest first.',
  })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiOkResponse({ type: CampaignHistoryListDto })
  @problems()
  async history(@Req() req: Request, @Param('id') id: string): Promise<CampaignHistoryListDto> {
    return guarded(this.recipients.history(actorOf(req), id));
  }

  @Patch(':id')
  @RequirePermission(KEY)
  @move(
    'patchCampaign',
    'Edit a draft, rejected or paused campaign (a paused one goes back to approval).',
    PatchCampaignBodyDto,
  )
  async patch(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.moves.edit(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/submit')
  @RequirePermission(KEY)
  @move('submitCampaign', 'Send a campaign for approval.')
  async submit(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    scopeAccessOf(req, KEY);
    return guarded(this.moves.submit(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/pause')
  @Authenticated()
  @move('pauseCampaign', 'Pause a scheduled or running campaign.')
  async pause(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    return guarded(this.moves.pause(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/cancel')
  @Authenticated()
  @move('cancelCampaign', 'Cancel a campaign for good.')
  async cancel(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    return guarded(this.moves.cancel(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/approve')
  @RequirePermission(APPROVE)
  @move('approveCampaign', 'Approve a pending campaign: snapshot, schedule and dispatch job.')
  async approve(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    scopeAccessOf(req, APPROVE);
    return guarded(
      this.moves.approve(actorOf(req), id, req.body as unknown, auditContextOf(req), originOf(req)),
    );
  }

  @Post(':id/reject')
  @RequirePermission(APPROVE)
  @move('rejectCampaign', 'Reject a pending campaign with a reason.', RejectCampaignBodyDto)
  async reject(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    scopeAccessOf(req, APPROVE);
    return guarded(this.moves.reject(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/schedule')
  @RequirePermission(APPROVE)
  @move('scheduleCampaign', 'Schedule a draft or rejected campaign without the approval step.')
  async schedule(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    scopeAccessOf(req, APPROVE);
    return guarded(
      this.moves.schedule(
        actorOf(req),
        id,
        req.body as unknown,
        auditContextOf(req),
        originOf(req),
      ),
    );
  }

  @Post(':id/resume')
  @Authenticated()
  @move('resumeCampaign', 'Resume a paused campaign (scheduled before its start, else running).')
  async resume(@Req() req: Request, @Param('id') id: string): Promise<CampaignDto> {
    return guarded(this.moves.resume(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }
}
