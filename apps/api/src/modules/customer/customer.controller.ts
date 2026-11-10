// S3-10a; US-CUS-01/04. The guard gates the route; the service reloads the data scope.
// S3-10b; US-CUS-02/04: the profile, and the audited full phone reveal (POST: every call is a view).
import { Controller, Get, Header, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  ApiBody,
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  getSchemaPath,
  ApiQuery,
  ApiTags,
  type SchemaObject,
} from '@nestjs/swagger';
import * as shared from '@spamkt/shared';
import type { Request } from 'express';
import { guarded } from '../../platform/http/request.js';
import { ApiProblemResponse } from '../../platform/openapi/dto.js';
import { RequirePermission } from '../../platform/security/route-access.js';
import { actorOf, auditContextOf } from '../auth/me-sessions.controller.js';
import { scopeAccessOf } from '../rbac/permission.guard.js';
import { parseBranchFilter } from '../rbac/scope-sql.js';
import { CustomerService } from './customer.service.js';

class CustomerBranchDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
}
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
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: '^(0[1-9]xx xxx [0-9]{3}|xxxx xxx (?:[0-9]{3}|xxx))$',
    description: 'Always masked, including for customer.phone.full holders.',
  })
  phone!: string | null;
  @ApiProperty({ type: [CustomerTagRefDto], maxItems: 100 }) tags!: shared.CustomerListItem['tags'];
  @ApiProperty({ type: CustomerBranchDto })
  primaryBranch!: shared.CustomerListItem['primaryBranch'];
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
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: MASKED_PHONE,
    description: 'Always masked.',
  })
  phone!: string | null;
  @ApiProperty({ type: String, format: 'date', nullable: true }) birthDate!: string | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_GENDERS] }) gender!: Detail['gender'];
  @ApiProperty(MASKED) address!: string | null;
  @ApiProperty({ enum: [...shared.CUSTOMER_SOURCES] }) source!: Detail['source'];
  @ApiProperty({ enum: [...shared.CUSTOMER_TIERS] }) tier!: Detail['tier'];
  @ApiProperty({ enum: [...shared.CUSTOMER_STAGES] }) stage!: Detail['stage'];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
  @ApiProperty({ type: CustomerBranchDto }) primaryBranch!: Detail['primaryBranch'];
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
export const CUSTOMER_MODELS = {
  CustomerBranchDto,
  CustomerTagRefDto,
  CustomerSaleAssigneeDto,
  CustomerListItemDto,
  CustomerListDto,
  CustomerAssigneeDto,
  CustomerDetailTagDto,
  CustomerZaloIdentityDto,
  CustomerPhoneIdentityDto,
  CustomerConversationRefDto,
  CustomerDetailDto,
  CustomerRevealedPhoneDto,
  CustomerPhoneRevealDto,
  CustomerPhoneRevealBodyDto,
};
const ID_PARAM = { name: 'id', schema: { type: 'string', format: 'uuid' } } as const;
const NOT_FOUND = `Another tenant's, out of scope, or malformed (${shared.API_ERROR_CODES.NOT_FOUND}, same body).`;
const query = (name: string, schema: SchemaObject) => ({ name, required: false, schema });
@ApiTags('customers')
@Controller('customers')
export class CustomerController {
  constructor(@Inject(CustomerService) private readonly customers: CustomerService) {}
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
}
