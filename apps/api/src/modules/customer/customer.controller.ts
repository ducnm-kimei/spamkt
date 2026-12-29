// S3-10a; US-CUS-01/04. The guard gates the route; the service reloads the data scope.
// S3-10b; US-CUS-02/04: the profile, and the audited full phone reveal (POST: every call is a view).
// S3-10d; US-CUS-02/03: profile edit (optimistic version) and manual creation, customer.edit.
// S3-11e; US-CUS-06: merge of two profiles linked by a recorded phone duplicate, customer.edit.
// S3-11f; US-CUS-06: the possible duplicates, declared before GET :id (Nest matches in order).
// S3-13a; US-CUS-07: the timeline; item variants come from timeline/sources.ts (no source here).
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiOkResponse,
  ApiNoContentResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiAcceptedResponse,
  getSchemaPath,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { parseBranchFilter } from '../rbac/scope-sql.js';
import { CustomerService } from './customer.service.js';
import { CustomerIdentityService } from './customer-identity.service.js';
import { CustomerMergeService } from './customer-merge.service.js';
import { OptOutService } from './opt-out.service.js';
import { CustomerWriteService } from './customer-write.service.js';
import { TIMELINE_ITEM_DTOS } from './timeline/sources.js';
import { TimelineActorDto } from './timeline/timeline-source.js';
import { CustomerTimelineService } from './timeline/timeline.service.js';
import { z } from 'zod';

class CustomerTagRefDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ minLength: 1, maxLength: 40 }) name!: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_TAG_COLORS] })
  color!: shared.CustomerListItem['tags'][number]['color'];
}
class CustomerSaleAssigneeDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiProperty() name!: string;
}
export class CustomerListItemDto implements shared.CustomerListItem {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
  @ApiProperty({ type: String, nullable: true }) avatarName!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: '^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$',
    description: 'Always masked, including for customer.phone.full holders.',
  })
  phone!: string | null;
  @ApiProperty({
    type: String,
    format: 'uri',
    nullable: true,
    description:
      '5-minute signed storage URL of the cached avatar; never the Zalo CDN URL. Customer GET detail and list only.',
  })
  avatarUrl!: string | null;
  @ApiProperty({ type: [CustomerTagRefDto], maxItems: 100 }) tags!: shared.CustomerListItem['tags'];
  @ApiProperty({ enum: [...shared.CUSTOMER_SOURCES] }) source!: shared.CustomerListItem['source'];
  @ApiProperty({ enum: [...shared.CUSTOMER_TIERS] }) tier!: shared.CustomerListItem['tier'];
  @ApiProperty({ enum: [...shared.CUSTOMER_STAGES] }) stage!: shared.CustomerListItem['stage'];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: [CustomerSaleAssigneeDto], maxItems: 20 })
  saleAssignees!: shared.CustomerListItem['saleAssignees'];
}
export class CustomerListDto implements shared.CustomerList {
  @ApiProperty({ type: [CustomerListItemDto], maxItems: 50 }) items!: CustomerListItemDto[];
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
export class CustomerLookupBodyDto {
  @ApiProperty({ type: [String], format: 'uuid', minItems: 1, maxItems: 200, uniqueItems: true })
  ids!: string[];
}
export class CustomerLookupItemDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: '^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$',
    description: 'Always masked, including for customer.phone.full holders.',
  })
  phone!: string | null;
}
export class CustomerLookupDto {
  @ApiProperty({ type: [CustomerLookupItemDto], maxItems: 200 }) items!: CustomerLookupItemDto[];
}
type Detail = shared.CustomerDetail;
const UUID = { format: 'uuid' } as const;
const MASKED = {
  type: String,
  nullable: true,
  description: 'Phones in the text masked without customer.phone.full.',
} as const;
const MASKED_PHONE = '^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$';
class CustomerAssigneeDto extends CustomerSaleAssigneeDto {
  @ApiProperty({ enum: [...shared.CUSTOMER_ASSIGNEE_KINDS] }) kind!: Detail['assignees'][0]['kind'];
}
class CustomerDetailTagDto extends CustomerTagRefDto {
  @ApiProperty() archived!: boolean;
}
class CustomerZaloIdentityDto {
  @ApiProperty({ enum: ['zalo'] }) kind!: 'zalo';
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) channelAccountId!: string;
  @ApiProperty(MASKED) channelAccountName!: string | null;
  @ApiProperty(MASKED) zaloName!: string | null;
}
class CustomerPhoneIdentityDto {
  @ApiProperty({ enum: ['phone'] }) kind!: 'phone';
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ pattern: MASKED_PHONE, description: 'Always masked.' }) phone!: string;
}
class CustomerConversationRefDto {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(UUID) branchId!: string;
  @ApiProperty(UUID) channelAccountId!: string;
  @ApiProperty({ enum: [...shared.INBOX_CONVERSATION_STATUSES] })
  status!: Detail['conversations'][0]['status'];
  @ApiProperty({ format: 'date-time' }) lastMessageAt!: string;
}
@ApiExtraModels(CustomerZaloIdentityDto, CustomerPhoneIdentityDto)
export class CustomerDetailDto implements Detail {
  @ApiProperty(UUID) id!: string;
  @ApiProperty({ ...UUID, type: String, nullable: true, description: 'Requested id, merged here.' })
  mergedFromId!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
  @ApiProperty(MASKED) fullName!: string | null;
  @ApiProperty(MASKED) displayName!: string | null;
  @ApiProperty(MASKED) nickname!: string | null;
  @ApiProperty({ type: String, nullable: true }) customerCode!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: MASKED_PHONE,
    description: 'Always masked.',
  })
  phone!: string | null;
  @ApiProperty({
    type: String,
    format: 'uri',
    nullable: true,
    description:
      '5-minute signed storage URL of the cached avatar; never the Zalo CDN URL. Customer GET detail and list only.',
  })
  avatarUrl!: string | null;
  @ApiProperty({ type: String, format: 'date', nullable: true }) birthDate!: string | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_GENDERS] }) gender!: Detail['gender'];
  @ApiProperty(MASKED) address!: string | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_SOURCES] }) source!: Detail['source'];
  @ApiProperty({ enum: [...shared.CUSTOMER_TIERS] }) tier!: Detail['tier'];
  @ApiProperty({ enum: [...shared.CUSTOMER_STAGES] }) stage!: Detail['stage'];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
  @ApiProperty() optedOut!: boolean;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) optedOutAt!: string | null;
  @ApiProperty({ enum: ['customer_keyword', 'staff'], nullable: true })
  optOutSource!: Detail['optOutSource'];
  @ApiProperty({ type: [CustomerAssigneeDto], maxItems: 50 }) assignees!: Detail['assignees'];
  @ApiProperty({ type: [CustomerDetailTagDto], maxItems: 100 }) tags!: Detail['tags'];
  @ApiProperty({
    ...MASKED,
    type: 'object',
    nullable: false,
    maxProperties: 30,
    additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
  })
  customFields!: Detail['customFields'];
  @ApiProperty({
    type: 'array',
    maxItems: 50,
    description: 'No Zalo uid.',
    items: {
      oneOf: [CustomerZaloIdentityDto, CustomerPhoneIdentityDto].map((m) => ({
        $ref: getSchemaPath(m),
      })),
      discriminator: { propertyName: 'kind' },
    },
  })
  identities!: Detail['identities'];
  @ApiProperty({ type: [CustomerConversationRefDto], maxItems: 50, description: 'In chat scope.' })
  conversations!: Detail['conversations'];
  @ApiProperty({ description: 'Display only.' }) canEdit!: boolean;
  @ApiProperty({ description: 'Display only.' }) canRevealPhone!: boolean;
}
class CustomerRevealedPhoneDto {
  @ApiProperty(UUID) identityId!: string;
  @ApiProperty({ pattern: shared.E164_PHONE_PATTERN.source }) value!: string;
}
export class CustomerPhoneRevealDto implements shared.CustomerPhoneReveal {
  @ApiProperty(UUID) customerId!: string;
  @ApiProperty({ type: [CustomerRevealedPhoneDto], maxItems: 20 })
  phones!: CustomerRevealedPhoneDto[];
}
/** customerPhoneRevealBodySchema: no field (an empty object, or no body). */
export class CustomerPhoneRevealBodyDto {}
const NAME = { minLength: 1, maxLength: 200, description: 'Trimmed; 1-200 characters.' } as const;
const ADDRESS = { maxLength: 500, description: 'Trimmed; blank is null.' } as const;
const BIRTH = { format: 'date', description: 'From 1900-01-01 to today (Asia/Ho_Chi_Minh).' };
export class UpdateCustomerBodyDto implements shared.UpdateCustomerBody {
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Version last read.' }) version!: number;
  @ApiProperty({ ...NAME, required: false }) fullName?: string;
  @ApiProperty({
    minLength: 0,
    maxLength: 50,
    type: String,
    nullable: true,
    required: false,
    description: 'Trimmed; blank or null clears it.',
  })
  customerCode?: string | null;
  @ApiProperty({ ...BIRTH, type: String, nullable: true, required: false })
  birthDate?: string | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_GENDERS], required: false }) gender?: Detail['gender'];
  @ApiProperty({ ...ADDRESS, type: String, nullable: true, required: false })
  address?: string | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_TIERS], required: false }) tier?: Detail['tier'];
  @ApiProperty({ enum: [...shared.CUSTOMER_STAGES], required: false }) stage?: Detail['stage'];
  @ApiPropertyOptional({
    type: 'object',
    maxProperties: 30,
    description: 'By field key (an active definition); null removes the key. Merged by key.',
    additionalProperties: {
      nullable: true,
      oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }],
    },
  })
  customFields?: Record<string, string | number | boolean | null>;
}
export class CreateCustomerBodyDto implements shared.CreateCustomerBody {
  @ApiProperty(NAME) fullName!: string;
  @ApiProperty({
    maxLength: 50,
    type: String,
    nullable: true,
    required: false,
    description: 'Optional customer code; blank or null is stored as null.',
  })
  customerCode?: string | null;
  @ApiProperty({
    required: false,
    minLength: 1,
    maxLength: 32,
    description: 'As typed; normalized to E.164, unique in the spa.',
  })
  phone?: string;
  @ApiProperty({ enum: [...shared.CUSTOMER_GENDERS], required: false }) gender?: Detail['gender'];
  @ApiProperty({ ...BIRTH, type: String, nullable: true, required: false })
  birthDate?: string | null;
  @ApiProperty({ ...ADDRESS, type: String, nullable: true, required: false })
  address?: string | null;
}
export class CustomerPhoneBodyDto implements shared.CustomerPhoneBody {
  @ApiProperty({ minLength: 1, maxLength: 32, description: 'Trimmed and normalized to E.164.' })
  phone!: string;
}
export class MergeCustomerBodyDto implements shared.MergeCustomerBody {
  @ApiProperty({ ...UUID, description: 'Merged into :id (kept); not :id itself.' })
  mergedCustomerId!: string;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Version of :id last read.' })
  keptVersion!: number;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'Version of the merged one last read.' })
  mergedVersion!: number;
}
export class CustomerOptOutBodyDto implements shared.CustomerOptOutBody {
  @ApiProperty({ enum: ['customer_request'] }) reasonCode!: 'customer_request';
}
export class CustomerOptInBodyDto implements shared.CustomerOptInBody {
  @ApiProperty({ enum: ['customer_request', 'entered_by_mistake'] })
  reasonCode!: 'customer_request' | 'entered_by_mistake';
}
class CustomerDuplicateSideDto implements shared.CustomerDuplicateSide {
  @ApiProperty(UUID) id!: string;
  @ApiProperty(MASKED) name!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: MASKED_PHONE,
    description: 'Always masked.',
  })
  phone!: string | null;
  @ApiProperty({ type: 'integer', minimum: 1 }) version!: number;
}
export class CustomerDuplicateDto {
  @ApiProperty({ enum: ['phone'] }) reason!: 'phone';
  @ApiProperty({
    type: [CustomerDuplicateSideDto],
    minItems: 2,
    maxItems: 2,
    description: 'The customer that typed the phone, then the one holding it.',
  })
  customers!: [CustomerDuplicateSideDto, CustomerDuplicateSideDto];
}
export class CustomerDuplicateListDto implements shared.CustomerDuplicateList {
  @ApiProperty({ type: [CustomerDuplicateDto], maxItems: shared.CUSTOMER_DUPLICATES_MAX })
  items!: CustomerDuplicateDto[];
}
@ApiExtraModels(...TIMELINE_ITEM_DTOS)
export class CustomerTimelinePageDto implements shared.CustomerTimelinePage {
  @ApiProperty({
    type: 'array',
    maxItems: shared.TIMELINE_PAGE_MAX,
    description: 'Newest first.',
    items: {
      oneOf: TIMELINE_ITEM_DTOS.map((m) => ({ $ref: getSchemaPath(m) })),
      discriminator: { propertyName: 'kind' },
    },
  })
  items!: shared.CustomerTimelinePage['items'];
  @ApiProperty({ type: String, nullable: true, maxLength: 300, description: 'null: last page.' })
  nextCursor!: string | null;
}
export class CustomerExportRequestDto implements shared.CustomerExportRequest {
  @ApiPropertyOptional({ enum: [...shared.CUSTOMER_SOURCES] })
  source?: shared.CustomerExportRequest['source'];
  @ApiPropertyOptional({ enum: [...shared.CUSTOMER_TIERS] })
  tier?: shared.CustomerExportRequest['tier'];
  @ApiPropertyOptional({ enum: [...shared.CUSTOMER_STAGES] })
  stage?: shared.CustomerExportRequest['stage'];
  @ApiPropertyOptional({ type: [String], format: 'uuid', maxItems: 10 }) tagId?: string[];
  @ApiPropertyOptional({ format: 'uuid' }) assigneeUserId?: string;
  @ApiPropertyOptional({ type: [String], format: 'uuid', minItems: 1, maxItems: 200 })
  branchIds?: string[];
}
export class CustomerExportStatusDto implements shared.CustomerExportStatus {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['pending', 'running', 'ready', 'failed', 'expired'] })
  status!: shared.CustomerExportStatus['status'];
  @ApiProperty({ enum: ['xlsx'] }) format!: 'xlsx';
  @ApiProperty({ minimum: 0, maximum: 20000 }) rowCount!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) completedAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) fileExpiresAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) failureCode!: string | null;
}
export class CustomerExportDownloadDto implements shared.CustomerExportDownload {
  @ApiProperty({ format: 'uri' }) url!: string;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
}
export const CUSTOMER_MODELS = {
  CustomerDuplicateSideDto,
  CustomerDuplicateDto,
  CustomerDuplicateListDto,
  CustomerPhoneBodyDto,
  MergeCustomerBodyDto,
  CustomerOptOutBodyDto,
  CustomerOptInBodyDto,
  CustomerTagRefDto,
  CustomerSaleAssigneeDto,
  CustomerListItemDto,
  CustomerListDto,
  CustomerLookupBodyDto,
  CustomerLookupItemDto,
  CustomerLookupDto,
  CustomerAssigneeDto,
  CustomerDetailTagDto,
  CustomerZaloIdentityDto,
  CustomerPhoneIdentityDto,
  CustomerConversationRefDto,
  CustomerDetailDto,
  CustomerRevealedPhoneDto,
  CustomerPhoneRevealDto,
  CustomerPhoneRevealBodyDto,
  UpdateCustomerBodyDto,
  CreateCustomerBodyDto,
  CustomerTimelinePageDto,
  CustomerExportRequestDto,
  CustomerExportStatusDto,
  CustomerExportDownloadDto,
  TimelineActorDto,
  ...Object.fromEntries(TIMELINE_ITEM_DTOS.map((m) => [m.name, m])),
};
const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const NOT_FOUND = `Another tenant's, out of scope, or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const query = (name: string, schema: SchemaObject) => ({ name, required: false, schema });
const C = shared.CUSTOMER_ERROR_CODES;
const BAD = `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`;
const PHONE_CONFLICT =
  'PHONE_EXISTS: The phone already belongs to another customer of this spa. The attempt is recorded as a possible duplicate (GET /customers/duplicates lists pairs the caller can see both sides of); the body never names the other customer.';
const IDENTITY_PARAM = { name: 'identityId', schema: { type: 'string', format: 'uuid' } } as const;
const NO_EDIT = 'Missing customer.edit or customer.view (PERMISSION_DENIED).';
const PAGE = shared.TIMELINE_PAGE_MAX;
const KINDS = `Comma-separated, no repeats; absent: every kind. Of: ${shared.TIMELINE_KINDS.join(', ')}.`;
const exportIdParam = (id: string) =>
  z.uuid().safeParse(id).success
    ? id.toLowerCase()
    : (() => {
        throw new AppException(404, shared.API_ERROR_CODES.NOT_FOUND);
      })();
@ApiTags('customers')
@Controller('customers')
export class CustomerController {
  constructor(
    @Inject(CustomerService) private readonly customers: CustomerService,
    @Inject(CustomerWriteService) private readonly writes: CustomerWriteService,
    @Inject(CustomerIdentityService) private readonly identities: CustomerIdentityService,
    @Inject(CustomerMergeService) private readonly merges: CustomerMergeService,
    @Inject(OptOutService) private readonly optOuts: OptOutService,
    @Inject(CustomerTimelineService) private readonly timeline: CustomerTimelineService,
  ) {}
  @Post('exports')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.export')
  @ApiOperation({
    operationId: 'createCustomerExport',
    description: 'Captures a scoped customer list and queues an XLSX export with masked phones.',
  })
  @ApiBody({ type: CustomerExportRequestDto })
  @ApiAcceptedResponse({ type: CustomerExportStatusDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(403, 'Missing customer.export or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, 'EXPORT_LIMIT: the daily request or row limit was reached.')
  async createExport(@Req() req: Request): Promise<shared.CustomerExportStatus> {
    if (Object.keys(req.query).some((key) => key !== 'branchIds'))
      throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
    const branchFilter = parseBranchFilter(req.query);
    return guarded(
      this.customers.createExport(
        actorOf(req),
        branchFilter,
        req.body as unknown,
        auditContextOf(req),
      ),
    );
  }

  @Get('exports/:id/download')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.export')
  @ApiOperation({
    operationId: 'downloadCustomerExport',
    description: 'Issues a creator-authorized, short-lived bearer URL.',
  })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: CustomerExportDownloadDto })
  @ApiProblemResponse(403, 'Missing customer.export or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async downloadExport(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.CustomerExportDownload> {
    return guarded(this.customers.downloadExport(actorOf(req), exportIdParam(id)));
  }

  @Get('exports/:id')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.export')
  @ApiOperation({
    operationId: 'getCustomerExport',
    description: 'Returns only the creator’s export status.',
  })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: CustomerExportStatusDto })
  @ApiProblemResponse(403, 'Missing customer.export or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async exportStatus(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.CustomerExportStatus> {
    return guarded(this.customers.exportStatus(actorOf(req), exportIdParam(id)));
  }

  @Post('lookup')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'lookupCustomers',
    description:
      "Names and masked phones of up to 200 customer ids in the caller's customer.view scope. Unknown, merged, out-of-scope or other-tenant ids are omitted without error.",
  })
  @ApiBody({ type: CustomerLookupBodyDto })
  @ApiOkResponse({ type: CustomerLookupDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  async lookup(@Req() req: Request): Promise<shared.CustomerLookup> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.customers.lookup(actorOf(req), req.body as unknown));
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({ operationId: 'listCustomers' })
  @ApiQuery(query('q', { type: 'string', minLength: 2, maxLength: 100 }))
  @ApiQuery({
    ...query('tagId', { type: 'array', maxItems: 10, items: { type: 'string', format: 'uuid' } }),
    style: 'form',
    explode: true,
  })
  @ApiQuery({ name: 'source', required: false, enum: [...shared.CUSTOMER_SOURCES] })
  @ApiQuery({ name: 'tier', required: false, enum: [...shared.CUSTOMER_TIERS] })
  @ApiQuery({ name: 'stage', required: false, enum: [...shared.CUSTOMER_STAGES] })
  @ApiQuery(query('assigneeUserId', { type: 'string', format: 'uuid' }))
  @ApiQuery(query('branchIds', { type: 'string', description: 'UUIDs or all; narrows scope.' }))
  @ApiQuery(query('cursor', { type: 'string', maxLength: 200 }))
  @ApiQuery(query('limit', { type: 'integer', minimum: 1, maximum: 50, default: 30 }))
  @ApiOkResponse({ type: CustomerListDto })
  @ApiProblemResponse(400, 'Invalid query (BAD_REQUEST, INVALID_BRANCH_FILTER).')
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  async list(@Req() req: Request): Promise<shared.CustomerList> {
    const branchFilter = parseBranchFilter(req.query);
    const query = { ...req.query };
    delete query.branchIds;
    scopeAccessOf(req, 'customer.view', branchFilter);
    return guarded(this.customers.list(actorOf(req), branchFilter, query));
  }

  @Get('duplicates')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'listCustomerDuplicates',
    description:
      "Pairs linked by a recorded phone duplicate (PHONE_EXISTS), newest first, at most 50; a pair is listed only when both sides are in the caller's customer.view scope. Never paired by Zalo id.",
  })
  @ApiQuery(query('customerId', { type: 'string', format: 'uuid', description: 'Either side.' }))
  @ApiOkResponse({ type: CustomerDuplicateListDto })
  @ApiProblemResponse(400, `Invalid query (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  async duplicates(@Req() req: Request): Promise<shared.CustomerDuplicateList> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.merges.duplicates(actorOf(req), req.query));
  }

  @Get(':id/timeline')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({
    operationId: 'getCustomerTimeline',
    description:
      'Newest first, at most 30 items per page; each item kind is filtered by its own permission (conversations and internal notes by chat.view of each conversation, clinical items by customer.clinical.view, title only). Phones in item text are always masked. A merged id is followed one step.',
  })
  @ApiParam(ID_PARAM)
  @ApiQuery(query('cursor', { type: 'string', minLength: 1, maxLength: 300 }))
  @ApiQuery(query('kinds', { type: 'string', maxLength: 200, description: KINDS }))
  @ApiQuery(query('limit', { type: 'integer', minimum: 1, maximum: PAGE, default: PAGE }))
  @ApiOkResponse({ type: CustomerTimelinePageDto })
  @ApiProblemResponse(400, `Invalid query or cursor (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, NOT_FOUND)
  async customerTimeline(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.CustomerTimelinePage> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.timeline.timeline(actorOf(req), id, req.query));
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.view')
  @ApiOperation({ operationId: 'getCustomer' })
  @ApiParam(ID_PARAM)
  @ApiOkResponse({ type: CustomerDetailDto })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(
    404,
    `A merged id is followed one step when the kept customer is in scope. ${NOT_FOUND}`,
  )
  async detail(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.view');
    return guarded(this.customers.detail(actorOf(req), id));
  }

  @Post(':id/phone/reveal')
  @HttpCode(200)
  @RequirePermission('customer.phone.full')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'revealCustomerPhone',
    description:
      'Full phone numbers of one customer for customer.phone.full within the customer.view scope; each call that returns a number writes one customer.phone_viewed audit row. Lists and profiles always mask phones.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: CustomerPhoneRevealBodyDto, required: false })
  @ApiOkResponse({ type: CustomerPhoneRevealDto })
  @ApiProblemResponse(400, `Invalid body (${shared.API_ERROR_CODES.BAD_REQUEST}).`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, 'Missing customer.phone.full or customer.view (PERMISSION_DENIED).')
  @ApiProblemResponse(404, `Merged, outside customer.view or customer.phone.full. ${NOT_FOUND}`)
  async revealPhone(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<shared.CustomerPhoneReveal> {
    scopeAccessOf(req, 'customer.phone.full');
    return guarded(
      this.customers.revealPhone(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('customer.edit')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createCustomer',
    description:
      'One customer added by hand (source manual). A creator covered only by assigned becomes its sale.',
  })
  @ApiBody({ type: CreateCustomerBodyDto })
  @ApiCreatedResponse({ type: CustomerDetailDto })
  @ApiProblemResponse(400, `${BAD} Also an invalid phone.`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(
    404,
    `The branch is archived, outside customer.edit, another tenant's or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`,
  )
  @ApiProblemResponse(
    409,
    `${C.PHONE_EXISTS}: The phone already belongs to another customer of this spa; no id is returned (search GET /customers?q=<phone>, which is scoped).`,
  )
  async create(@Req() req: Request): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(this.writes.create(actorOf(req), req.body as unknown, auditContextOf(req)));
  }

  @Patch(':id')
  @RequirePermission('customer.edit')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateCustomer',
    description: 'Edits the profile; nothing changed: the same version, no audit row.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: UpdateCustomerBodyDto })
  @ApiOkResponse({ type: CustomerDetailDto })
  @ApiProblemResponse(
    400,
    `${BAD} Or a custom field value not matching an active definition (${C.CUSTOM_FIELD_INVALID}, never echoed).`,
  )
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, `Merged, outside customer.view or customer.edit. ${NOT_FOUND}`)
  @ApiProblemResponse(409, `Stale version (${C.VERSION_CONFLICT}).`)
  async update(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(this.writes.update(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/merge')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.edit')
  @ApiOperation({
    operationId: 'mergeCustomers',
    description:
      "Merges mergedCustomerId into :id (kept). Both must be within the caller's customer.edit and customer.view scope and linked by a recorded phone duplicate; never by Zalo id. Not reversible.",
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: MergeCustomerBodyDto })
  @ApiOkResponse({ type: CustomerDetailDto, description: 'The kept profile.' })
  @ApiProblemResponse(400, `${BAD} Also mergedCustomerId equal to :id.`)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, `Either side outside customer.view or customer.edit. ${NOT_FOUND}`)
  @ApiProblemResponse(
    409,
    `${C.CUSTOMER_MERGED}: either side is already merged, also by a concurrent merge. ${C.VERSION_CONFLICT}: a stale keptVersion or mergedVersion.`,
  )
  @ApiProblemResponse(
    422,
    `${C.MERGE_NOT_DUPLICATE}: no recorded phone duplicate links the two. ${C.MERGE_CROSS_BRANCH}: they span branches the caller's customer.edit does not all cover.`,
  )
  async merge(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(this.merges.merge(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/opt-out')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.edit')
  @ApiOperation({
    operationId: 'optOutCustomer',
    description:
      'Opts the customer out of automated messages. Idempotent: already opted out answers 200 with no write.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: CustomerOptOutBodyDto })
  @ApiOkResponse({ type: CustomerDetailDto, description: 'The profile, masked.' })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, `Merged, outside customer.view or customer.edit. ${NOT_FOUND}`)
  async optOut(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(this.optOuts.optOut(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/opt-in')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.edit')
  @ApiOperation({
    operationId: 'optInCustomer',
    description:
      'Staff records that the customer takes messages again. Idempotent: not opted out answers 200 with no write.',
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: CustomerOptInBodyDto })
  @ApiOkResponse({ type: CustomerDetailDto, description: 'The profile, masked.' })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, `Merged, outside customer.view or customer.edit. ${NOT_FOUND}`)
  async optIn(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(this.optOuts.optIn(actorOf(req), id, req.body as unknown, auditContextOf(req)));
  }

  @Post(':id/phones')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.edit')
  @ApiOperation({
    operationId: 'addCustomerPhone',
    description:
      'Adds a phone; always 201 on success, including an existing phone of this customer (no write or audit). ' +
      PHONE_CONFLICT,
  })
  @ApiParam(ID_PARAM)
  @ApiBody({ type: CustomerPhoneBodyDto })
  @ApiCreatedResponse({ type: CustomerDetailDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(
    409,
    PHONE_CONFLICT + ' PHONE_LIMIT_REACHED: the customer already has five phones.',
  )
  async addPhone(@Req() req: Request, @Param('id') id: string): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(
      this.identities.addPhone(actorOf(req), id, req.body as unknown, auditContextOf(req)),
    );
  }

  @Put(':id/phones/:identityId')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.edit')
  @ApiOperation({
    operationId: 'changeCustomerPhone',
    description: 'Replaces a phone identity; the same phone is a no-op. ' + PHONE_CONFLICT,
  })
  @ApiParam(ID_PARAM)
  @ApiParam(IDENTITY_PARAM)
  @ApiBody({ type: CustomerPhoneBodyDto })
  @ApiOkResponse({ type: CustomerDetailDto })
  @ApiProblemResponse(400, BAD)
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, NOT_FOUND)
  @ApiProblemResponse(409, PHONE_CONFLICT)
  async changePhone(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('identityId') identityId: string,
  ): Promise<shared.CustomerDetail> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(
      this.identities.changePhone(
        actorOf(req),
        id,
        identityId,
        req.body as unknown,
        auditContextOf(req),
      ),
    );
  }

  @Delete(':id/phones/:identityId')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @RequirePermission('customer.edit')
  @ApiOperation({ operationId: 'removeCustomerPhone' })
  @ApiParam(ID_PARAM)
  @ApiParam(IDENTITY_PARAM)
  @ApiNoContentResponse({ description: 'Phone removed.' })
  @ApiProblemResponse(401, 'Unauthenticated.')
  @ApiProblemResponse(403, NO_EDIT)
  @ApiProblemResponse(404, NOT_FOUND)
  async removePhone(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('identityId') identityId: string,
  ): Promise<void> {
    scopeAccessOf(req, 'customer.edit');
    return guarded(this.identities.removePhone(actorOf(req), id, identityId, auditContextOf(req)));
  }
}
